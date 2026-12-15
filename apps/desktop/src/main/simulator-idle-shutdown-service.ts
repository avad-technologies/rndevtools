import { randomUUID } from 'node:crypto';
import type { AgentState } from '../shared/agent-protocol';
import type { DeviceHold } from '../shared/device-hold';
import type { LaneState } from '../shared/lane-protocol';
import type { DesktopState } from '../shared/protocol';
import type { RecipeState } from '../shared/recipe-protocol';
import {
	evaluateBootedSimulatorIdle,
	type IdleSimulatorDeviceStatus,
	type IdleSimulatorShutdownEvent,
	type IdleSimulatorShutdownSettings,
	type IdleSimulatorShutdownState,
	idleSimulatorShutdownSettingsSchema,
	idleSimulatorShutdownStateSchema,
	MAX_IDLE_SHUTDOWN_EVENTS,
	RELEASED_SIMULATOR_SHUTDOWN_DELAY_MS,
} from '../shared/simulator-idle-shutdown-protocol';
import {
	type SimulatorAction,
	type SimulatorActionReceipt,
	type SimulatorJob,
	type SimulatorState,
	UDID_PATTERN,
} from '../shared/simulator-protocol';
import type { SlimmingState } from '../shared/slimming-protocol';
import { SimulatorCommandError } from './simulator-command-runner';
import type { SimulatorActionContext } from './simulator-service';

const DEFAULT_SWEEP_INTERVAL_MS = 60_000;
const DEFAULT_FAILURE_COOLDOWN_MS = 5 * 60_000;
const IDLE_ACTIVITY_EMIT_DELTA_MS = 30_000;
export const IDLE_SHUTDOWN_ACTION_PREFIX = 'idle-shutdown-';

const ACTIVE_SIMULATOR_JOB_STATUSES = new Set<SimulatorJob['status']>([
	'queued',
	'preflight',
	'running',
	'verifying',
	'rolling-back',
]);
const ACTIVE_RECIPE_RUN_STATUSES = new Set<
	RecipeState['runs'][number]['status']
>(['queued', 'needs-approval', 'resolving', 'running', 'cancelling']);

export type IdleShutdownSimulatorPort = {
	getState: () => SimulatorState;
	refresh: () => Promise<SimulatorState>;
	runAction: (
		action: SimulatorAction,
		context?: SimulatorActionContext
	) => SimulatorActionReceipt;
	subscribe: (listener: (state: SimulatorState) => void) => () => void;
};

export type IdleShutdownBrokerPort = {
	getState: () => DesktopState;
	subscribe: (listener: (state: DesktopState) => void) => () => void;
};

export type IdleShutdownLanePort = {
	getState: () => LaneState;
	holdingLanes: () => readonly {
		id: string;
		simulatorUdid: string;
		worktreePath: string;
		agent?:
			| { kind: 'claude' | 'codex' | 'other'; sessionId: string }
			| undefined;
		metro: 'starting' | 'ready' | 'stopped';
		startedAt: number;
		starting?: boolean | undefined;
	}[];
	subscribe: (listener: (state: LaneState) => void) => () => void;
};

export type IdleShutdownAgentPort = {
	getState: () => AgentState;
	holds: () => ReadonlyMap<string, DeviceHold>;
	refresh: () => Promise<AgentState>;
	subscribe: (listener: (state: AgentState) => void) => () => void;
};

export type IdleShutdownSlimmingPort = {
	getState: () => SlimmingState;
	subscribe: (listener: (state: SlimmingState) => void) => () => void;
};

export type IdleShutdownRecipePort = {
	getState: () => RecipeState;
	subscribe: (listener: (state: RecipeState) => void) => () => void;
};

type IdleShutdownListener = (state: IdleSimulatorShutdownState) => void;

type EvaluationContext = {
	simulatorState: SimulatorState;
	laneByUdid: Map<
		string,
		{
			starting?: boolean | undefined;
			metro: 'starting' | 'ready' | 'stopped';
		}
	>;
	holds: ReadonlyMap<string, DeviceHold>;
	discovery: AgentState['discovery'];
	/** Each Simulator with an online app session: its latest `connectedAt`. */
	onlineSessions: Map<string, number>;
	activeSimulatorJobUdids: Set<string>;
	slimmingUdids: Set<string>;
	recipeUdids: Set<string>;
};

function isActiveSimulatorJob(job: SimulatorJob): boolean {
	return ACTIVE_SIMULATOR_JOB_STATUSES.has(job.status);
}

function eventStatusFromJob(
	status: SimulatorJob['status']
): IdleSimulatorShutdownEvent['status'] {
	switch (status) {
		case 'complete':
			return 'complete';
		case 'cancelled':
			return 'cancelled';
		case 'failed':
		case 'needs-attention':
			return 'failed';
		default:
			return 'queued';
	}
}

function activeSlimmingUdids(state: SlimmingState | undefined): Set<string> {
	const udids = new Set<string>();
	if (!state) return udids;
	for (const job of state.jobs) {
		if (job.finishedAt !== undefined) continue;
		for (const target of job.targets) {
			udids.add(target.simulatorUdid.toUpperCase());
		}
	}
	return udids;
}

function activeRecipeUdids(state: RecipeState | undefined): Set<string> {
	const udids = new Set<string>();
	if (!state) return udids;
	for (const run of state.runs) {
		if (
			run.finishedAt !== undefined ||
			!ACTIVE_RECIPE_RUN_STATUSES.has(run.status)
		) {
			continue;
		}
		for (const udid of run.targetUdids) {
			udids.add(udid.toUpperCase());
		}
	}
	return udids;
}

function onlineSessionsByUdid(state: DesktopState): Map<string, number> {
	const sessions = new Map<string, number>();
	for (const session of state.devices) {
		if (session.status !== 'online' || !session.info.simulatorUdid) continue;
		const key = session.info.simulatorUdid.toUpperCase();
		sessions.set(
			key,
			Math.max(sessions.get(key) ?? session.connectedAt, session.connectedAt)
		);
	}
	return sessions;
}

/**
 * Tracks per-UDID activity across Simulator jobs, broker sessions, lanes,
 * agent touches/claims, HID input, and CLI/MCP commands, and periodically
 * shuts down idle booted Simulators through RN Devtools' normal
 * `device.shutdown` job queue.
 */
export class SimulatorIdleShutdownService {
	readonly #simulator: IdleShutdownSimulatorPort;
	readonly #broker: IdleShutdownBrokerPort;
	readonly #lanes: IdleShutdownLanePort;
	readonly #agents: IdleShutdownAgentPort;
	readonly #slimming: IdleShutdownSlimmingPort | undefined;
	readonly #recipes: IdleShutdownRecipePort | undefined;
	readonly #readSettings: () => IdleSimulatorShutdownSettings;
	readonly #saveSettings: (
		settings: IdleSimulatorShutdownSettings
	) => Promise<void>;
	readonly #onLog:
		| ((level: 'info' | 'warn', message: string) => void)
		| undefined;
	readonly #sweepIntervalMs: number;
	readonly #failureCooldownMs: number;
	readonly #now: () => number;

	readonly #listeners = new Set<IdleShutdownListener>();
	readonly #unsubscribers: (() => void)[] = [];
	readonly #bootedDevices = new Set<string>();
	readonly #lastActivityByDevice = new Map<string, number>();
	readonly #seenJobTimestamps = new Map<string, number>();
	readonly #pendingShutdownByUdid = new Map<string, string>();
	readonly #eventsByJobId = new Map<string, IdleSimulatorShutdownEvent>();
	readonly #failedShutdownCooldownUntil = new Map<string, number>();
	readonly #recentEvents: IdleSimulatorShutdownEvent[] = [];
	/**
	 * Booted Simulators whose last lane or claim went away, and when, until
	 * something uses them again, they are held again, or they shut down.
	 */
	readonly #releasedAt = new Map<string, number>();
	/** Released Simulators whose last hold was a lane, which started its app. */
	readonly #releasedFromLane = new Set<string>();
	/** The Simulators held at the last look, to notice a release. */
	#heldVia: ReadonlyMap<string, DeviceHold['via']> | undefined;
	#releaseSweepTimer: NodeJS.Timeout | undefined;

	#onlineSessionUdids = new Set<string>();
	#activeMetroUdids = new Set<string>();
	#activeSlimmingUdids = new Set<string>();
	#activeRecipeUdids = new Set<string>();
	#settings: IdleSimulatorShutdownSettings;
	#revision = 0;
	#updatedAt: number;
	#lastBroadcastKey = '';
	#lastBroadcastIdleActivity = new Map<string, number>();
	#sweepTimer: NodeJS.Timeout | undefined;
	#sweepPromise: Promise<void> | undefined;
	#started = false;
	#stopped = false;

	constructor({
		simulator,
		broker,
		lanes,
		agents,
		slimming,
		recipes,
		readSettings,
		saveSettings,
		onLog,
		sweepIntervalMs = DEFAULT_SWEEP_INTERVAL_MS,
		failureCooldownMs = DEFAULT_FAILURE_COOLDOWN_MS,
		now = Date.now,
	}: {
		simulator: IdleShutdownSimulatorPort;
		broker: IdleShutdownBrokerPort;
		lanes: IdleShutdownLanePort;
		agents: IdleShutdownAgentPort;
		slimming?: IdleShutdownSlimmingPort;
		recipes?: IdleShutdownRecipePort;
		readSettings: () => IdleSimulatorShutdownSettings;
		saveSettings: (settings: IdleSimulatorShutdownSettings) => Promise<void>;
		onLog?: (level: 'info' | 'warn', message: string) => void;
		sweepIntervalMs?: number;
		failureCooldownMs?: number;
		now?: () => number;
	}) {
		this.#simulator = simulator;
		this.#broker = broker;
		this.#lanes = lanes;
		this.#agents = agents;
		this.#slimming = slimming;
		this.#recipes = recipes;
		this.#readSettings = readSettings;
		this.#saveSettings = saveSettings;
		this.#onLog = onLog;
		this.#sweepIntervalMs =
			Number.isFinite(sweepIntervalMs) && sweepIntervalMs >= 250
				? sweepIntervalMs
				: DEFAULT_SWEEP_INTERVAL_MS;
		this.#failureCooldownMs =
			Number.isFinite(failureCooldownMs) && failureCooldownMs >= 0
				? failureCooldownMs
				: DEFAULT_FAILURE_COOLDOWN_MS;
		this.#now = now;
		this.#settings = idleSimulatorShutdownSettingsSchema.parse(readSettings());
		this.#updatedAt = now();
	}

	start(): void {
		if (this.#started) return;
		this.#started = true;
		this.#stopped = false;
		this.#settings = idleSimulatorShutdownSettingsSchema.parse(
			this.#readSettings()
		);
		this.#observeSimulatorState(this.#simulator.getState());
		this.#observeBrokerState(this.#broker.getState());
		this.#observeLaneState(this.#lanes.getState());
		this.#observeAgentState(this.#agents.getState());
		if (this.#slimming) this.#observeSlimmingState(this.#slimming.getState());
		if (this.#recipes) this.#observeRecipeState(this.#recipes.getState());

		this.#unsubscribers.push(
			this.#simulator.subscribe((state) => {
				if (this.#stopped) return;
				this.#observeSimulatorState(state);
				this.#emitIfChanged();
			}),
			this.#broker.subscribe((state) => {
				if (this.#stopped) return;
				this.#observeBrokerState(state);
				this.#emitIfChanged();
			}),
			this.#lanes.subscribe((state) => {
				if (this.#stopped) return;
				this.#observeLaneState(state);
				this.#emitIfChanged();
			}),
			this.#agents.subscribe((state) => {
				if (this.#stopped) return;
				this.#observeAgentState(state);
				this.#emitIfChanged();
			})
		);
		if (this.#slimming) {
			this.#unsubscribers.push(
				this.#slimming.subscribe((state) => {
					if (this.#stopped) return;
					this.#observeSlimmingState(state);
					this.#emitIfChanged();
				})
			);
		}
		if (this.#recipes) {
			this.#unsubscribers.push(
				this.#recipes.subscribe((state) => {
					if (this.#stopped) return;
					this.#observeRecipeState(state);
					this.#emitIfChanged();
				})
			);
		}
		this.#syncSweepTimer();
		this.#touch();
	}

	async stop(): Promise<void> {
		this.#stopped = true;
		if (this.#sweepTimer) clearInterval(this.#sweepTimer);
		this.#sweepTimer = undefined;
		if (this.#releaseSweepTimer) clearTimeout(this.#releaseSweepTimer);
		this.#releaseSweepTimer = undefined;
		for (const unsubscribe of this.#unsubscribers.splice(0)) {
			try {
				unsubscribe();
			} catch {
				// One failing unsubscriber must not interrupt teardown.
			}
		}
		await this.#sweepPromise?.catch(() => undefined);
	}

	subscribe(listener: IdleShutdownListener): () => void {
		this.#listeners.add(listener);
		return () => this.#listeners.delete(listener);
	}

	getState = (): IdleSimulatorShutdownState => {
		const byDevice = this.#projectDevices(this.#now());
		return idleSimulatorShutdownStateSchema.parse({
			revision: this.#revision,
			updatedAt: this.#updatedAt,
			settings: this.#settings,
			byDevice,
			recentEvents: this.#recentEvents.map((event) => ({ ...event })),
		});
	};

	async setSettings(
		value: IdleSimulatorShutdownSettings
	): Promise<IdleSimulatorShutdownState> {
		const parsed = idleSimulatorShutdownSettingsSchema.parse(value);
		// Save before applying so UI never reflects a setting that would vanish on restart.
		await this.#saveSettings(parsed);
		this.#settings = parsed;
		this.#failedShutdownCooldownUntil.clear();
		this.#syncSweepTimer();
		this.#touch();
		return this.getState();
	}

	/**
	 * Records explicit user, CLI/MCP, HID, or broker activity on a Simulator.
	 * Safe to call frequently; only broadcasts when the projected state changes
	 * meaningfully.
	 */
	recordActivity(udid: string, at = this.#now()): void {
		if (this.#stopped || !UDID_PATTERN.test(udid)) return;
		const key = udid.toUpperCase();
		const next = Math.max(this.#lastActivityByDevice.get(key) ?? 0, at);
		this.#lastActivityByDevice.set(key, next);
		this.#failedShutdownCooldownUntil.delete(key);
		// Someone is using it after all: it waits out the idle timeout instead.
		this.#clearRelease(key);
		if (this.#bootedDevices.has(key)) {
			this.#emitIfChanged();
		}
	}

	/**
	 * Evaluates all booted Simulators and queues normal `device.shutdown` jobs
	 * for any that have been inactive for >= configured timeout and are not
	 * protected by active work or live holds.
	 */
	sweep(): Promise<void> {
		if (this.#stopped || !this.#settings.enabled) return Promise.resolve();
		if (this.#sweepPromise) return this.#sweepPromise;
		const run = this.#sweepInternal().finally(() => {
			if (this.#sweepPromise === run) this.#sweepPromise = undefined;
		});
		this.#sweepPromise = run;
		return run;
	}

	#syncSweepTimer(): void {
		if (this.#stopped || !this.#started || !this.#settings.enabled) {
			if (this.#sweepTimer) clearInterval(this.#sweepTimer);
			this.#sweepTimer = undefined;
			return;
		}
		if (this.#sweepTimer) return;
		this.#sweepTimer = setInterval(() => {
			void this.sweep().catch(() => undefined);
		}, this.#sweepIntervalMs);
		this.#sweepTimer.unref?.();
	}

	async #sweepInternal(): Promise<void> {
		if (this.#stopped || !this.#settings.enabled) return;
		const initialSimulator = this.#simulator.getState();
		if (
			initialSimulator.capability.status !== 'available' ||
			!initialSimulator.capability.features.deviceManagement
		) {
			return;
		}

		// When all windows are hidden, SimulatorService pauses its fast poll.
		// Refresh inventory here once per sweep window so externally booted or
		// shut-down Simulators are reflected accurately.
		const halfSweep = Math.floor(this.#sweepIntervalMs / 2);
		if (this.#now() - initialSimulator.updatedAt >= halfSweep) {
			try {
				await this.#simulator.refresh();
			} catch {
				// Keep the latest known state if refresh fails transiently.
			}
			if (this.#stopped || !this.#settings.enabled) return;
		}

		const simulatorState = this.#simulator.getState();
		if (
			simulatorState.capability.status !== 'available' ||
			!simulatorState.capability.features.deviceManagement
		) {
			return;
		}
		this.#observeSimulatorState(simulatorState);

		const booted = simulatorState.devices.filter(
			(device) => device.state === 'booted' && device.isAvailable
		);
		if (booted.length === 0) {
			this.#emitIfChanged();
			return;
		}

		// Refresh agent discovery before acting on any held device so confirmed
		// dead holds can expire via AgentService and live sessions are fresh.
		const initialHolds = this.#agents.holds();
		const anyBootedHeld = booted.some((device) =>
			initialHolds.has(device.udid.toUpperCase())
		);
		if (
			anyBootedHeld &&
			this.#now() - this.#agents.getState().updatedAt >= halfSweep
		) {
			try {
				await this.#agents.refresh();
			} catch {
				// AgentService records unavailable discovery on failure; policy fails closed.
			}
			if (this.#stopped || !this.#settings.enabled) return;
		}

		const now = this.#now();
		const timeoutMinutes = this.#settings.timeoutMinutes;
		const timeoutMs = timeoutMinutes * 60_000;
		const context = this.#snapshotEvaluationContext();
		let mutated = false;

		for (const device of booted) {
			if (this.#stopped || !this.#settings.enabled) break;
			const key = device.udid.toUpperCase();
			const lastActivityAt = this.#ensureBootedActivity(key, now);
			const evaluation = this.#evaluateDevice(key, {
				now,
				timeoutMs,
				lastActivityAt,
				context,
			});

			if (evaluation.status === 'protected' && evaluation.keepsActive) {
				this.#lastActivityByDevice.set(key, Math.max(lastActivityAt, now));
				// In use after all: it waits out the idle timeout instead.
				this.#clearRelease(key);
				continue;
			}
			if (!evaluation.eligible) continue;

			const cooldownUntil = this.#failedShutdownCooldownUntil.get(key);
			if (cooldownUntil !== undefined && now < cooldownUntil) continue;

			this.#queueIdleShutdown(device.udid, device.name, {
				now,
				idleMs: evaluation.idleMs,
				timeoutMinutes,
				retainedUnconfirmedHold: evaluation.retainedUnconfirmedHold,
				released: evaluation.released,
			});
			mutated = true;
		}

		if (mutated) this.#touch();
		else this.#emitIfChanged();
	}

	#queueIdleShutdown(
		udid: string,
		deviceName: string,
		details: {
			now: number;
			idleMs: number;
			timeoutMinutes: number;
			retainedUnconfirmedHold: boolean;
			released: boolean;
		}
	): void {
		const key = udid.toUpperCase();
		const idleMinutes = Math.max(
			details.timeoutMinutes,
			Math.floor(details.idleMs / 60_000)
		);
		const holdNote = details.retainedUnconfirmedHold
			? ' (unconfirmed agent hold retained)'
			: '';
		const why = details.released
			? 'its lane or claim was released'
			: `${idleMinutes} min of inactivity`;
		const actionId = `${IDLE_SHUTDOWN_ACTION_PREFIX}${key}-${randomUUID()}`;
		const receipt = this.#simulator.runAction(
			{
				actionId,
				kind: 'device.shutdown',
				udid,
			},
			{
				assertLifecycleOwnership: () =>
					this.#assertStillEligibleForShutdown(udid, actionId),
				jobMessages: {
					queued: `Queued automatic shutdown after ${why}…`,
					running: `Shutting down automatically after ${why}…`,
					complete: `Shut down automatically after ${why}${holdNote}.`,
					cancelled: 'Automatic idle shutdown cancelled.',
				},
			}
		);

		const event: IdleSimulatorShutdownEvent = {
			id: `idle-event-${randomUUID()}`,
			udid,
			deviceName,
			triggeredAt: details.now,
			idleMs: details.idleMs,
			timeoutMinutes: details.timeoutMinutes,
			...(receipt.jobId ? { jobId: receipt.jobId } : {}),
			status: receipt.accepted ? 'queued' : 'failed',
			message: receipt.accepted
				? `Shutting down after ${why}${holdNote}…`
				: (receipt.error ?? 'Idle shutdown action was rejected.'),
			...(details.retainedUnconfirmedHold
				? { retainedUnconfirmedHold: true }
				: {}),
			trigger: details.released ? 'released' : 'idle',
			...(!receipt.accepted ? { completedAt: details.now } : {}),
		};
		this.#pushEvent(event);

		if (receipt.accepted && receipt.jobId) {
			this.#pendingShutdownByUdid.set(key, receipt.jobId);
			this.#eventsByJobId.set(receipt.jobId, event);
			this.#onLog?.(
				'info',
				`Queued idle shutdown for ${deviceName} (${udid}) after ${why}${holdNote}.`
			);
			// Handle synchronous mock providers that may already have settled the job.
			const currentJob = this.#simulator
				.getState()
				.jobs.find((job) => job.id === receipt.jobId);
			if (currentJob && !isActiveSimulatorJob(currentJob)) {
				this.#syncTrackedJob(currentJob);
			}
		} else {
			this.#failedShutdownCooldownUntil.set(
				key,
				details.now + this.#failureCooldownMs
			);
			this.#onLog?.(
				'warn',
				`Could not queue idle shutdown for ${deviceName} (${udid}): ${event.message}`
			);
		}
	}

	/**
	 * Final guard executed by SimulatorService after acquiring the exclusive
	 * per-device mutation lock and refreshing inventory. Aborts the shutdown if
	 * activity arrived, a hold/lane/session appeared, or the setting was turned off.
	 */
	#assertStillEligibleForShutdown(udid: string, ownActionId: string): void {
		if (this.#stopped || !this.#settings.enabled) {
			throw new SimulatorCommandError(
				'Automatic idle shutdown cancelled because auto-shutdown is disabled.',
				{ kind: 'aborted' }
			);
		}
		const key = udid.toUpperCase();
		const now = this.#now();
		const timeoutMs = this.#settings.timeoutMinutes * 60_000;
		const lastActivityAt = this.#ensureBootedActivity(key, now);
		const context = this.#snapshotEvaluationContext(ownActionId);
		const evaluation = this.#evaluateDevice(key, {
			now,
			timeoutMs,
			lastActivityAt,
			context,
			ignoreShutdownPending: true,
		});
		if (!evaluation.eligible) {
			throw new SimulatorCommandError(
				'Automatic idle shutdown cancelled because the Simulator became active.',
				{ kind: 'aborted' }
			);
		}
	}

	#snapshotEvaluationContext(ignoreActionId?: string): EvaluationContext {
		const simulatorState = this.#simulator.getState();
		const brokerState = this.#broker.getState();
		const holdingLanes = this.#lanes.holdingLanes();
		const agentState = this.#agents.getState();
		const holds = this.#agents.holds();
		const slimmingUdids = activeSlimmingUdids(this.#slimming?.getState());
		const recipeUdids = activeRecipeUdids(this.#recipes?.getState());
		const onlineSessions = onlineSessionsByUdid(brokerState);

		const laneByUdid = new Map<
			string,
			{
				starting?: boolean | undefined;
				metro: 'starting' | 'ready' | 'stopped';
			}
		>();
		for (const lane of holdingLanes) {
			const key = lane.simulatorUdid.toUpperCase();
			const existing = laneByUdid.get(key);
			if (!existing || lane.starting || lane.metro !== 'stopped') {
				laneByUdid.set(key, {
					starting: lane.starting,
					metro: lane.metro,
				});
			}
		}

		const activeSimulatorJobUdids = new Set<string>();
		for (const job of simulatorState.jobs) {
			if (!job.deviceUdid || !isActiveSimulatorJob(job)) continue;
			if (ignoreActionId !== undefined && job.actionId === ignoreActionId) {
				continue;
			}
			activeSimulatorJobUdids.add(job.deviceUdid.toUpperCase());
		}

		return {
			simulatorState,
			laneByUdid,
			holds,
			discovery: agentState.discovery,
			onlineSessions,
			activeSimulatorJobUdids,
			slimmingUdids,
			recipeUdids,
		};
	}

	#evaluateDevice(
		key: string,
		{
			now,
			timeoutMs,
			lastActivityAt,
			context,
			ignoreShutdownPending = false,
			releasedAt = this.#releasedAt.get(key),
		}: {
			now: number;
			timeoutMs: number;
			lastActivityAt: number;
			context: EvaluationContext;
			ignoreShutdownPending?: boolean;
			releasedAt?: number | undefined;
		}
	) {
		return evaluateBootedSimulatorIdle({
			udid: key,
			now,
			timeoutMs,
			lastActivityAt,
			...(context.laneByUdid.has(key)
				? { lane: context.laneByUdid.get(key) }
				: {}),
			...(context.holds.has(key) ? { hold: context.holds.get(key) } : {}),
			discovery: context.discovery,
			// The app a stopped lane left running is no sign of use: only a
			// session that connected after the lane went keeps the device. A
			// claim did not start the app, so any session keeps a device whose
			// claim ended.
			hasOnlineSession:
				releasedAt !== undefined && this.#releasedFromLane.has(key)
					? (context.onlineSessions.get(key) ?? Number.NEGATIVE_INFINITY) >
						releasedAt
					: context.onlineSessions.has(key),
			hasActiveSimulatorJob: context.activeSimulatorJobUdids.has(key),
			hasActiveSlimmingJob: context.slimmingUdids.has(key),
			hasActiveRecipeRun: context.recipeUdids.has(key),
			shutdownPending:
				!ignoreShutdownPending && this.#pendingShutdownByUdid.has(key),
			releasedAt,
		});
	}

	/**
	 * Notices a booted Simulator's last hold going away: a lane stopped, a
	 * claim released or expired. The first look only records what is held.
	 */
	#observeHolds(): void {
		const current = new Map<string, DeviceHold['via']>();
		try {
			for (const [udid, hold] of this.#agents.holds()) {
				current.set(udid.toUpperCase(), hold.via);
			}
		} catch {
			return;
		}
		const now = this.#now();
		let released = false;
		for (const [previous, via] of this.#heldVia ?? []) {
			if (!current.has(previous) && this.#bootedDevices.has(previous)) {
				this.#releasedAt.set(previous, now);
				if (via === 'lane') this.#releasedFromLane.add(previous);
				else this.#releasedFromLane.delete(previous);
				released = true;
			}
		}
		for (const udid of current.keys()) this.#clearRelease(udid);
		this.#heldVia = current;
		if (released) this.#scheduleReleaseSweep();
	}

	/** Something used or holds the Simulator: it waits out the idle timeout. */
	#clearRelease(key: string): void {
		this.#releasedAt.delete(key);
		this.#releasedFromLane.delete(key);
	}

	/** Sweeps once the release delay is over, instead of at the next interval. */
	#scheduleReleaseSweep(): void {
		if (this.#stopped || !this.#started || !this.#settings.enabled) return;
		if (this.#releaseSweepTimer) clearTimeout(this.#releaseSweepTimer);
		this.#releaseSweepTimer = setTimeout(() => {
			this.#releaseSweepTimer = undefined;
			void this.sweep().catch(() => undefined);
		}, RELEASED_SIMULATOR_SHUTDOWN_DELAY_MS + 1_000);
		this.#releaseSweepTimer.unref?.();
	}

	#ensureBootedActivity(key: string, now: number): number {
		const existing = this.#lastActivityByDevice.get(key);
		if (existing !== undefined) return existing;
		this.#lastActivityByDevice.set(key, now);
		return now;
	}

	#observeSimulatorState(state: SimulatorState): void {
		const now = this.#now();
		const currentlyBooted = new Set<string>();
		for (const device of state.devices) {
			if (device.state !== 'booted') continue;
			const key = device.udid.toUpperCase();
			currentlyBooted.add(key);
			if (!this.#bootedDevices.has(key)) {
				this.#bootedDevices.add(key);
				this.#lastActivityByDevice.set(
					key,
					Math.max(this.#lastActivityByDevice.get(key) ?? 0, now)
				);
				this.#failedShutdownCooldownUntil.delete(key);
				this.#clearRelease(key);
			}
		}
		for (const previous of [...this.#bootedDevices]) {
			if (!currentlyBooted.has(previous)) {
				this.#bootedDevices.delete(previous);
				this.#lastActivityByDevice.delete(previous);
				this.#failedShutdownCooldownUntil.delete(previous);
				this.#clearRelease(previous);
			}
		}

		const currentJobIds = new Set(state.jobs.map((job) => job.id));
		for (const seenId of [...this.#seenJobTimestamps.keys()]) {
			if (!currentJobIds.has(seenId)) this.#seenJobTimestamps.delete(seenId);
		}
		for (const job of state.jobs) {
			if (this.#eventsByJobId.has(job.id)) {
				this.#syncTrackedJob(job);
				continue;
			}
			if (
				!job.deviceUdid ||
				job.actionId.startsWith(IDLE_SHUTDOWN_ACTION_PREFIX) ||
				job.kind === 'device.shutdown'
			) {
				continue;
			}
			const timestamp = job.finishedAt ?? job.startedAt ?? job.createdAt;
			if (this.#seenJobTimestamps.get(job.id) === timestamp) continue;
			this.#seenJobTimestamps.set(job.id, timestamp);
			const key = job.deviceUdid.toUpperCase();
			if (currentlyBooted.has(key)) {
				this.#lastActivityByDevice.set(
					key,
					Math.max(this.#lastActivityByDevice.get(key) ?? 0, timestamp)
				);
				this.#failedShutdownCooldownUntil.delete(key);
				const releasedAt = this.#releasedAt.get(key);
				if (releasedAt !== undefined && timestamp > releasedAt) {
					this.#clearRelease(key);
				}
			}
		}
	}

	#syncTrackedJob(job: SimulatorJob): void {
		const event = this.#eventsByJobId.get(job.id);
		if (!event) return;
		event.status = eventStatusFromJob(job.status);
		event.message = job.message;
		if (job.finishedAt !== undefined) event.completedAt = job.finishedAt;
		if (isActiveSimulatorJob(job)) return;

		this.#eventsByJobId.delete(job.id);
		const key = event.udid.toUpperCase();
		if (this.#pendingShutdownByUdid.get(key) === job.id) {
			this.#pendingShutdownByUdid.delete(key);
		}
		if (event.status === 'failed') {
			this.#failedShutdownCooldownUntil.set(
				key,
				this.#now() + this.#failureCooldownMs
			);
			this.#onLog?.(
				'warn',
				`Idle shutdown failed for ${event.deviceName} (${event.udid}): ${event.message}`
			);
		} else if (event.status === 'complete') {
			this.#onLog?.(
				'info',
				`Shut down ${event.deviceName} (${event.udid}): ${event.message}`
			);
		} else if (event.status === 'cancelled') {
			this.#onLog?.(
				'info',
				`Idle shutdown cancelled for ${event.deviceName} (${event.udid}): ${event.message}`
			);
		}
	}

	#observeBrokerState(state: DesktopState): void {
		const now = this.#now();
		const nextOnline = new Set<string>();
		for (const session of state.devices) {
			if (!session.info.simulatorUdid) continue;
			const key = session.info.simulatorUdid.toUpperCase();
			if (session.status === 'online') {
				nextOnline.add(key);
				// A session that connected after a release is someone using it.
				const releasedAt = this.#releasedAt.get(key);
				if (releasedAt !== undefined && session.connectedAt > releasedAt) {
					this.#clearRelease(key);
				}
				if (this.#bootedDevices.has(key)) {
					this.#lastActivityByDevice.set(
						key,
						Math.max(
							this.#lastActivityByDevice.get(key) ?? 0,
							session.lastSeenAt,
							now
						)
					);
				}
			} else if (
				session.status === 'offline' &&
				this.#onlineSessionUdids.has(key) &&
				this.#bootedDevices.has(key)
			) {
				this.#lastActivityByDevice.set(
					key,
					Math.max(
						this.#lastActivityByDevice.get(key) ?? 0,
						session.lastSeenAt,
						now
					)
				);
			}
		}
		this.#onlineSessionUdids = nextOnline;
	}

	#observeLaneState(state: LaneState): void {
		const now = this.#now();
		const nextActiveMetro = new Set<string>();
		for (const lane of state.lanes) {
			const key = lane.simulatorUdid.toUpperCase();
			const metroActive = lane.metro === 'starting' || lane.metro === 'ready';
			if (metroActive) nextActiveMetro.add(key);
			if (!this.#bootedDevices.has(key)) continue;
			const laneActivity = Math.max(
				lane.startedAt,
				lane.lastLaunchedAt ?? 0,
				lane.agent?.lastSeenAt ?? 0,
				metroActive ? now : 0
			);
			this.#lastActivityByDevice.set(
				key,
				Math.max(this.#lastActivityByDevice.get(key) ?? 0, laneActivity)
			);
		}
		for (const previous of this.#activeMetroUdids) {
			if (!nextActiveMetro.has(previous) && this.#bootedDevices.has(previous)) {
				this.#lastActivityByDevice.set(
					previous,
					Math.max(this.#lastActivityByDevice.get(previous) ?? 0, now)
				);
			}
		}
		this.#activeMetroUdids = nextActiveMetro;
		this.#observeHolds();
	}

	#observeAgentState(state: AgentState): void {
		for (const claim of state.claims) {
			const key = claim.simulatorUdid.toUpperCase();
			if (!this.#bootedDevices.has(key)) continue;
			this.#lastActivityByDevice.set(
				key,
				Math.max(this.#lastActivityByDevice.get(key) ?? 0, claim.claimedAt)
			);
		}
		for (const [udid, attached] of Object.entries(state.byDevice)) {
			const key = udid.toUpperCase();
			if (!this.#bootedDevices.has(key)) continue;
			for (const agent of attached) {
				if (agent.via !== 'touch') continue;
				this.#lastActivityByDevice.set(
					key,
					Math.max(this.#lastActivityByDevice.get(key) ?? 0, agent.lastSeenAt)
				);
				const releasedAt = this.#releasedAt.get(key);
				if (releasedAt !== undefined && agent.lastSeenAt > releasedAt) {
					this.#clearRelease(key);
				}
			}
		}
		this.#observeHolds();
	}

	#observeSlimmingState(state: SlimmingState): void {
		const now = this.#now();
		const nextActive = activeSlimmingUdids(state);
		for (const key of nextActive) {
			if (this.#bootedDevices.has(key)) {
				this.#lastActivityByDevice.set(
					key,
					Math.max(this.#lastActivityByDevice.get(key) ?? 0, now)
				);
			}
		}
		for (const previous of this.#activeSlimmingUdids) {
			if (!nextActive.has(previous) && this.#bootedDevices.has(previous)) {
				this.#lastActivityByDevice.set(
					previous,
					Math.max(this.#lastActivityByDevice.get(previous) ?? 0, now)
				);
			}
		}
		this.#activeSlimmingUdids = nextActive;
	}

	#observeRecipeState(state: RecipeState): void {
		const now = this.#now();
		const nextActive = activeRecipeUdids(state);
		for (const key of nextActive) {
			if (this.#bootedDevices.has(key)) {
				this.#lastActivityByDevice.set(
					key,
					Math.max(this.#lastActivityByDevice.get(key) ?? 0, now)
				);
			}
		}
		for (const previous of this.#activeRecipeUdids) {
			if (!nextActive.has(previous) && this.#bootedDevices.has(previous)) {
				this.#lastActivityByDevice.set(
					previous,
					Math.max(this.#lastActivityByDevice.get(previous) ?? 0, now)
				);
			}
		}
		this.#activeRecipeUdids = nextActive;
	}

	#projectDevices(now: number): Record<string, IdleSimulatorDeviceStatus> {
		const timeoutMs = this.#settings.timeoutMinutes * 60_000;
		const context = this.#snapshotEvaluationContext();
		const byDevice: Record<string, IdleSimulatorDeviceStatus> =
			Object.create(null);
		for (const device of context.simulatorState.devices) {
			if (device.state !== 'booted') continue;
			const key = device.udid.toUpperCase();
			const lastActivityAt = this.#ensureBootedActivity(key, now);
			const evaluation = this.#evaluateDevice(key, {
				now,
				timeoutMs,
				lastActivityAt,
				context,
			});
			byDevice[device.udid] = {
				udid: device.udid,
				lastActivityAt,
				status: evaluation.status,
				...(evaluation.status === 'protected'
					? { protectionReason: evaluation.protectionReason }
					: {}),
				...(evaluation.status === 'idle'
					? { idleUntilAt: evaluation.idleUntilAt }
					: {}),
				...(evaluation.deadHoldPresent ? { deadHoldPresent: true } : {}),
			};
		}
		return byDevice;
	}

	#pushEvent(event: IdleSimulatorShutdownEvent): void {
		this.#recentEvents.unshift(event);
		if (this.#recentEvents.length > MAX_IDLE_SHUTDOWN_EVENTS) {
			this.#recentEvents.length = MAX_IDLE_SHUTDOWN_EVENTS;
		}
	}

	/**
	 * Broadcasts only when settings, events, booted device statuses, or an idle
	 * device's activity timestamp shifted meaningfully — avoiding IPC chatter on
	 * high-frequency broker updates.
	 */
	#emitIfChanged(): void {
		const now = this.#now();
		const byDevice = this.#projectDevices(now);
		const structuralKey = JSON.stringify({
			settings: this.#settings,
			events: this.#recentEvents,
			devices: Object.values(byDevice)
				.sort((a, b) => a.udid.localeCompare(b.udid))
				.map((entry) => ({
					udid: entry.udid,
					status: entry.status,
					protectionReason: entry.protectionReason,
					deadHoldPresent: entry.deadHoldPresent,
				})),
		});
		let idleActivityShifted = false;
		const nextIdleActivity = new Map<string, number>();
		for (const entry of Object.values(byDevice)) {
			if (entry.status !== 'idle') continue;
			nextIdleActivity.set(entry.udid, entry.lastActivityAt);
			const previous = this.#lastBroadcastIdleActivity.get(entry.udid);
			if (
				previous === undefined ||
				Math.abs(entry.lastActivityAt - previous) >= IDLE_ACTIVITY_EMIT_DELTA_MS
			) {
				idleActivityShifted = true;
			}
		}
		if (structuralKey !== this.#lastBroadcastKey || idleActivityShifted) {
			this.#lastBroadcastKey = structuralKey;
			this.#lastBroadcastIdleActivity = nextIdleActivity;
			this.#touch(byDevice);
		}
	}

	#touch(byDevice?: Record<string, IdleSimulatorDeviceStatus>): void {
		this.#revision += 1;
		this.#updatedAt = this.#now();
		const projected = byDevice ?? this.#projectDevices(this.#updatedAt);
		this.#lastBroadcastKey = JSON.stringify({
			settings: this.#settings,
			events: this.#recentEvents,
			devices: Object.values(projected)
				.sort((a, b) => a.udid.localeCompare(b.udid))
				.map((entry) => ({
					udid: entry.udid,
					status: entry.status,
					protectionReason: entry.protectionReason,
					deadHoldPresent: entry.deadHoldPresent,
				})),
		});
		const nextIdleActivity = new Map<string, number>();
		for (const entry of Object.values(projected)) {
			if (entry.status === 'idle') {
				nextIdleActivity.set(entry.udid, entry.lastActivityAt);
			}
		}
		this.#lastBroadcastIdleActivity = nextIdleActivity;
		if (this.#stopped) return;
		const state = idleSimulatorShutdownStateSchema.parse({
			revision: this.#revision,
			updatedAt: this.#updatedAt,
			settings: this.#settings,
			byDevice: projected,
			recentEvents: this.#recentEvents.map((event) => ({ ...event })),
		});
		for (const listener of this.#listeners) {
			try {
				listener(state);
			} catch {
				// One failing listener must not disrupt idle cleanup monitoring.
			}
		}
	}
}
