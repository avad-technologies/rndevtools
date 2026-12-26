import { randomUUID } from 'node:crypto';
import type { AgentState } from '../shared/agent-protocol';
import type { DeviceHold } from '../shared/device-hold';
import type { LaneState } from '../shared/lane-protocol';
import type { DesktopState, DeviceSession } from '../shared/protocol';
import type { RecipeState } from '../shared/recipe-protocol';
import {
	evaluateBootedSimulatorIdle,
	IDLE_SHUTDOWN_WARNING_MS,
	type IdleSimulatorDeviceStatus,
	type IdleSimulatorEvaluation,
	type IdleSimulatorShutdownEvent,
	type IdleSimulatorShutdownSettings,
	type IdleSimulatorShutdownState,
	idleSimulatorShutdownSettingsSchema,
	idleSimulatorShutdownStateSchema,
	keepAwakeSimulatorsSchema,
	MAX_IDLE_SHUTDOWN_EVENTS,
	RELEASED_SIMULATOR_SHUTDOWN_DELAY_MS,
	type SimulatorKeepAwakeRequest,
	simulatorKeepAwakeRequestSchema,
} from '../shared/simulator-idle-shutdown-protocol';
import {
	type SimulatorAction,
	type SimulatorActionReceipt,
	type SimulatorJob,
	type SimulatorState,
	UDID_PATTERN,
} from '../shared/simulator-protocol';
import {
	activeRecipeUdids,
	activeSimulatorJobUdids,
	activeSlimmingUdids,
	isActiveSimulatorJob,
	isPassiveCapture,
} from '../shared/simulator-work';
import type { SlimmingState } from '../shared/slimming-protocol';
import { SimulatorCommandError } from './simulator-command-runner';
import type { SimulatorActionContext } from './simulator-service';

const DEFAULT_SWEEP_INTERVAL_MS = 60_000;
const DEFAULT_FAILURE_COOLDOWN_MS = 5 * 60_000;
const IDLE_ACTIVITY_EMIT_DELTA_MS = 30_000;
/** How long after a deadline its own sweep runs, so the deadline has passed. */
const DEADLINE_SWEEP_MARGIN_MS = 1_000;
export const IDLE_SHUTDOWN_ACTION_PREFIX = 'idle-shutdown-';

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
		simulatorUdid: string;
		starting?: boolean | undefined;
	}[];
	subscribe: (listener: (state: LaneState) => void) => () => void;
};

export type IdleShutdownAgentPort = {
	getState: () => AgentState;
	holds: () => ReadonlyMap<string, DeviceHold>;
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
	startingLaneUdids: ReadonlySet<string>;
	holds: ReadonlyMap<string, DeviceHold>;
	activeSimulatorJobUdids: ReadonlySet<string>;
	slimmingUdids: ReadonlySet<string>;
	recipeUdids: ReadonlySet<string>;
};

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

/**
 * Changes when a connected app navigates: the screen it shows, and its newest
 * route event, for whichever of the two it reports. Its list of events may
 * start or end with the newest.
 */
function navigationMarker({ routes, routeEvents }: DeviceSession['tools']) {
	return JSON.stringify([
		routes.find((route) => route.isCurrent)?.path,
		routeEvents[0]?.id,
		routeEvents.at(-1)?.id,
	]);
}

/** What a held Simulator keeps after it shuts down, for the job and its event. */
function keptHoldNote(via: DeviceHold['via'] | undefined): string {
	if (via === undefined) return '';
	return via === 'lane' ? ' Its lane is kept.' : ' Its claim is kept.';
}

/**
 * Tracks when each booted Simulator was last used (Simulator jobs, apps that
 * connect or navigate, lane starts and launches, agent touches and claims, HID
 * input, and CLI/MCP commands), announces the shutdown of idle ones, and shuts
 * them down through RN Devtools' normal `device.shutdown` job queue.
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
	readonly #readKeepAwake: () => readonly string[];
	readonly #saveKeepAwake: (udids: readonly string[]) => Promise<void>;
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
	/**
	 * Booted Simulators whose shutdown was announced, and when. One from before
	 * the last use no longer counts; see `evaluateBootedSimulatorIdle`.
	 */
	readonly #warnedAt = new Map<string, number>();
	/** A fixed deadline for this boot only. Never written to the settings file. */
	readonly #snoozedUntil = new Map<string, number>();
	/** The Simulators held at the last look, to notice a release. */
	#heldVia: ReadonlyMap<string, DeviceHold['via']> | undefined;
	/** Fires at the next shutdown deadline or Keep awake expiry. */
	#deadlineTimer: NodeJS.Timeout | undefined;

	#onlineSessionUdids = new Set<string>();
	/** Where each connected app last navigated to, by session. */
	#navigationMarkers = new Map<string, string>();
	#activeSlimmingUdids = new Set<string>();
	#activeRecipeUdids = new Set<string>();
	#settings: IdleSimulatorShutdownSettings;
	/** Upper-cased UDIDs the operator keeps awake. */
	#keepAwake: ReadonlySet<string>;
	#keepAwakeWrites: Promise<void> = Promise.resolve();
	/** Writes are serial, so the last request to enable each pin covers earlier ones too. */
	readonly #pendingKeepAwake = new Map<string, Promise<void>>();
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
		readKeepAwake,
		saveKeepAwake,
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
		readKeepAwake: () => readonly string[];
		saveKeepAwake: (udids: readonly string[]) => Promise<void>;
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
		this.#readKeepAwake = readKeepAwake;
		this.#saveKeepAwake = saveKeepAwake;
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
		this.#keepAwake = this.#storedKeepAwake();
		this.#updatedAt = now();
	}

	start(): void {
		if (this.#started) return;
		this.#started = true;
		this.#stopped = false;
		this.#settings = idleSimulatorShutdownSettingsSchema.parse(
			this.#readSettings()
		);
		this.#keepAwake = this.#storedKeepAwake();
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
		this.#snoozedUntil.clear();
		if (this.#sweepTimer) clearInterval(this.#sweepTimer);
		this.#sweepTimer = undefined;
		if (this.#deadlineTimer) clearTimeout(this.#deadlineTimer);
		this.#deadlineTimer = undefined;
		for (const unsubscribe of this.#unsubscribers.splice(0)) {
			try {
				unsubscribe();
			} catch {
				// One failing unsubscriber must not interrupt teardown.
			}
		}
		await this.#sweepPromise?.catch(() => undefined);
		await this.#keepAwakeWrites.catch(() => undefined);
	}

	subscribe(listener: IdleShutdownListener): () => void {
		this.#listeners.add(listener);
		return () => this.#listeners.delete(listener);
	}

	getState = (): IdleSimulatorShutdownState =>
		this.#stateOf(this.#projectDevices(this.#now()));

	#stateOf(
		byDevice: Record<string, IdleSimulatorDeviceStatus>
	): IdleSimulatorShutdownState {
		return idleSimulatorShutdownStateSchema.parse({
			revision: this.#revision,
			updatedAt: this.#updatedAt,
			settings: this.#settings,
			keepAwake: [...this.#keepAwake],
			byDevice,
			recentEvents: this.#recentEvents.map((event) => ({ ...event })),
		});
	}

	#storedKeepAwake(): ReadonlySet<string> {
		return new Set(this.#readKeepAwake().map((udid) => udid.toUpperCase()));
	}

	async setSettings(
		value: IdleSimulatorShutdownSettings
	): Promise<IdleSimulatorShutdownState> {
		const parsed = idleSimulatorShutdownSettingsSchema.parse(value);
		// Save before applying so UI never reflects a setting that would vanish on restart.
		await this.#saveSettings(parsed);
		this.#settings = parsed;
		this.#failedShutdownCooldownUntil.clear();
		// What was announced follows the old settings: under the new, it warns anew.
		this.#warnedAt.clear();
		// Turned off, a release shuts nothing down, nor once it is on again.
		if (!parsed.enabled) this.#releasedAt.clear();
		this.#syncSweepTimer();
		this.#scheduleDeadlineSweep();
		this.#touch();
		return this.getState();
	}

	/** Guards shutdown during a save without reporting an unsaved preference. */
	isKeepAwakePending(udid: string): boolean {
		return this.#pendingKeepAwake.has(udid.toUpperCase());
	}

	/**
	 * Keeps one Simulator awake, or stops doing so, which starts a whole idle
	 * window. Changes queue up, so two at once never undo each other.
	 */
	async setKeepAwake(
		value: SimulatorKeepAwakeRequest
	): Promise<IdleSimulatorShutdownState> {
		const { udid, keepAwake, durationMinutes } =
			simulatorKeepAwakeRequestSchema.parse(value);
		const key = udid.toUpperCase();
		if (durationMinutes !== undefined) {
			const now = this.#now();
			// Protect a shutdown already waiting on the device lock. A second
			// click on the same warning must not move the deadline.
			if (
				!this.#stopped &&
				this.#bootedDevices.has(key) &&
				!this.#keepAwake.has(key) &&
				this.#snoozeDeadline(key, now) === undefined
			) {
				this.#snoozedUntil.set(key, now + durationMinutes * 60_000);
				// Re-evaluate the actual last use at expiry and warn afresh if due.
				this.#warnedAt.delete(key);
				this.#releasedAt.delete(key);
				this.#scheduleDeadlineSweep();
				this.#touch();
			}
			return this.getState();
		}
		const write = this.#keepAwakeWrites
			.catch(() => undefined)
			.then(async () => {
				if (!keepAwake && !this.#keepAwake.has(key)) {
					this.#snoozedUntil.delete(key);
					return;
				}
				// Simulators that no longer exist leave the list with the next change.
				const known = new Set(
					this.#simulator
						.getState()
						.devices.map((device) => device.udid.toUpperCase())
				);
				const next = [...this.#keepAwake].filter(
					(entry) => entry !== key && (known.size === 0 || known.has(entry))
				);
				if (keepAwake) next.push(key);
				await this.#saveKeepAwake(keepAwakeSimulatorsSchema.parse(next));
				this.#keepAwake = new Set(next);
				this.#snoozedUntil.delete(key);
			})
			.finally(() => {
				if (this.#pendingKeepAwake.get(key) === write) {
					this.#pendingKeepAwake.delete(key);
				}
			});
		this.#keepAwakeWrites = write;
		if (keepAwake) {
			// Protect the device before recordActivity can notify any listeners.
			this.#pendingKeepAwake.set(key, write);
			this.recordActivity(key);
		}
		await write;
		if (!keepAwake) this.recordActivity(key);
		this.#scheduleDeadlineSweep();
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
		this.#releasedAt.delete(key);
		if (this.#bootedDevices.has(key)) {
			this.#emitIfChanged();
		}
	}

	/**
	 * Evaluates all booted Simulators: announces the shutdown of those that have
	 * just been unused for the configured timeout, and queues normal
	 * `device.shutdown` jobs for those announced or released long enough ago.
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

		const now = this.#now();
		const context = this.#snapshotEvaluationContext();
		let changed = false;
		for (const device of booted) {
			if (this.#stopped || !this.#settings.enabled) break;
			const key = device.udid.toUpperCase();
			const lastActivityAt = this.#ensureBootedActivity(key, now);
			const evaluation = this.#evaluateDevice(key, now, context);

			if (evaluation.status === 'protected') {
				if (evaluation.keepsActive) {
					this.#lastActivityByDevice.set(key, Math.max(lastActivityAt, now));
					// In use after all: it waits out the idle timeout instead.
					this.#releasedAt.delete(key);
				}
				continue;
			}
			if (evaluation.status === 'shutting-down' || this.isKeepAwakePending(key))
				continue;
			// One that just failed is neither announced nor tried again yet.
			if (now < (this.#failedShutdownCooldownUntil.get(key) ?? 0)) continue;
			if (!evaluation.eligible) {
				if (evaluation.status === 'idle' && evaluation.warningDue) {
					this.#warnedAt.set(key, now);
					this.#onLog?.(
						'info',
						`${device.name} (${device.udid}) has had no use for ${this.#settings.timeoutMinutes} min and shuts down in ${IDLE_SHUTDOWN_WARNING_MS / 60_000} min unless something uses it.`
					);
					changed = true;
				}
				continue;
			}

			this.#queueIdleShutdown(device.udid, device.name, {
				now,
				idleMs: evaluation.idleMs,
				released: evaluation.released,
				heldVia: context.holds.get(key)?.via,
			});
			changed = true;
		}
		this.#scheduleDeadlineSweep();

		if (changed) this.#touch();
		else this.#emitIfChanged();
	}

	#queueIdleShutdown(
		udid: string,
		deviceName: string,
		details: {
			now: number;
			idleMs: number;
			released: boolean;
			heldVia: DeviceHold['via'] | undefined;
		}
	): void {
		const key = udid.toUpperCase();
		const { timeoutMinutes } = this.#settings;
		const idleMinutes = Math.max(
			timeoutMinutes,
			Math.floor(details.idleMs / 60_000)
		);
		const why = details.released
			? 'its lane or claim was released'
			: `${idleMinutes} min without use`;
		const kept = keptHoldNote(details.heldVia);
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
					complete: `Shut down automatically after ${why}.${kept}`,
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
			timeoutMinutes,
			...(receipt.jobId ? { jobId: receipt.jobId } : {}),
			status: receipt.accepted ? 'queued' : 'failed',
			message: receipt.accepted
				? `Shutting down after ${why}…${kept}`
				: (receipt.error ?? 'Idle shutdown action was rejected.'),
			...(details.heldVia ? { heldVia: details.heldVia } : {}),
			trigger: details.released ? 'released' : 'idle',
			...(!receipt.accepted ? { completedAt: details.now } : {}),
		};
		this.#pushEvent(event);

		if (receipt.accepted && receipt.jobId) {
			this.#pendingShutdownByUdid.set(key, receipt.jobId);
			this.#eventsByJobId.set(receipt.jobId, event);
			this.#onLog?.(
				'info',
				`Queued idle shutdown for ${deviceName} (${udid}) after ${why}.${kept}`
			);
			// Handle synchronous mock providers that may already have settled the job.
			const currentJob = this.#simulator
				.getState()
				.jobs.find((job) => job.id === receipt.jobId);
			if (currentJob && !isActiveSimulatorJob(currentJob)) {
				this.#syncTrackedJob(currentJob);
			}
		} else {
			this.#noteFailedShutdown(key, details.now);
			this.#onLog?.(
				'warn',
				`Could not queue idle shutdown for ${deviceName} (${udid}): ${event.message}`
			);
		}
	}

	/**
	 * Final guard executed by SimulatorService after acquiring the exclusive
	 * per-device mutation lock and refreshing inventory. Aborts the shutdown if
	 * something used or took the Simulator, or the setting was turned off.
	 */
	#assertStillEligibleForShutdown(udid: string, ownActionId: string): void {
		if (this.#stopped || !this.#settings.enabled) {
			throw new SimulatorCommandError(
				'Automatic idle shutdown cancelled because auto-shutdown is disabled.',
				{ kind: 'aborted' }
			);
		}
		const evaluation = this.#evaluateDevice(
			udid.toUpperCase(),
			this.#now(),
			this.#snapshotEvaluationContext(ownActionId),
			{ ignoreShutdownPending: true }
		);
		if (!evaluation.eligible || this.isKeepAwakePending(udid)) {
			throw new SimulatorCommandError(
				'Automatic idle shutdown cancelled because the Simulator became active.',
				{ kind: 'aborted' }
			);
		}
	}

	#snapshotEvaluationContext(ignoreActionId?: string): EvaluationContext {
		const simulatorState = this.#simulator.getState();
		return {
			simulatorState,
			startingLaneUdids: new Set(
				this.#lanes
					.holdingLanes()
					.filter((lane) => lane.starting)
					.map((lane) => lane.simulatorUdid.toUpperCase())
			),
			holds: this.#agents.holds(),
			activeSimulatorJobUdids: activeSimulatorJobUdids(
				{ jobs: simulatorState.jobs.filter((job) => !isPassiveCapture(job)) },
				ignoreActionId
			),
			slimmingUdids: activeSlimmingUdids(this.#slimming?.getState()),
			recipeUdids: activeRecipeUdids(this.#recipes?.getState()),
		};
	}

	#snoozeDeadline(key: string, now: number): number | undefined {
		const until = this.#snoozedUntil.get(key);
		if (until === undefined || until > now) return until;
		this.#snoozedUntil.delete(key);
		return undefined;
	}

	#evaluateDevice(
		key: string,
		now: number,
		context: EvaluationContext,
		{ ignoreShutdownPending = false }: { ignoreShutdownPending?: boolean } = {}
	): IdleSimulatorEvaluation {
		return evaluateBootedSimulatorIdle({
			now,
			timeoutMs: this.#settings.timeoutMinutes * 60_000,
			lastActivityAt: this.#ensureBootedActivity(key, now),
			hasActiveSimulatorJob: context.activeSimulatorJobUdids.has(key),
			hasActiveSlimmingJob: context.slimmingUdids.has(key),
			hasActiveRecipeRun: context.recipeUdids.has(key),
			laneStarting: context.startingLaneUdids.has(key),
			keptAwake:
				this.#keepAwake.has(key) ||
				this.#snoozeDeadline(key, now) !== undefined,
			shutdownPending:
				!ignoreShutdownPending && this.#pendingShutdownByUdid.has(key),
			warnedAt: this.#warnedAt.get(key),
			// Held again since: whoever holds it now has not released it.
			releasedAt: context.holds.has(key)
				? undefined
				: this.#releasedAt.get(key),
		});
	}

	/**
	 * Something used a booted Simulator at `at`. It waits out a whole idle
	 * timeout from then, whatever was announced or released before.
	 */
	#noteUse(key: string, at: number): void {
		if (!this.#bootedDevices.has(key)) return;
		if (at <= (this.#lastActivityByDevice.get(key) ?? 0)) return;
		this.#lastActivityByDevice.set(key, at);
		this.#failedShutdownCooldownUntil.delete(key);
		const releasedAt = this.#releasedAt.get(key);
		if (releasedAt !== undefined && at > releasedAt) {
			this.#releasedAt.delete(key);
		}
	}

	/** What was announced did not happen: it waits, then is announced anew. */
	#noteFailedShutdown(key: string, at: number): void {
		this.#failedShutdownCooldownUntil.set(key, at + this.#failureCooldownMs);
		this.#warnedAt.delete(key);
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
			if (current.has(previous) || !this.#bootedDevices.has(previous)) continue;
			// A stopped lane started the app it leaves running, so that app is no
			// sign of use. A claim did not, so an app connected as it ends may be
			// someone else's: the Simulator waits out the idle timeout instead.
			if (via === 'claim' && this.#onlineSessionUdids.has(previous)) {
				this.#noteUse(previous, now);
				continue;
			}
			if (
				!this.#settings.enabled ||
				this.#snoozeDeadline(previous, now) !== undefined
			)
				continue;
			this.#releasedAt.set(previous, now);
			released = true;
		}
		for (const udid of current.keys()) this.#releasedAt.delete(udid);
		this.#heldVia = current;
		if (released) this.#scheduleDeadlineSweep();
	}

	/**
	 * Sweeps at the next announced or released shutdown or Keep awake expiry.
	 * Temporary holds still expire while auto-shutdown is turned off.
	 */
	#scheduleDeadlineSweep(): void {
		if (this.#deadlineTimer) clearTimeout(this.#deadlineTimer);
		this.#deadlineTimer = undefined;
		if (this.#stopped || !this.#started) return;
		const now = this.#now();
		const pending = [
			...this.#snoozedUntil.values(),
			...[...this.#releasedAt.values()].map(
				(at) => at + RELEASED_SIMULATOR_SHUTDOWN_DELAY_MS
			),
			...[...this.#warnedAt.values()].map(
				(at) => at + IDLE_SHUTDOWN_WARNING_MS
			),
		].filter((at) => at > now);
		if (pending.length === 0) return;
		this.#deadlineTimer = setTimeout(
			() => {
				this.#deadlineTimer = undefined;
				if (!this.#settings.enabled) {
					this.#emitIfChanged();
					this.#scheduleDeadlineSweep();
					return;
				}
				void this.sweep().catch(() => undefined);
			},
			Math.min(...pending) - now + DEADLINE_SWEEP_MARGIN_MS
		);
		this.#deadlineTimer.unref?.();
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
				this.#releasedAt.delete(key);
				this.#warnedAt.delete(key);
			}
		}
		for (const previous of [...this.#bootedDevices]) {
			if (!currentlyBooted.has(previous)) {
				this.#bootedDevices.delete(previous);
				this.#lastActivityByDevice.delete(previous);
				this.#failedShutdownCooldownUntil.delete(previous);
				this.#releasedAt.delete(previous);
				this.#warnedAt.delete(previous);
				this.#snoozedUntil.delete(previous);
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
				isPassiveCapture(job) ||
				job.actionId.startsWith(IDLE_SHUTDOWN_ACTION_PREFIX) ||
				job.kind === 'device.shutdown'
			) {
				continue;
			}
			const timestamp = job.finishedAt ?? job.startedAt ?? job.createdAt;
			if (this.#seenJobTimestamps.get(job.id) === timestamp) continue;
			this.#seenJobTimestamps.set(job.id, timestamp);
			this.#noteUse(job.deviceUdid.toUpperCase(), timestamp);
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
			this.#noteFailedShutdown(key, this.#now());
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
			// Explicit cancellation is use. An hour's snooze has its own deadline.
			const now = this.#now();
			if (this.#snoozeDeadline(key, now) === undefined) this.#noteUse(key, now);
			this.#onLog?.(
				'info',
				`Idle shutdown cancelled for ${event.deviceName} (${event.udid}): ${event.message}`
			);
		}
	}

	#observeBrokerState(state: DesktopState): void {
		const online = new Set<string>();
		const markers = new Map<string, string>();
		for (const session of state.devices) {
			if (session.status !== 'online' || !session.info.simulatorUdid) continue;
			const key = session.info.simulatorUdid.toUpperCase();
			online.add(key);
			// Opening or reloading the app is use. Staying connected is not: an
			// app nobody looks at stays connected for days.
			this.#noteUse(key, session.connectedAt);
			// Neither are its snapshots, which come every second, but navigating
			// is, and it shows taps made outside RN Devtools too.
			const marker = navigationMarker(session.tools);
			markers.set(session.info.id, marker);
			const previous = this.#navigationMarkers.get(session.info.id);
			if (previous !== undefined && previous !== marker) {
				this.#noteUse(key, this.#now());
			}
		}
		this.#onlineSessionUdids = online;
		this.#navigationMarkers = markers;
	}

	#observeLaneState(state: LaneState): void {
		for (const lane of state.lanes) {
			// Its Metro is no sign of use: it runs for as long as the lane does.
			this.#noteUse(
				lane.simulatorUdid.toUpperCase(),
				Math.max(
					lane.startedAt,
					lane.lastLaunchedAt ?? 0,
					lane.agent?.lastSeenAt ?? 0
				)
			);
		}
		this.#observeHolds();
	}

	#observeAgentState(state: AgentState): void {
		for (const claim of state.claims) {
			this.#noteUse(claim.simulatorUdid.toUpperCase(), claim.claimedAt);
		}
		for (const [udid, attached] of Object.entries(state.byDevice)) {
			for (const agent of attached) {
				if (agent.via !== 'touch') continue;
				this.#noteUse(udid.toUpperCase(), agent.lastSeenAt);
			}
		}
		this.#observeHolds();
	}

	#observeSlimmingState(state: SlimmingState): void {
		const active = activeSlimmingUdids(state);
		this.#noteWork(this.#activeSlimmingUdids, active);
		this.#activeSlimmingUdids = active;
	}

	#observeRecipeState(state: RecipeState): void {
		const active = activeRecipeUdids(state);
		this.#noteWork(this.#activeRecipeUdids, active);
		this.#activeRecipeUdids = active;
	}

	/** Work counts as use while it runs and at the moment it ends. */
	#noteWork(previous: ReadonlySet<string>, active: ReadonlySet<string>): void {
		const now = this.#now();
		for (const key of new Set([...previous, ...active])) {
			this.#noteUse(key, now);
		}
	}

	#projectDevices(now: number): Record<string, IdleSimulatorDeviceStatus> {
		const context = this.#snapshotEvaluationContext();
		const byDevice: Record<string, IdleSimulatorDeviceStatus> =
			Object.create(null);
		for (const device of context.simulatorState.devices) {
			if (device.state !== 'booted') continue;
			const key = device.udid.toUpperCase();
			const lastActivityAt = this.#ensureBootedActivity(key, now);
			const evaluation = this.#evaluateDevice(key, now, context);
			const heldVia = context.holds.get(key)?.via;
			const snoozedUntil = this.#snoozeDeadline(key, now);
			byDevice[device.udid] = {
				udid: device.udid,
				lastActivityAt,
				status: evaluation.status,
				...(snoozedUntil !== undefined ? { snoozedUntil } : {}),
				...(evaluation.status === 'protected'
					? { protectionReason: evaluation.protectionReason }
					: {}),
				...('idleUntilAt' in evaluation && evaluation.idleUntilAt !== undefined
					? { idleUntilAt: evaluation.idleUntilAt }
					: {}),
				...('shutdownAt' in evaluation && evaluation.shutdownAt !== undefined
					? { shutdownAt: evaluation.shutdownAt }
					: {}),
				...(heldVia ? { heldVia } : {}),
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
	 * What a broadcast has to follow at once. An idle Simulator's activity is
	 * left out: it only moves the countdown; see `#emitIfChanged`.
	 */
	#structuralKey(byDevice: Record<string, IdleSimulatorDeviceStatus>): string {
		return JSON.stringify({
			settings: this.#settings,
			keepAwake: [...this.#keepAwake],
			events: this.#recentEvents,
			devices: Object.values(byDevice)
				.sort((a, b) => a.udid.localeCompare(b.udid))
				.map((entry) => ({
					udid: entry.udid,
					status: entry.status,
					protectionReason: entry.protectionReason,
					shutdownAt: entry.shutdownAt,
					snoozedUntil: entry.snoozedUntil,
					heldVia: entry.heldVia,
				})),
		});
	}

	/**
	 * Broadcasts only when settings, events, booted device statuses, or an idle
	 * device's activity timestamp shifted meaningfully — avoiding IPC chatter on
	 * high-frequency broker updates.
	 */
	#emitIfChanged(): void {
		const byDevice = this.#projectDevices(this.#now());
		const idleActivityShifted = Object.values(byDevice).some((entry) => {
			if (entry.status !== 'idle') return false;
			const previous = this.#lastBroadcastIdleActivity.get(entry.udid);
			return (
				previous === undefined ||
				Math.abs(entry.lastActivityAt - previous) >= IDLE_ACTIVITY_EMIT_DELTA_MS
			);
		});
		if (
			idleActivityShifted ||
			this.#structuralKey(byDevice) !== this.#lastBroadcastKey
		) {
			this.#touch(byDevice);
		}
	}

	#touch(byDevice?: Record<string, IdleSimulatorDeviceStatus>): void {
		this.#revision += 1;
		this.#updatedAt = this.#now();
		const projected = byDevice ?? this.#projectDevices(this.#updatedAt);
		this.#lastBroadcastKey = this.#structuralKey(projected);
		this.#lastBroadcastIdleActivity = new Map(
			Object.values(projected)
				.filter((entry) => entry.status === 'idle')
				.map((entry) => [entry.udid, entry.lastActivityAt])
		);
		if (this.#stopped) return;
		const state = this.#stateOf(projected);
		for (const listener of this.#listeners) {
			try {
				listener(state);
			} catch {
				// One failing listener must not disrupt idle cleanup monitoring.
			}
		}
	}
}
