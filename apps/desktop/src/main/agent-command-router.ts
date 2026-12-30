import { randomUUID } from 'node:crypto';
import { posix } from 'node:path';
import {
	type AgentCliCommand,
	type AgentCliTarget,
	type AgentReleaseAllResult,
	isSafeAgentConnectedAction,
} from '../shared/agent-cli-protocol';
import type {
	AgentKind,
	AgentOperation,
	AgentState,
} from '../shared/agent-protocol';
import type { AgentSetupReport } from '../shared/agent-setup-protocol';
import {
	type DeviceAccessDecision,
	type DeviceHold,
	isPathInside,
	isSyntheticHolder,
} from '../shared/device-hold';
import {
	type Lane,
	type LaneOperation,
	type LaneOperationReceipt,
	type LaneState,
	laneAppDirectory,
	laneDevClientLaunchUrl,
	laneSchemeSchema,
} from '../shared/lane-protocol';
import type {
	DesktopAction,
	DesktopActionResult,
	DesktopState,
	DeviceSession,
} from '../shared/protocol';
import {
	desktopActionCapability,
	desktopActionSchema,
} from '../shared/protocol';
import {
	type IdleSimulatorShutdownState,
	idleStatusForDevice,
} from '../shared/simulator-idle-shutdown-protocol';
import type {
	SimulatorInput,
	SimulatorInputResult,
} from '../shared/simulator-input-protocol';
import type {
	SimulatorAction,
	SimulatorActionReceipt,
	SimulatorCapture,
	SimulatorJob,
	SimulatorState,
} from '../shared/simulator-protocol';
import { PASSIVE_CAPTURE_ACTION_PREFIX } from '../shared/simulator-work';
import {
	SLIMMING_CONFIRMATIONS,
	type SlimmingAction,
	type SlimmingActionReceipt,
	type SlimmingJob,
	type SlimmingState,
} from '../shared/slimming-protocol';
import {
	isSupabaseJobId,
	SUPABASE_AGENT_ERROR_CODES,
	type SupabaseAgentErrorCode,
	type SupabaseAgentOperation,
	type SupabaseAgentResult,
	type SupabaseDoctorInfo,
	type SupabaseJob,
	type SupabaseLogRecord,
	type SupabaseState,
	supabaseAgentOperationFromCommand,
	supabaseAgentRecovery,
	supabaseAgentResultSchema,
	supabaseBranchLabel,
	supabaseDoctorInfoSchema,
} from '../shared/supabase-protocol';
import { AgentCliError, type AgentCliHandler } from './agent-cli-service';
import type { AndroidService } from './android-service';
import { type JobService, TERMINAL_JOB_STATUSES, waitForJob } from './job-wait';
import {
	type LaneLaunchAsk,
	laneRetryRecovery,
	laneUpCommand,
	laneVerb,
	shellWord,
} from './lane-agent-text';
import { worktreeConfigSchema } from './lane-worktree';
import { NativeHostResponseError } from './native-host-client';
import type { NativePlanResult } from './native-plan';
import { safeErrorText, sanitizeDialogText } from './security';
import type { SimulatorActionContext } from './simulator-service';
import { sanitizeSupabaseText } from './supabase/cli-redact';
import type {
	SupabaseReleaseResult,
	SupabaseServiceApi,
} from './supabase/service-ports';

const CONNECTED_WAIT_SLICE_MS = 5_000;
/**
 * The connected-action contract's shortest wait (a `timeoutMs` of at least
 * 50 ms); a wait with less time left than this is over.
 */
const MIN_CONNECTED_WAIT_SLICE_MS = 50;
/**
 * Connected-app wait attempts start at least this far apart. The broker
 * answers some failures at once (the session is offline while the app
 * reloads, or another action is in flight), and retrying those back to back
 * would run on microtasks alone and starve the main process's event loop,
 * the request's abort included.
 */
const CONNECTED_WAIT_RETRY_MS = 250;
/**
 * How long `release --all` waits for its lane stops and for the Supabase
 * service to drop the session's stack holds. The session-end hook's client
 * gives up after 2 s, so stops still running then continue on their own and
 * are reported as pending.
 */
const RELEASE_STOP_BUDGET_MS = 1_500;
/** The contract's bound on one log line, kept after redacting it again. */
const MAX_SUPABASE_LOG_LINE = 2_000;
/**
 * How much of a failed app listing's message a native plan's one-line
 * recommendation quotes. The simulator service already redacted it.
 */
const MAX_LISTING_FAILURE_LENGTH = 300;
/**
 * How long native plan and install wait for the worktree's lane to turn
 * ready while its Metro is starting, before they hold its build command
 * back. `lane up --launch=false`, the step before a build, returns while a
 * new lane is starting, and the lane service marks it ready on its next 5 s
 * reconcile once the Metro it spawned answers on the lane's port. A Metro it
 * could not prove is the lane's own stays starting however long this waits.
 */
const BUILD_LANE_READY_WAIT_MS = 15_000;
/** How often that wait reads the lane state again. */
const BUILD_LANE_POLL_MS = 500;
/**
 * How long a command waits for the Simulator it wakes: a boot and the
 * launch of the lane's app, inside the 60 s the desktop gives an ordinary
 * command. A wake that takes longer carries on, and the command's retry
 * waits for that same one.
 */
const WAKE_WAIT_MS = 45_000;
/** How texts name the state of a Simulator that is not booted. */
const UNBOOTED_STATE_WORDS: Readonly<
	Record<Exclude<SimulatorState['devices'][number]['state'], 'booted'>, string>
> = {
	shutdown: 'shut down',
	booting: 'still booting',
	shuttingDown: 'shutting down',
	creating: 'still being created',
	unknown: 'in an unknown state',
};
/**
 * How many recordings' starters are remembered. Only recordings still under
 * way are kept, and the simulator service holds at most 200 jobs without
 * ever dropping one under way, so this bound never forgets a live one.
 */
const MAX_RECORDING_STARTERS = 200;
const ALL_DOCTOR_CAPABILITIES = [
	'push-notifications',
	'storekit',
	'universal-links',
	'icloud-sync',
	'healthkit',
	'homekit',
	'photo-library',
	'contacts',
	'calendar',
	'siri',
	'spotlight',
	'app-store',
] as const;

type BrokerPort = {
	getState: () => DesktopState;
	dispatchAction: (action: DesktopAction) => Promise<DesktopActionResult>;
};

type SimulatorPort = {
	getState: () => SimulatorState;
	refresh: () => Promise<SimulatorState>;
	runAction: (
		action: SimulatorAction,
		context?: SimulatorActionContext
	) => SimulatorActionReceipt;
	cancelJob: (jobId: string) => boolean;
	subscribe: (listener: (state: SimulatorState) => void) => () => void;
	/** Absolute path of a completed capture's file, verified against the store. */
	verifiedCapturePath?: (captureId: string) => Promise<string>;
};

/** Delivers native HID input to a Simulator; see `native-host-client.ts`. */
type SimulatorInputPort = (
	input: SimulatorInput,
	signal: AbortSignal,
	assertAccess: () => void
) => Promise<SimulatorInputResult>;

/** Fingerprints a worktree; see `native-plan.ts`. Absent in tests that skip it. */
type NativePlanPort = (
	input: {
		projectRoot: string;
		platform: 'ios' | 'android';
		configuration: string;
	},
	signal?: AbortSignal
) => Promise<NativePlanResult>;

type SlimmingPort = {
	getState: () => SlimmingState;
	refresh: () => Promise<SlimmingState>;
	runAction: (action: SlimmingAction) => SlimmingActionReceipt;
	cancelJob: (jobId: string) => boolean;
	subscribe: (listener: (state: SlimmingState) => void) => () => void;
};

type LanePort = {
	getState: () => LaneState;
	refresh: () => Promise<LaneState>;
	runOperation: (
		operation: LaneOperation,
		signal: AbortSignal
	) => Promise<LaneOperationReceipt>;
};

type AgentPort = {
	getState: () => AgentState;
	refresh: () => Promise<AgentState>;
	runOperation: (operation: AgentOperation) => Promise<AgentState>;
	noteSessionActivity?: (agent: SessionIdentity) => void;
	/** Keeps a resumable session's holds; resolves to when they end. */
	parkSession?: (agent: SessionIdentity, cwd?: string) => Promise<number>;
	touch: (
		agent: { kind: AgentKind; sessionId: string },
		simulatorUdid: string
	) => void;
	/**
	 * Whether `requester` may claim the device, start, launch or stop a lane on
	 * it, send it input, install on it, slim it (apply, undo or restore), run a
	 * recipe on it, cancel its jobs, or stop its recordings. A device is free
	 * or held (by a lane or a claim); on a held one only the holder may, and an
	 * abandoned hold is still enforced until its releaseAt. The router does not
	 * ask when a session stops or cancels a recording it started, which it may
	 * always do, even on a device another session holds. Not gated at all: act,
	 * network set and clear, record start, recipe cancel, and the reads.
	 */
	access?: (
		simulatorUdid: string,
		requester: { kind: AgentKind; sessionId: string } | undefined
	) => DeviceAccessDecision;
};

type AgentRecipePort = {
	list: () => Promise<unknown> | unknown;
	get: (recipeId: string) => Promise<unknown> | unknown;
	run: (recipeId: string, udids: readonly string[]) => Promise<unknown>;
	cancel: (runId: string) => Promise<unknown> | unknown;
	status: (runId?: string) => Promise<unknown> | unknown;
	/** Whether a run cannot start on a Simulator that is off. */
	needsBootedSimulator: (recipeId: string) => boolean;
};

/**
 * What the router asks of the Supabase service: agent operations, the
 * session release, jobs for `wait` and `jobs`, and state for the feature
 * gate, `agents` and `doctor`.
 */
export type AgentSupabasePort = Pick<
	SupabaseServiceApi,
	| 'getState'
	| 'runAgentOperation'
	| 'releaseHolder'
	| 'job'
	| 'waitForJob'
	| 'doctor'
>;

export type AgentCommandRouterDependencies = {
	android?: Pick<AndroidService, 'runAgent' | 'release'>;
	agentSetup?: () => Promise<AgentSetupReport>;
	broker: BrokerPort;
	simulator: SimulatorPort;
	slimming: SlimmingPort;
	recipes?: AgentRecipePort;
	lanes?: LanePort;
	agents?: AgentPort;
	nativePlan?: NativePlanPort;
	simulatorInput?: SimulatorInputPort;
	/** Absent in tests that skip it, and in builds without local Supabase. */
	supabase?: AgentSupabasePort;
	/** Called whenever a device-targeted CLI/MCP command succeeds (excluding shutdown/down). */
	onSimulatorActivity?: (udid: string) => void;
	/** When idle Simulators shut down; absent in tests that skip it. */
	idleShutdown?: () => IdleSimulatorShutdownState | undefined;
};

function unavailable(message: string, recovery?: string): never {
	throw new AgentCliError({
		code: 'unavailable',
		message,
		retryable: false,
		...(recovery ? { recovery } : {}),
	});
}

function required(message: string): never {
	throw new AgentCliError({
		code: 'invalid_command',
		message,
		retryable: false,
	});
}

function connectedDeviceForTarget(
	state: DesktopState,
	target: AgentCliTarget
): DeviceSession {
	const matches =
		'deviceId' in target
			? state.devices.filter((device) => device.info.id === target.deviceId)
			: state.devices.filter(
					(device) =>
						device.info.simulatorUdid?.toLowerCase() ===
						target.udid.toLowerCase()
				);
	const online = matches.filter((device) => device.status !== 'offline');
	if (online.length === 1) return online[0] as DeviceSession;
	if (online.length > 1) {
		throw new AgentCliError({
			code: 'ambiguous_target',
			message: 'More than one connected app session matches this Simulator.',
			recovery: 'Retry with the exact connected deviceId.',
		});
	}
	if (matches.length > 0) {
		throw new AgentCliError({
			code: 'device_offline',
			message: 'The matching app session is offline.',
			retryable: true,
			recovery: 'Launch the development app in the Simulator and retry.',
		});
	}
	throw new AgentCliError({
		code: 'target_not_found',
		message: 'No connected app session matches the requested target.',
		retryable: true,
		recovery:
			'Run rndevtools doctor and retry with a connectedSessions deviceId or reported Simulator UDID.',
	});
}

function simulatorByUdid(state: SimulatorState, udid: string) {
	const simulator = state.devices.find(
		(device) => device.udid.toLowerCase() === udid.toLowerCase()
	);
	if (!simulator) {
		throw new AgentCliError({
			code: 'target_not_found',
			message:
				'The requested Simulator is not present in the fresh local inventory.',
			retryable: true,
		});
	}
	return simulator;
}

function actionId(requestId: string): string {
	return `agent-${requestId}-${randomUUID()}`.slice(0, 256);
}

async function dispatchConnectedAction(
	broker: BrokerPort,
	device: DeviceSession,
	requestId: string,
	action: { tool: string; command: string; payload: Record<string, unknown> }
): Promise<DesktopActionResult> {
	if (!isSafeAgentConnectedAction(action.tool, action.command)) {
		throw new AgentCliError({
			code: 'approval_required',
			message:
				'This connected-app action is not permitted through the unattended CLI.',
			recovery:
				'Run the action from the desktop app so its confirmation can be shown.',
		});
	}
	const parsed = desktopActionSchema.parse({
		actionId: actionId(requestId),
		deviceId: device.info.id,
		...action,
	});
	const result = await broker.dispatchAction(parsed);
	if (!result.ok) {
		throw new AgentCliError({
			code: 'action_failed',
			message: result.error ?? 'The connected-app action failed.',
			retryable: true,
		});
	}
	return result;
}

type ConnectedWaitAction = {
	tool: 'components';
	command: 'waitForElement' | 'waitForScreenChange';
	payload: Record<string, unknown>;
};

/**
 * Ends a connected wait that retrying cannot help: the app session is gone
 * from the broker, or it does not advertise the wait. An offline session is
 * waited out instead, since an app that reloads comes back as the same one.
 */
function assertWaitable(
	broker: BrokerPort,
	deviceId: string,
	action: ConnectedWaitAction
): void {
	const session = broker
		.getState()
		.devices.find((candidate) => candidate.info.id === deviceId);
	if (!session) {
		throw new AgentCliError({
			code: 'target_not_found',
			message: 'The app session ended while waiting.',
			retryable: true,
			recovery:
				'Run rndevtools doctor and retry with a connectedSessions deviceId or reported Simulator UDID.',
		});
	}
	const capability = desktopActionCapability(action.tool, action.command);
	if (capability && session.info.capabilities.includes(capability)) return;
	const name = capability ?? `${action.tool}.${action.command}`;
	throw new AgentCliError({
		code: 'capability_missing',
		message: `The connected app does not advertise ${name}, so it cannot wait for this condition.`,
		retryable: false,
		recovery: `Poll elements or screen until the condition holds, or have the app's desktop client advertise ${name}.`,
	});
}

async function dispatchConnectedWait(
	broker: BrokerPort,
	device: DeviceSession,
	requestId: string,
	action: ConnectedWaitAction,
	timeoutMs: number,
	signal: AbortSignal
): Promise<DesktopActionResult> {
	const deadline = Date.now() + timeoutMs;
	let lastError: unknown;
	for (;;) {
		if (signal.aborted) throw abortError();
		assertWaitable(broker, device.info.id, action);
		const startedAt = Date.now();
		const remainingMs = deadline - startedAt;
		if (remainingMs < MIN_CONNECTED_WAIT_SLICE_MS) break;
		try {
			return await dispatchConnectedAction(broker, device, requestId, {
				...action,
				payload: {
					...action.payload,
					timeoutMs: Math.min(CONNECTED_WAIT_SLICE_MS, remainingMs),
				},
			});
		} catch (error) {
			if (!(error instanceof AgentCliError) || error.code !== 'action_failed') {
				throw error;
			}
			lastError = error;
		}
		const pauseMs =
			Math.min(startedAt + CONNECTED_WAIT_RETRY_MS, deadline) - Date.now();
		if (pauseMs > 0) await delay(pauseMs, signal);
	}
	throw (
		lastError ??
		new AgentCliError({
			code: 'action_failed',
			message: 'The connected-app wait timed out.',
			retryable: true,
		})
	);
}

function abortError(): AgentCliError {
	return new AgentCliError({
		code: 'cancelled',
		message: 'The agent request was cancelled.',
		retryable: true,
	});
}

/**
 * Resolves after `ms`, or rejects with {@link abortError} once `signal` aborts.
 * It sleeps on the global timer, as this router's other deadlines do, so fake
 * timers in tests drive its waits and pin how long each one lasts.
 */
function delay(ms: number, signal: AbortSignal): Promise<void> {
	if (signal.aborted) return Promise.reject(abortError());
	return new Promise((resolve, reject) => {
		const onAbort = () => {
			clearTimeout(timer);
			reject(abortError());
		};
		const timer = setTimeout(() => {
			signal.removeEventListener('abort', onAbort);
			resolve();
		}, ms);
		signal.addEventListener('abort', onAbort, { once: true });
	});
}

/**
 * The worktree's lane a native build is for (on `udid`, when the command
 * names one) as it is once its Metro is ready or, while that Metro is
 * starting, as it is when BUILD_LANE_READY_WAIT_MS runs out. Undefined when
 * there is no such lane or its Metro stopped. Only a ready lane gets the
 * build command, since the launch that follows the build opens the app with
 * the lane's Metro: the lane service marks a lane ready only once the Metro
 * answering on its port is proven to be the lane's own, and a starting lane
 * may hold one it could not prove (an adoption that failed, a stop it must
 * retry) while another worktree's packager answers there. A lane whose Metro
 * exited reads stopped, and stays stopped when some other process gets its
 * PID later; one whose recorded PID turns out to name another process when
 * its ownership is checked forgets that PID and reads stopped too.
 */
async function awaitBuildLane(
	lanes: LanePort | undefined,
	projectRoot: string,
	udid: string | undefined,
	signal: AbortSignal
): Promise<LaneState['lanes'][number] | undefined> {
	if (!lanes) return undefined;
	const find = () =>
		lanes
			.getState()
			.lanes.find(
				(lane) =>
					laneAppDirectory(lane) === projectRoot &&
					(udid === undefined || lane.simulatorUdid === udid) &&
					lane.metro !== 'stopped'
			);
	const deadline = Date.now() + BUILD_LANE_READY_WAIT_MS;
	let lane = find();
	while (lane?.metro === 'starting' && Date.now() < deadline) {
		await delay(Math.min(BUILD_LANE_POLL_MS, deadline - Date.now()), signal);
		lane = find();
	}
	return lane;
}

/**
 * What follows the native build for `lane`, which opens the app it installs
 * against port 8081: Expo CLI refuses --port with --no-bundler. A lane
 * launch with restart then reopens the app with the lane's own Metro. A
 * restart terminates the app by the bundle identifier the worktree's
 * .rndevtools.json lane.ios or app.json declared when the lane started, and
 * the lane service refuses one for a lane without it, so such a lane gets
 * the launch alone, once the app is quit: a shutdown and boot of the lane's
 * Simulator, which its session may run and which keeps the lane, its Metro
 * and the Simulator's data, or the user. A lane reads its scheme from the
 * same files only when it starts too, and one with none opens its dev
 * client only through a launch with a full
 * URL, built from `planScheme` (the scheme the plan read from the
 * worktree's evaluated Expo config) when that is a URL scheme.
 */
function afterNativeBuild(
	lane: LaneState['lanes'][number],
	planScheme: string | undefined
): string {
	const known = laneSchemeSchema.safeParse(planScheme);
	const url = lane.scheme
		? ''
		: ` --url ${shellWord(laneDevClientLaunchUrl(known.success ? known.data : '<scheme>', lane.port))}`;
	const launch = `rndevtools lane --operation launch --lane-id ${lane.id}${url}`;
	const opened =
		'the build opens the app against port 8081, since Expo refuses --port with --no-bundler';
	const environment =
		lane.environment === 'development'
			? ''
			: ` --environment ${lane.environment}`;
	const step = lane.bundleIdentifier
		? `then \`${launch} --restart\`: ${opened}, and the restart reopens it with lane ${lane.id}'s Metro on port ${lane.port}`
		: `then \`${launch}\`: ${opened}. Lane ${lane.id} cannot restart the app, as neither the worktree's .rndevtools.json lane.ios nor its app.json named a bundle identifier when the lane started, so quit the app before that launch with \`rndevtools simulator --operation shutdown --udid ${lane.simulatorUdid}\`, then \`rndevtools simulator --operation boot --udid ${lane.simulatorUdid}\`, which keep the lane, its Metro and the Simulator's data; the launch then opens it with lane ${lane.id}'s Metro on port ${lane.port}. Or set lane.ios in .rndevtools.json, or ios.bundleIdentifier in app.json, and replace the lane with \`rndevtools lane --operation down --lane-id ${lane.id}\` and \`rndevtools lane --operation up --worktree ${shellWord(laneAppDirectory(lane))}${environment}\`, whose first launch restarts the app, or ask the user to quit the app before that launch`;
	return lane.scheme
		? step
		: `${step}. Lane ${lane.id} has no URL scheme, as neither the worktree's .rndevtools.json lane.ios nor its app.json gave one when the lane started, so that launch names its dev client's full URL${known.success ? '' : ', with <scheme> the URL scheme the app registers'}`;
}

async function runSimulatorAction(
	service: SimulatorPort,
	action: SimulatorAction,
	signal: AbortSignal,
	wait = true,
	actionContext?: SimulatorActionContext
): Promise<SimulatorActionReceipt | SimulatorJob> {
	const receipt = service.runAction(action, actionContext);
	if (!receipt.accepted || !receipt.jobId) {
		throw new AgentCliError({
			code: 'action_rejected',
			message: receipt.error ?? 'The Simulator action was rejected.',
			retryable: true,
		});
	}
	return wait
		? await waitForJob(service, receipt.jobId, signal, { abortError })
		: receipt;
}

async function runSlimmingAction(
	service: SlimmingPort,
	action: SlimmingAction,
	signal: AbortSignal
): Promise<SlimmingJob> {
	const receipt = service.runAction(action);
	if (!receipt.accepted || !receipt.jobId) {
		throw new AgentCliError({
			code: 'action_rejected',
			message:
				receipt.error ??
				'The read-only Simulator Slimming action was rejected.',
			retryable: true,
		});
	}
	// A mutation may reboot several devices and outlive the socket deadline.
	// Return its durable job instead of losing the handle while it runs on.
	return await waitForAgentJob(service, receipt.jobId, signal, 20_000);
}

/** A wait timeout ends observation, not the background operation. */
async function waitForAgentJob<T extends SimulatorJob | SlimmingJob>(
	service: JobService<T>,
	jobId: string,
	signal: AbortSignal,
	timeoutMs: number,
	{ cancelOnAbort = false }: { cancelOnAbort?: boolean } = {}
): Promise<T> {
	const observer = new AbortController();
	const cancel = () => service.cancelJob(jobId);
	if (cancelOnAbort) signal.addEventListener('abort', cancel, { once: true });
	try {
		if (signal.aborted) {
			if (cancelOnAbort) cancel();
			throw abortError();
		}
		const settled = await settleBy(
			waitForJob(service, jobId, AbortSignal.any([signal, observer.signal]), {
				abortError,
			}),
			Date.now() + timeoutMs
		);
		if (signal.aborted) throw abortError();
		if (settled && 'error' in settled) throw settled.error;
		if (settled && 'value' in settled) return settled.value;
		const job = service
			.getState()
			.jobs.find((candidate) => candidate.id === jobId);
		if (job) return job;
		throw new AgentCliError({
			code: 'job_lost',
			message: 'The requested job is no longer available.',
			retryable: true,
		});
	} finally {
		if (cancelOnAbort) signal.removeEventListener('abort', cancel);
		observer.abort();
	}
}

function ensureComplete<T extends { status: string; message: string }>(
	job: T,
	recovery?: string
): T {
	if (job.status === 'complete') return job;
	throw new AgentCliError({
		code: job.status === 'cancelled' ? 'cancelled' : 'action_failed',
		message: job.message,
		retryable: job.status !== 'needs-attention',
		...(recovery ? { recovery } : {}),
	});
}

function errorText(error: unknown): string {
	return error instanceof Error ? error.message : String(error);
}

type SessionIdentity = { kind: AgentKind; sessionId: string };

/**
 * Which holds `release --all` may drop for `agent`. A session's own holds
 * match by id. A shared MCP identity (`mcp-*`) says nothing about which of
 * its sessions is asking, so its holds match only through a lane, when
 * `sessionCwd`, where the ending session worked, lies inside the lane's
 * checkout and in the lane's app or above it. A session at a monorepo
 * checkout's root so releases every app lane in it, and one inside an app
 * only that app's, never a sibling app's that another session may be using.
 * That holds whether the caller is the shared id itself or, from the
 * session-end hook, the session's own id.
 */
function releaseMatcher(agent: SessionIdentity, sessionCwd?: string) {
	const cwd = sessionCwd === undefined ? undefined : posix.resolve(sessionCwd);
	return (
		holder: SessionIdentity | undefined,
		lane: Pick<Lane, 'worktreePath' | 'appPath'> | undefined
	): boolean => {
		if (!holder) return false;
		if (!isSyntheticHolder(holder)) {
			return holder.kind === agent.kind && holder.sessionId === agent.sessionId;
		}
		if (holder.kind !== agent.kind || cwd === undefined || !lane) return false;
		if (isSyntheticHolder(agent) && agent.sessionId !== holder.sessionId)
			return false;
		const app = laneAppDirectory(lane);
		return (
			isPathInside(cwd, lane.worktreePath) &&
			(isPathInside(cwd, app) || isPathInside(app, cwd))
		);
	};
}

/**
 * Stops lanes together, detached from the request: the session-end client
 * hangs up after 2 s, and a stop it abandons must still finish. Stops not
 * settled by `deadline` are reported as pending and keep running.
 */
async function stopLanesWithin(
	lanes: LanePort,
	laneIds: readonly string[],
	requestId: string,
	deadline: number
): Promise<{ stopped: string[]; pending: string[]; errors: string[] }> {
	const detached = new AbortController().signal;
	const failures = new Map<string, string | undefined>();
	const stops = laneIds.map(async (laneId) => {
		try {
			const receipt = await lanes.runOperation(
				{ actionId: actionId(requestId), kind: 'lane.stop', laneId },
				detached
			);
			failures.set(
				laneId,
				receipt.completed
					? undefined
					: (receipt.error ??
							(receipt.cancelled
								? 'The lane stop was cancelled.'
								: 'The lane stop did not complete.'))
			);
		} catch (error) {
			failures.set(laneId, errorText(error));
		}
	});
	let timer: NodeJS.Timeout | undefined;
	try {
		await Promise.race([
			Promise.all(stops),
			new Promise<void>((resolve) => {
				timer = setTimeout(resolve, Math.max(0, deadline - Date.now()));
			}),
		]);
	} finally {
		clearTimeout(timer);
	}
	const result = {
		stopped: [] as string[],
		pending: [] as string[],
		errors: [] as string[],
	};
	for (const laneId of laneIds) {
		if (!failures.has(laneId)) result.pending.push(laneId);
		else {
			const failure = failures.get(laneId);
			if (failure === undefined) result.stopped.push(laneId);
			else result.errors.push(`lane ${laneId}: ${failure}`);
		}
	}
	return result;
}

/** How a piece of work ended by a deadline; undefined while it still runs. */
type Settled<T> = { value: T } | { error: unknown } | undefined;

/** Waits for `work` until `deadline`, never rejecting. */
async function settleBy<T>(
	work: Promise<T>,
	deadline: number
): Promise<Settled<T>> {
	let timer: NodeJS.Timeout | undefined;
	try {
		return await Promise.race([
			work.then(
				(value) => ({ value }),
				(error: unknown) => ({ error })
			),
			new Promise<undefined>((resolve) => {
				timer = setTimeout(
					() => resolve(undefined),
					Math.max(0, deadline - Date.now())
				);
			}),
		]);
	} finally {
		clearTimeout(timer);
	}
}

/**
 * Drops the caller's holds on local Supabase stacks. The service releases
 * them in memory and only queues the stops of stacks nobody holds any more,
 * so the call is quick; it starts before the claims and lanes and is waited
 * for only up to the release deadline.
 */
async function releaseStacks(
	supabase: AgentSupabasePort,
	holder: SessionIdentity,
	sessionCwd: string | undefined
): Promise<SupabaseReleaseResult> {
	return await supabase.releaseHolder({
		holder,
		...(sessionCwd === undefined ? {} : { sessionCwd }),
	});
}

function stackReleaseOutcome(settled: Settled<SupabaseReleaseResult>): {
	releasedStacks: string[];
	pendingStops: string[];
	errors: string[];
} {
	if (settled === undefined) {
		return {
			releasedStacks: [],
			pendingStops: [],
			errors: [
				'supabase: dropping the stack holds took longer than 1.5 s and continues in the background.',
			],
		};
	}
	if ('error' in settled) {
		return {
			releasedStacks: [],
			pendingStops: [],
			errors: [
				`supabase: ${sanitizeSupabaseText(errorText(settled.error), { maxChars: 512 })}`,
			],
		};
	}
	return {
		releasedStacks: [...settled.value.releasedStackIds],
		pendingStops: [...settled.value.pendingStops],
		errors: [],
	};
}

/**
 * Drops every claim, stops every lane and drops every Supabase stack hold
 * the calling session has, within the session-end hook's 2 s. The stack
 * release starts first and claims go next: both are quick, and claims return
 * devices to the pool at once. Each failure is reported rather than aborting
 * the rest, because a session-end hook has one shot and a half-released pool
 * is better than none.
 */
async function releaseEverything(
	agents: AgentPort,
	lanes: LanePort | undefined,
	supabase: AgentSupabasePort | undefined,
	context: Parameters<AgentCliHandler>[1],
	sessionCwd: string | undefined,
	android: AgentCommandRouterDependencies['android']
): Promise<AgentReleaseAllResult> {
	const agent = context.agent;
	if (!agent) {
		throw new AgentCliError({
			code: 'no_agent_session',
			message: 'release --all needs an agent session to release on behalf of.',
			retryable: false,
			recovery:
				'Run from Claude Code or Codex, or export RNDEVTOOLS_AGENT_SESSION_ID.',
		});
	}
	const deadline = Date.now() + RELEASE_STOP_BUDGET_MS;
	// A shared MCP identity names no one session, so without the directory it
	// worked in nothing of it is released, stack holds included.
	const unscoped = isSyntheticHolder(agent) && sessionCwd === undefined;
	const androidStops =
		android && !isSyntheticHolder(agent)
			? settleBy(android.release(agent), deadline)
			: undefined;
	const stacks =
		supabase && !unscoped
			? settleBy(
					releaseStacks(
						supabase,
						agent,
						sessionCwd === undefined ? undefined : posix.resolve(sessionCwd)
					),
					deadline
				)
			: undefined;
	const callerHolds = releaseMatcher(agent, sessionCwd);
	const laneList = lanes?.getState().lanes ?? [];
	const released: string[] = [];
	const errors: string[] = [];

	for (const claim of agents.getState().claims) {
		const holder = { kind: claim.kind, sessionId: claim.sessionId };
		// A claim has no directory of its own; a shared identity's claim goes
		// with its lane on the same device, when it runs one.
		const lane = laneList.find(
			(candidate) =>
				candidate.simulatorUdid.toUpperCase() ===
					claim.simulatorUdid.toUpperCase() &&
				candidate.agent?.kind === claim.kind &&
				candidate.agent.sessionId === claim.sessionId
		);
		if (!callerHolds(holder, lane)) continue;
		try {
			await agents.runOperation({
				kind: 'agent.release',
				simulatorUdid: claim.simulatorUdid,
				agent: holder,
			});
			released.push(claim.simulatorUdid);
		} catch (error) {
			errors.push(`claim ${claim.simulatorUdid}: ${errorText(error)}`);
		}
	}

	const laneIds = laneList
		.filter((lane) => callerHolds(lane.agent, lane))
		.map((lane) => lane.id);
	const outcome =
		lanes && laneIds.length > 0
			? await stopLanesWithin(lanes, laneIds, context.requestId, deadline)
			: { stopped: [], pending: [], errors: [] };
	const stackOutcome = stacks
		? stackReleaseOutcome(await stacks)
		: { releasedStacks: [], pendingStops: [], errors: [] };
	const androidOutcome = await androidStops;
	if (androidStops && !androidOutcome)
		errors.push(
			'Android lane cleanup is still pending. Check android --operation ls.'
		);
	if (androidOutcome && 'error' in androidOutcome)
		errors.push(safeErrorText(androidOutcome.error));
	if (androidOutcome && 'value' in androidOutcome) {
		errors.push(...androidOutcome.value.errors);
		outcome.stopped.push(
			...androidOutcome.value.stopped.map((serial) => `android:${serial}`)
		);
	}
	return {
		you: agent,
		stoppedLanes: outcome.stopped,
		pendingLanes: outcome.pending,
		releasedClaims: released,
		...(supabase
			? {
					releasedStacks: stackOutcome.releasedStacks,
					pendingStops: stackOutcome.pendingStops,
				}
			: {}),
		errors: [...errors, ...outcome.errors, ...stackOutcome.errors],
		...(unscoped
			? {
					next: supabase
						? `${agent.kind}:${agent.sessionId} is shared by every ${agent.kind} session connected over MCP, so release --all drops its lanes, claims, and Supabase stack holds only with sessionCwd, the directory you work in. Pass sessionCwd with all, or stop each of your lanes with lane --operation down, release each claim with release --udid, and drop each stack with supabase --operation down.`
						: `${agent.kind}:${agent.sessionId} is shared by every ${agent.kind} session connected over MCP, so release --all drops its lanes and claims only with sessionCwd, the directory you work in. Pass sessionCwd with all, or stop each of your lanes with lane --operation down and release each claim with release --udid.`,
				}
			: {}),
	};
}

const MUTATING_SLIMMING_OPERATIONS = new Set(['apply', 'undo', 'restore']);

/**
 * Builds the slimming action for a CLI command. Mutations carry the exact
 * confirmation literal the schema demands (the CLI is a trusted local peer
 * acting for a named session; the confirmation protects against stray payloads,
 * not against the agent) and the requesting session, so the service can check
 * who holds each device.
 */
function slimmingActionFor(
	command: Extract<AgentCliCommand, { kind: 'slimming' }>,
	canonicalUdids: string[],
	id: string,
	agent: { kind: AgentKind; sessionId: string } | undefined
): SlimmingAction {
	const requester = agent ? { requester: agent } : {};
	switch (command.operation) {
		case 'doctor':
			return {
				actionId: id,
				kind: 'doctor.run',
				simulatorUdids: canonicalUdids,
				requiredCapabilities: [...ALL_DOCTOR_CAPABILITIES],
			};
		case 'preview':
		case 'verify':
			return {
				actionId: id,
				kind:
					command.operation === 'preview'
						? 'profile.preview'
						: 'profile.verify',
				simulatorUdids: canonicalUdids,
				profileId:
					command.profileId ??
					required('Slimming preview and verify require profileId.'),
			};
		case 'apply':
			return {
				actionId: id,
				kind: 'profile.apply',
				simulatorUdids: canonicalUdids,
				profileId:
					command.profileId ?? required('Slimming apply requires profileId.'),
				confirmation: SLIMMING_CONFIRMATIONS.apply,
				...requester,
			};
		case 'undo':
			return {
				actionId: id,
				kind: 'profile.undo',
				simulatorUdids: canonicalUdids,
				confirmation: SLIMMING_CONFIRMATIONS.undo,
				...requester,
			};
		case 'restore':
			return {
				actionId: id,
				kind: 'profile.restore',
				simulatorUdids: canonicalUdids,
				confirmation: SLIMMING_CONFIRMATIONS.restore,
				...requester,
			};
		default:
			return required(`Unsupported slimming operation ${command.operation}.`);
	}
}

/**
 * Refuses an agent's request to touch a Simulator another holder has. The
 * operator (no agent on the request) is never refused here; the lane and
 * slimming services keep their own structural rules.
 */
function assertDeviceAccess(
	agents: AgentPort | undefined,
	simulatorUdid: string,
	requester: { kind: AgentKind; sessionId: string } | undefined,
	/** What the request needs of the device, when it is not plain to see. */
	need = ''
): void {
	if (!agents?.access || !requester) return;
	const decision = agents.access(simulatorUdid, requester);
	if (decision.allowed) return;
	throw new AgentCliError({
		code: 'device_held',
		message: `${need}${decision.reason}`,
		retryable: true,
		recovery:
			'Run simulators and agents to find a free device, or ask the user to release this one in RN Devtools.',
	});
}

/** Lifecycle changes require an existing hold with an exact session owner. */
function assertSimulatorLifecycleOwnership(
	agents: AgentPort | undefined,
	udid: string,
	actor: SessionIdentity | undefined
): string {
	if (!actor || isSyntheticHolder(actor)) {
		throw new AgentCliError({
			code: 'agent_required',
			message:
				'Simulator boot and shutdown require the identity of the session that owns the device.',
			retryable: false,
			recovery:
				'Run rndevtools from the native agent session that owns the claim or lane, or use RN Devtools desktop controls.',
		});
	}
	const key = udid.toUpperCase();
	const hold = agents?.getState().holds[key];
	if (!hold || hold.simulatorUdid.toUpperCase() !== key) {
		throw new AgentCliError({
			code: 'device_claim_required',
			message:
				'Claim this Simulator or start its lane before booting or shutting it down.',
			retryable: true,
			recovery: `Run rndevtools claim --udid ${udid} from this session, then retry.`,
		});
	}
	if (
		hold.holder?.kind !== actor.kind ||
		hold.holder.sessionId !== actor.sessionId
	) {
		throw new AgentCliError({
			code: 'device_held',
			message:
				'This Simulator is held by another session or the desktop operator.',
			retryable: true,
			recovery:
				'Run rndevtools agents to see the owner. Use a Simulator this session already owns, or ask its owner to release it.',
		});
	}
	return hold.simulatorUdid;
}

/**
 * Which agent session started each recording, so that session can always
 * stop it. Starting one needs no hold, since it only watches the screen, and
 * the device can be claimed or get another session's lane before the
 * recording ends, up to an hour later; the hold check that guards stopping
 * anyone else's recording would then strand it. A recording a shared MCP
 * identity started is any of its sessions' to stop: the identity cannot tell
 * them apart.
 */
function recordingStarters(simulator: SimulatorPort) {
	const starters = new Map<string, SessionIdentity>();
	return {
		add(jobId: string, agent: SessionIdentity): void {
			const underWay = new Set(
				simulator
					.getState()
					.jobs.filter((job) => !TERMINAL_JOB_STATUSES.has(job.status))
					.map((job) => job.id)
			);
			for (const id of starters.keys()) {
				if (!underWay.has(id)) starters.delete(id);
			}
			starters.set(jobId, { kind: agent.kind, sessionId: agent.sessionId });
			for (const id of starters.keys()) {
				if (starters.size <= MAX_RECORDING_STARTERS) break;
				starters.delete(id);
			}
		},
		/** Whether `agent` started recording `jobId`; never the operator. */
		startedBy(jobId: string, agent: SessionIdentity | undefined): boolean {
			const starter = starters.get(jobId);
			return (
				starter !== undefined &&
				agent !== undefined &&
				starter.kind === agent.kind &&
				starter.sessionId === agent.sessionId
			);
		},
	};
}

/** The Simulators a simulator or slimming job works on. */
function jobSimulators(
	simulatorState: SimulatorState,
	slimmingState: SlimmingState,
	jobId: string
): string[] {
	const simulatorJob = simulatorState.jobs.find((job) => job.id === jobId);
	if (simulatorJob) {
		return simulatorJob.deviceUdid ? [simulatorJob.deviceUdid] : [];
	}
	return (
		slimmingState.jobs
			.find((job) => job.id === jobId)
			?.targets.map((target) => target.simulatorUdid) ?? []
	);
}

function captureForJob(
	state: SimulatorState,
	job: SimulatorJob
): SimulatorCapture {
	const capture = state.captures.find(
		(candidate) => candidate.id === job.captureId
	);
	if (!capture) {
		throw new AgentCliError({
			code: 'capture_missing',
			message: 'The capture job completed without published capture metadata.',
			retryable: true,
		});
	}
	return capture;
}

function compactSimulatorState(
	state: SimulatorState,
	includeUnavailable: boolean,
	idle: IdleSimulatorShutdownState | undefined
) {
	return {
		capability: state.capability,
		updatedAt: state.updatedAt,
		// How long an unused Simulator stays booted before it is warned about.
		...(idle ? { idleShutdown: idle.settings } : {}),
		devices: state.devices
			.filter((device) => includeUnavailable || device.isAvailable)
			.map((device) => {
				const { shutdownAt, snoozedUntil } =
					(idle && idleStatusForDevice(idle, device.udid)) ?? {};
				return {
					...device,
					metrics: state.metrics.byDevice[device.udid],
					apps: state.appsByDevice[device.udid]?.length ?? 0,
					...(idle?.keepAwake.includes(device.udid.toUpperCase())
						? { keepAwake: true }
						: {}),
					...(snoozedUntil === undefined ? {} : { snoozedUntil }),
					...(shutdownAt === undefined ? {} : { shutdownAt }),
				};
			}),
	};
}

function compactScreen(device: DeviceSession) {
	return {
		device: device.info,
		status: device.status,
		lastSeenAt: device.lastSeenAt,
		screenHash: device.tools.componentSummary.screenHash,
		componentSummary: device.tools.componentSummary,
		activeRoute: device.tools.routes.find((route) => route.isCurrent),
		viewport: device.info.viewport,
	};
}

function compactConnectedSession(device: DeviceSession) {
	return {
		deviceId: device.info.id,
		name: device.info.name,
		platform: device.info.platform,
		status: device.status,
		lastSeenAt: device.lastSeenAt,
		...(device.info.appVersion ? { appVersion: device.info.appVersion } : {}),
		...(device.info.variant ? { variant: device.info.variant } : {}),
		...(device.info.simulatorUdid
			? { simulatorUdid: device.info.simulatorUdid }
			: {}),
		...(device.info.bundleIdentifier
			? { bundleIdentifier: device.info.bundleIdentifier }
			: {}),
		capabilities: device.info.capabilities,
	};
}

async function waitForNetworkIdle(
	broker: BrokerPort,
	device: DeviceSession,
	quietMs: number,
	signal: AbortSignal
): Promise<{ idleAt: number }> {
	let quietSince = Date.now();
	while (!signal.aborted) {
		const current = broker
			.getState()
			.devices.find((candidate) => candidate.info.id === device.info.id);
		if (!current || current.status === 'offline') {
			throw new AgentCliError({
				code: 'device_offline',
				message: 'The app session disconnected while waiting for network idle.',
				retryable: true,
			});
		}
		if (current.tools.network.some((entry) => entry.state === 'pending')) {
			quietSince = Date.now();
		} else if (Date.now() - quietSince >= quietMs) {
			return { idleAt: Date.now() };
		}
		await delay(Math.min(quietMs, 250), signal);
	}
	throw abortError();
}

function laneForTarget(
	state: LaneState,
	target: { laneId?: string | undefined; worktreePath?: string | undefined }
) {
	const directory = target.worktreePath && posix.resolve(target.worktreePath);
	const matches = state.lanes.filter((candidate) =>
		target.laneId
			? candidate.id === target.laneId
			: laneAppDirectory(candidate) === directory ||
				candidate.worktreePath === directory
	);
	if (matches.length > 1) {
		throw new AgentCliError({
			code: 'ambiguous_target',
			message: 'This checkout has multiple app lanes.',
			recovery:
				'Run `rndevtools lane --operation ls` and retry with the exact --lane-id.',
		});
	}
	const lane = matches[0];
	if (!lane) {
		throw new AgentCliError({
			code: 'lane_not_found',
			message: target.laneId
				? `No lane ${target.laneId} exists.`
				: `No lane is running for worktree ${target.worktreePath}.`,
			retryable: false,
			recovery: `Run \`rndevtools lane --operation ls\` to see live lanes, or \`rndevtools lane --operation up --worktree ${!target.laneId && target.worktreePath ? shellWord(target.worktreePath) : '<app directory>'}\` to start one.`,
		});
	}
	return lane;
}

/** A viewer needs the actual device, not a second launch or a new lease. */
function laneStatus(
	lane: Lane,
	inventory: SimulatorState,
	desktop: DesktopState
) {
	const udid = lane.simulatorUdid.toUpperCase();
	const device = inventory.devices.find(
		(item) => item.udid.toUpperCase() === udid
	);
	// An accepted URL and a healthy packager say nothing about the app's
	// connection. Never infer it from a device name, a simulated session,
	// another app on this phone, or just the last session to connect.
	const matches = desktop.devices.filter(
		(session) =>
			device?.state === 'booted' &&
			session.status === 'online' &&
			session.info.simulatorUdid?.toUpperCase() === udid &&
			lane.bundleIdentifier !== undefined &&
			session.info.bundleIdentifier === lane.bundleIdentifier
	);
	const [match] = matches;
	return {
		laneId: lane.id,
		appDirectory: laneAppDirectory(lane),
		simulatorUdid: udid,
		simulatorState: device?.state ?? 'unknown',
		metro: lane.metro,
		port: lane.port,
		...(lane.bundleIdentifier
			? { bundleIdentifier: lane.bundleIdentifier }
			: {}),
		...(lane.lastLaunchedAt ? { lastLaunchedAt: lane.lastLaunchedAt } : {}),
		...(match && matches.length === 1
			? { appConnection: 'connected', deviceId: match.info.id }
			: { appConnection: matches.length > 1 ? 'ambiguous' : 'unconfirmed' }),
		next:
			device?.state === 'booted'
				? 'Select this exact simulatorUdid in the embedded viewer. Keep Metro and lifecycle in RN Devtools. Use doctor to inspect app sessions or capture to verify the screen.'
				: device?.state === 'shutdown'
					? `The lane keeps this Simulator and its Metro port while the Simulator is shut down. Its holder starts it again with \`${laneUpCommand(lane)}${lane.scheme ? '' : ' --launch=false'}\`.`
					: 'Check the device in RN Devtools. Only its owner should boot it.',
	};
}

/**
 * A lane receipt as the CLI result, or the typed error of one that failed.
 * `asked` is how a lane up or launch asked for its launch. When that launch
 * failed on a stored lane (Metro exited or never answered, no dev client, a
 * terminate that failed, a cancel), the error names the lane and the
 * recovery the command that opens it again: a lane up gives its caller no
 * lane id otherwise.
 */
function laneReceiptResult(
	receipt: LaneOperationReceipt,
	asked?: LaneLaunchAsk
) {
	if (!receipt.completed) {
		// A launch the desktop stopped at its own deadline did not fail by itself
		// and was not cancelled by anyone.
		const code = receipt.cancelled
			? 'cancelled'
			: receipt.timedOut
				? 'timed_out'
				: 'lane_failed';
		const error = [
			receipt.error ?? 'The lane operation did not complete.',
			...(receipt.warnings ?? []),
		].join(' ');
		const lane = receipt.lane;
		if (!asked || !lane) {
			throw new AgentCliError({ code, message: error, retryable: true });
		}
		throw new AgentCliError({
			code,
			message: `Lane ${lane.id} did not ${laneVerb(asked)}: ${error}`,
			retryable: true,
			recovery: laneRetryRecovery(lane, asked, {
				interrupted: receipt.cancelled === true || receipt.timedOut === true,
				backendFailed: receipt.backend?.policy === 'required',
			}),
		});
	}
	const { state: _state, actionId: _actionId, ...rest } = receipt;
	return rest;
}

/**
 * The Simulators a command drove, for agent attribution. Read after the
 * command succeeded so a rejected command never counts as a touch. Connected
 * app targets are resolved to the Simulator the session reported.
 */
function touchedSimulators(
	command: AgentCliCommand,
	broker: BrokerPort,
	result: unknown
): string[] {
	const fromTarget = (target: AgentCliTarget | undefined): string[] => {
		if (!target) return [];
		if ('udid' in target) return [target.udid];
		const device = broker
			.getState()
			.devices.find((candidate) => candidate.info.id === target.deviceId);
		return device?.info.simulatorUdid ? [device.info.simulatorUdid] : [];
	};
	switch (command.kind) {
		case 'simulator':
		case 'apps':
		case 'capture':
		case 'record':
			return [command.udid];
		case 'screen':
		case 'elements':
		case 'act':
		case 'network':
		case 'wait':
			return fromTarget(command.target);
		case 'slimming':
		case 'recipe':
			return command.udids ?? [];
		case 'native':
			return command.udid ? [command.udid] : [];
		case 'input':
			return [command.input.udid];
		case 'lane': {
			const lane = (result as { lane?: { simulatorUdid?: string } } | null)
				?.lane;
			return lane?.simulatorUdid ? [lane.simulatorUdid] : [];
		}
		default:
			return [];
	}
}

function supabaseUnavailable(): never {
	return unavailable(
		'Local Supabase is not available in this desktop session.',
		'Update RN Devtools and retry.'
	);
}

/**
 * What an agent does while local Supabase is off: ask the user, or start its
 * own stack with the repository's CLI, and then only on the native runtime.
 */
function supabaseOffRecovery(runner?: string): string {
	const start =
		runner === undefined
			? "the repository's own Supabase CLI, through its package manager: `supabase start --runtime native`"
			: `\`${runner} start --runtime native\``;
	return `Ask the user to turn on local Supabase in RN Devtools › Supabase, then call supabase again. If you must have a database before then, start it yourself from the worktree with ${start} (never without --runtime native).`;
}

/**
 * Refuses before the service runs anything when RN Devtools cannot manage
 * local Supabase on this Mac, or the user has it off. A settings file the
 * desktop could not read counts as off.
 */
function assertSupabaseManaged(
	state: Pick<SupabaseState, 'availability' | 'feature'>
): void {
	if (!state.availability.platform.supported) {
		throw new AgentCliError({
			code: 'supabase_unsupported',
			message:
				state.availability.platform.reasonText ??
				'RN Devtools cannot run local Supabase on this Mac.',
			retryable: false,
			recovery: supabaseAgentRecovery('supabase_unsupported'),
		});
	}
	if (!state.feature.enabled || state.feature.policyHealth === 'quarantined') {
		throw new AgentCliError({
			code: 'supabase_disabled',
			message:
				state.feature.policyHealth === 'quarantined'
					? 'RN Devtools could not read its local Supabase settings, so local Supabase is off.'
					: 'Local Supabase is off in RN Devtools, so it is not managing this worktree.',
			retryable: false,
			recovery: supabaseOffRecovery(),
		});
	}
}

const SUPABASE_AGENT_CODES: ReadonlySet<string> = new Set(
	SUPABASE_AGENT_ERROR_CODES
);
/** Failures an agent can clear itself: by waiting, releasing, or calling up again. */
const RETRYABLE_SUPABASE_CODES: ReadonlySet<SupabaseAgentErrorCode> = new Set([
	'supabase_capacity',
	'cli_mismatch',
	'job_lost',
	'branch_moved',
	'git_busy',
	'supabase_failed',
]);
/** The renderer-facing codes whose agent meaning is unambiguous. */
const SUPABASE_AGENT_CODE_BY_VIEW_CODE: Readonly<
	Record<string, SupabaseAgentErrorCode>
> = {
	feature_off: 'supabase_disabled',
	platform_unsupported: 'supabase_unsupported',
	unknown_target: 'not_found',
	capacity: 'supabase_capacity',
};
/** A worktree runner such as `pnpm exec supabase`, safe inside backticks. */
const SUPABASE_RUNNER = /^[A-Za-z0-9./][A-Za-z0-9 ._/@:-]{0,63}$/;

function isSupabaseAgentErrorCode(
	code: string
): code is SupabaseAgentErrorCode {
	return SUPABASE_AGENT_CODES.has(code);
}

/** An own string property of a thrown value, read without running getters. */
function ownString(value: unknown, key: string): string | undefined {
	if (value === null || typeof value !== 'object') return undefined;
	try {
		const descriptor = Object.getOwnPropertyDescriptor(value, key);
		return descriptor &&
			'value' in descriptor &&
			typeof descriptor.value === 'string'
			? descriptor.value
			: undefined;
	} catch {
		return undefined;
	}
}

/**
 * Turns a failed agent operation into a typed error whose recovery names the
 * next call. The service throws AgentCliError, or any error whose `code` is
 * one of SUPABASE_AGENT_ERROR_CODES (an own `runner` string names the
 * worktree's CLI). Renderer-shaped failures map onto the agent codes, and
 * their operator-facing recovery copy is replaced. Local Supabase being off
 * always reads the same way.
 */
function supabaseAgentFailure(
	error: unknown,
	signal: AbortSignal
): AgentCliError {
	const reportedRunner = ownString(error, 'runner');
	const runner =
		reportedRunner !== undefined && SUPABASE_RUNNER.test(reportedRunner)
			? reportedRunner
			: undefined;
	if (error instanceof AgentCliError) {
		const code = error.code;
		if (code === 'supabase_disabled') {
			return new AgentCliError({
				code,
				message: error.message,
				retryable: false,
				recovery: supabaseOffRecovery(runner),
			});
		}
		if (error.recovery !== undefined || !isSupabaseAgentErrorCode(code)) {
			return error;
		}
		return new AgentCliError({
			code,
			message: error.message,
			retryable: error.retryable,
			recovery: supabaseAgentRecovery(code, runner),
		});
	}
	if (signal.aborted) return abortError();
	const reportedCode = ownString(error, 'code');
	const agentCode =
		reportedCode !== undefined && isSupabaseAgentErrorCode(reportedCode)
			? reportedCode
			: undefined;
	const code =
		agentCode ??
		(reportedCode === undefined
			? undefined
			: SUPABASE_AGENT_CODE_BY_VIEW_CODE[reportedCode]) ??
		'supabase_failed';
	const message = ownString(error, 'message');
	const recovery =
		agentCode === undefined ? undefined : ownString(error, 'recovery');
	return new AgentCliError({
		code,
		message: message
			? sanitizeSupabaseText(message, { maxChars: 1_024 })
			: 'The local Supabase request failed.',
		retryable: RETRYABLE_SUPABASE_CODES.has(code),
		recovery:
			code === 'supabase_disabled'
				? supabaseOffRecovery(runner)
				: (recovery ?? supabaseAgentRecovery(code, runner)),
	});
}

/**
 * Key material that may cross the socket only as an `env` result's public
 * values: Supabase API keys, JWTs, and passwords in URLs.
 */
const SUPABASE_KEY_MATERIAL =
	/sb_(?:secret|publishable)_|(?<![\w-])eyJ[\w-]{2,}\.[\w-]*|\/\/[^\s:/?#@"]*:(?!\[REDACTED\]@)[^\s/?#"]*@/;

function withheldSupabaseResult(): AgentCliError {
	return new AgentCliError({
		code: 'supabase_failed',
		message:
			'RN Devtools withheld a local Supabase result that did not fit the agent contract.',
		retryable: true,
		recovery: supabaseAgentRecovery('supabase_failed'),
	});
}

function redactedLogRecord(record: SupabaseLogRecord): SupabaseLogRecord {
	return record.type === 'entry'
		? {
				...record,
				line: sanitizeSupabaseText(record.line, {
					maxChars: MAX_SUPABASE_LOG_LINE,
				}),
			}
		: record;
}

/**
 * Checks what the service answered before it crosses the socket: the strict
 * agent result for the operation asked, service log lines redacted once more
 * (they can carry query strings and SQL), and no key material outside `env`.
 */
function checkedSupabaseResult(
	operation: SupabaseAgentOperation,
	result: unknown
): SupabaseAgentResult {
	const parsed = supabaseAgentResultSchema.safeParse(result);
	if (!parsed.success || parsed.data.operation !== operation.operation) {
		throw withheldSupabaseResult();
	}
	const checked: SupabaseAgentResult =
		parsed.data.operation === 'log'
			? {
					...parsed.data,
					records: parsed.data.records.map(redactedLogRecord),
				}
			: parsed.data;
	if (
		checked.operation !== 'env' &&
		SUPABASE_KEY_MATERIAL.test(JSON.stringify(checked))
	) {
		throw withheldSupabaseResult();
	}
	return checked;
}

/**
 * Where the calling session works, when discovery has seen it. A shared MCP
 * identity stands for several sessions, so it has no one directory.
 */
function sessionCwdOf(
	agents: AgentPort | undefined,
	holder: SessionIdentity | undefined
): string | undefined {
	if (!agents || !holder || isSyntheticHolder(holder)) return undefined;
	const session = agents
		.getState()
		.sessions.find(
			(candidate) =>
				candidate.kind === holder.kind &&
				candidate.sessionId === holder.sessionId
		);
	return session?.cwd?.startsWith('/') ? session.cwd : undefined;
}

/** A Supabase job the service still follows; otherwise `job_lost`. */
function followedSupabaseJob(
	job: SupabaseJob | undefined,
	jobId: string
): SupabaseJob {
	if (job && job.status !== 'lost') return job;
	throw new AgentCliError({
		code: 'job_lost',
		message: job
			? `RN Devtools lost track of Supabase job ${jobId}, for example across a restart.`
			: `RN Devtools has no record of Supabase job ${jobId}.`,
		retryable: true,
		recovery: supabaseAgentRecovery('job_lost'),
	});
}

/**
 * Every agent session's hold on a local Supabase stack, shaped like the
 * Simulator holds beside it: through a lane, a session's own `supabase up`,
 * or the worktree a shared MCP identity's sessions work in.
 */
function supabaseHolds(state: Pick<SupabaseState, 'stacks'>) {
	return state.stacks.flatMap((stack) => {
		const branch = supabaseBranchLabel(stack.branchContext);
		return stack.holds.flatMap((hold) =>
			hold.holder === 'operator' || !hold.agent
				? []
				: [
						{
							stackId: stack.id,
							...(branch === undefined ? {} : { branch }),
							via: hold.holder,
							...(hold.holder === 'lane' ? { laneId: hold.laneId } : {}),
							holder: {
								kind: hold.agent.kind,
								sessionId: hold.agent.sessionId,
							},
							holderLive: hold.live,
							...(hold.abandonedSince === undefined
								? {}
								: { abandonedSince: hold.abandonedSince }),
							...(hold.releaseAt === undefined
								? {}
								: { releaseAt: hold.releaseAt }),
						},
					]
		);
	});
}

/** Doctor's Supabase section; a failure to read it never fails doctor. */
function supabaseDoctor(
	supabase: AgentSupabasePort
): SupabaseDoctorInfo | { capability: 'unavailable'; error: string } {
	try {
		return supabaseDoctorInfoSchema.parse(supabase.doctor());
	} catch {
		return {
			capability: 'unavailable',
			error: 'RN Devtools could not read its local Supabase state.',
		};
	}
}

/** What a lane up was given besides its app directory, launch and backend. */
type LaneUpFlags = {
	environment?: string | undefined;
	udid?: string | undefined;
	preferredPort?: number | undefined;
	slimProfileId?: string | undefined;
};

/** `flags` as the CLI takes them, each with the space before it. */
function laneUpFlags(flags: LaneUpFlags): string {
	return [
		flags.environment === undefined
			? ''
			: ` --environment ${shellWord(flags.environment)}`,
		flags.udid === undefined ? '' : ` --udid ${shellWord(flags.udid)}`,
		flags.preferredPort === undefined
			? ''
			: ` --preferred-port ${flags.preferredPort}`,
		flags.slimProfileId === undefined
			? ''
			: ` --slim ${shellWord(flags.slimProfileId)}`,
	].join('');
}

/**
 * The refused lane up, to run again with `backend`: with `required` once
 * the user has fixed what kept it from its required backend, or with
 * `auto` to start the lane without it. It asks what the refused one
 * asked of its launch. For a stored lane it is the lane's own lane up,
 * which resumes the lane on its Simulator. A first lane up stored no
 * lane, so its retry is given again the `flags` it was given: its
 * environment, Simulator, port and profile.
 */
function laneUpRetry(
	lane: Lane | undefined,
	asked: LaneLaunchAsk,
	flags: LaneUpFlags,
	backend: 'required' | 'auto'
): string {
	const up = lane
		? laneUpCommand(lane)
		: `rndevtools lane --operation up --worktree <app directory>${laneUpFlags(flags)}`;
	const launch =
		laneVerb(asked) === 'start'
			? ' --launch=false'
			: asked.restart
				? ' --restart'
				: '';
	return `${up} --backend ${backend}${launch}`;
}

/**
 * For a required lane whose app lists a name the local backend sets: the
 * app's own value may point at a hosted project, so the user decides, and
 * takes the steps, which change the app's own files.
 */
function laneBackendYieldRecovery(retry: string): string {
	return `The message names what the app sets itself, in .rndevtools.json lane.envNames. Ask the user whether to start the lane with \`--backend auto\` or \`--backend off\`, which keeps what the app sets, or to use the local backend, which needs them to take the steps the message gives: once they have, run \`${retry}\`. Switch the backend only on their word, and leave the .env files to them.`;
}

/**
 * For a required lane whose app's .env file sets a name the local backend
 * sets that the app does not list: Expo's bundle reads the file's value
 * over the lane's under any backend, so the user decides.
 */
function laneBackendShadowedRecovery(retry: string): string {
	return `An app .env file sets a name the local backend sets, and Expo reads the file's value over the lane's whatever the lane's backend. Ask the user whether to take the names the message gives out of the app's .env files themselves, after which run \`${retry}\`, or to start the lane with \`--backend off\`, which keeps the app's own values. Switch the backend only on their word, and leave the .env files to them.`;
}

/**
 * What lane up says about the worktree's local Supabase: the job to follow
 * while it is still starting, and why a lane that required it failed.
 * `asked` is how the lane up asked for its launch (see laneReceiptResult),
 * and `flags` what else it was given.
 */
function laneUpResult(
	receipt: LaneOperationReceipt,
	asked: LaneLaunchAsk,
	flags: LaneUpFlags
) {
	const backend = receipt.backend;
	if (
		!receipt.completed &&
		!receipt.cancelled &&
		!receipt.timedOut &&
		backend?.policy === 'required'
	) {
		const failure =
			receipt.error ??
			backend.reasonText ??
			"The lane requires this worktree's local Supabase, which did not start.";
		throw new AgentCliError({
			code: 'lane_failed',
			message: receipt.lane
				? `Lane ${receipt.lane.id} did not ${laneVerb(asked)}: ${failure}`
				: failure,
			retryable: true,
			// What the app's own files set is the user's call: a name it lists
			// that the backend sets (the yield), or one an .env file sets over
			// the lane's value (`shadowed`, whose stack did start).
			recovery:
				backend.status === 'skipped' && backend.reason === 'dotenv-shadowed'
					? laneBackendYieldRecovery(
							laneUpRetry(receipt.lane, asked, flags, 'required')
						)
					: backend.status === 'shadowed'
						? laneBackendShadowedRecovery(
								laneUpRetry(receipt.lane, asked, flags, 'required')
							)
						: `Call supabase --operation up for this worktree to see why its stack cannot start, or run \`${laneUpRetry(receipt.lane, asked, flags, 'auto')}\` to start the lane without it.`,
		});
	}
	const result = laneReceiptResult(receipt, asked);
	if (backend?.status !== 'starting' || backend.jobId === undefined) {
		return result;
	}
	const launch =
		backend.launch === 'deferred'
			? '; the dev client launches once it is ready'
			: '';
	return {
		...result,
		next: `This worktree's local Supabase is still starting${launch}. Follow it with wait --condition job --job-id ${backend.jobId}.`,
	};
}

type RequestContext = Parameters<AgentCliHandler>[1];
type SimulatorDevice = SimulatorState['devices'][number];
/** A Simulator that had shut down and was started again for a command. */
type Wake = { name: string; reopened: boolean };

/**
 * Starts a held Simulator again for the command that needs it. A lane and a
 * claim outlast an idle Simulator's shutdown, so their holder's next command
 * brings it back, with the lane's app open when the lane can open it. A
 * Simulator nothing holds stays off: starting a lane is how one is taken.
 */
function simulatorWaker({
	simulator,
	lanes,
	agents,
}: {
	simulator: SimulatorPort;
	lanes: LanePort | undefined;
	agents: AgentPort | undefined;
}) {
	const waking = new Map<string, { hold: DeviceHold; result: Promise<Wake> }>();

	// A free device would pass the ordinary access check. A wake belongs to
	// the particular claim or lane that requested it, even for the operator.
	function assertWakeHold(
		device: SimulatorDevice,
		expected: DeviceHold,
		context: RequestContext
	): void {
		const current = agents?.getState().holds[device.udid.toUpperCase()];
		if (
			current?.via !== expected.via ||
			current.laneId !== expected.laneId ||
			current.holder?.kind !== expected.holder?.kind ||
			current.holder?.sessionId !== expected.holder?.sessionId
		) {
			throw new AgentCliError({
				code: 'device_claim_required',
				message: `The lane or claim on ${device.name} changed while it was starting.`,
				retryable: true,
				recovery:
					'Check who holds this Simulator with `rndevtools agents` before retrying.',
			});
		}
		assertDeviceAccess(agents, device.udid, context.agent);
	}

	async function start(
		device: SimulatorDevice,
		context: RequestContext,
		hold: DeviceHold,
		reopen: boolean
	): Promise<Wake> {
		// Never the request's own signal: a client that gives up on a slow boot
		// comes back for the same Simulator.
		const { signal } = new AbortController();
		const lane = lanes
			?.getState()
			.lanes.find(
				(candidate) =>
					candidate.id === hold.laneId &&
					candidate.simulatorUdid.toUpperCase() === device.udid.toUpperCase()
			);
		// A lane that never opened its app has none to bring back, and one with
		// no scheme opened it by a URL that is never kept.
		if (reopen && lanes && lane?.scheme && lane.lastLaunchedAt !== undefined) {
			const receipt = await lanes.runOperation(
				{
					actionId: actionId(context.requestId),
					kind: 'lane.launch',
					laneId: lane.id,
					...(context.agent ? { agent: context.agent } : {}),
				},
				signal
			);
			laneReceiptResult(receipt, { operation: 'launch' });
			return { name: device.name, reopened: true };
		}
		ensureComplete(
			(await runSimulatorAction(
				simulator,
				{
					actionId: actionId(context.requestId),
					kind: 'device.boot',
					udid: device.udid,
				},
				signal,
				true,
				{
					assertLifecycleOwnership: () => assertWakeHold(device, hold, context),
				}
			)) as SimulatorJob
		);
		return { name: device.name, reopened: false };
	}

	/**
	 * Resolves once `device` runs: with what it took when it had shut down, or
	 * undefined when it was running all along.
	 */
	return async (
		device: SimulatorDevice,
		context: RequestContext,
		command: AgentCliCommand['kind'],
		{
			reopen = true,
			waitMs = WAKE_WAIT_MS,
		}: { reopen?: boolean; waitMs?: number } = {}
	): Promise<Wake | undefined> => {
		const key = device.udid.toUpperCase();
		let wake = waking.get(key);
		if (wake) {
			assertWakeHold(device, wake.hold, context);
		} else {
			if (device.state === 'booted') return undefined;
			const hold = agents?.getState().holds[key];
			if (!hold) {
				throw new AgentCliError({
					code: 'simulator_not_booted',
					message: `${device.name} is ${UNBOOTED_STATE_WORDS[device.state]}; ${command} needs a booted Simulator.`,
					retryable: true,
					// The CLI takes every operation as a flag, never positionally.
					recovery: `Start a lane on it with \`rndevtools lane --operation up --worktree <app directory> --udid ${device.udid}\`, or claim it with \`rndevtools claim --udid ${device.udid}\` and boot it with \`rndevtools simulator --operation boot --udid ${device.udid}\`, then retry.`,
				});
			}
			assertDeviceAccess(
				agents,
				device.udid,
				context.agent,
				`${device.name} is ${UNBOOTED_STATE_WORDS[device.state]}, and only its holder may start it. `
			);
			const result = start(device, context, hold, reopen).finally(() =>
				waking.delete(key)
			);
			wake = { hold, result };
			waking.set(key, wake);
			// Every command waiting for it may have given up by the time it fails.
			result.catch(() => undefined);
		}
		const answered = new AbortController();
		try {
			const result = await Promise.race([
				wake.result,
				delay(waitMs, AbortSignal.any([context.signal, answered.signal])).then(
					(): never => {
						throw new AgentCliError({
							code: 'simulator_starting',
							message: `${device.name} had shut down and is still starting again, so ${command} did not run.`,
							retryable: true,
							recovery:
								'Retry in about 30 s. Its app starts over, so capture the screen before you send input.',
						});
					}
				),
			]);
			assertWakeHold(device, wake.hold, context);
			return result;
		} finally {
			answered.abort();
		}
	};
}

/** What a result says when its command had to start the Simulator first. */
function wokenNote({ name, reopened }: Wake): string {
	return `${name} had shut down, so RN Devtools started it again first${reopened ? " and reopened the lane's app, which starts over at its first screen" : '. No app is open on it yet'}.`;
}

/**
 * Refuses a command that was meant for what an app showed before its
 * Simulator shut down: the app starts over, so a tap would land on another
 * screen and an element id names nothing any more.
 */
function simulatorRestarted(
	{ name, reopened }: Wake,
	command: AgentCliCommand['kind']
): AgentCliError {
	return new AgentCliError({
		code: 'simulator_restarted',
		message: `${name} had shut down, so RN Devtools started it again${reopened ? " and reopened the lane's app" : ''}. The ${command} was not run.`,
		retryable: true,
		recovery: reopened
			? 'The app starts over at its first screen. Capture it before you send input; for screen, elements, act, wait, network and recipe, retry once `rndevtools doctor` lists its session.'
			: 'No app is open on it yet. Open the app, then capture before you go on.',
	});
}

export function createAgentCommandRouter(
	dependencies: AgentCommandRouterDependencies
): AgentCliHandler {
	const route = createRoutes(dependencies);
	return async (command, context) => {
		// A screen preview can poll without a person present. Leave the session,
		// claim and device activity clocks alone even when the read succeeds.
		if (command.kind === 'capture' && command.wake === false) {
			return route(command, context);
		}
		// Even a read proves the caller is here. Record it before a command
		// such as agents refreshes discovery and expires abandoned claims.
		if (context.agent && command.kind !== 'release') {
			dependencies.agents?.noteSessionActivity?.(context.agent);
		}
		const result = await route(command, context);
		const touched = touchedSimulators(command, dependencies.broker, result);
		if (context.agent && dependencies.agents) {
			for (const udid of touched) {
				dependencies.agents.touch(context.agent, udid);
			}
		}
		if (
			dependencies.onSimulatorActivity &&
			!(command.kind === 'simulator' && command.operation === 'shutdown') &&
			!(command.kind === 'lane' && command.operation === 'down')
		) {
			for (const udid of touched) {
				dependencies.onSimulatorActivity(udid);
			}
		}
		return result;
	};
}

function createRoutes({
	android,
	agentSetup,
	broker,
	simulator,
	slimming,
	recipes,
	lanes,
	agents,
	nativePlan,
	simulatorInput,
	supabase,
	idleShutdown,
}: AgentCommandRouterDependencies): AgentCliHandler {
	const recordings = recordingStarters(simulator);
	const wake = simulatorWaker({ simulator, lanes, agents });

	/**
	 * The connected app session a command targets. An app is offline once its
	 * Simulator shuts down, so that Simulator starts again and the command
	 * reports it: the session it named is gone for good.
	 */
	const connectedDevice = async (
		command: Extract<
			AgentCliCommand,
			{ kind: 'screen' | 'elements' | 'act' | 'wait' | 'network' }
		>,
		target: AgentCliTarget,
		context: RequestContext
	): Promise<DeviceSession> => {
		const state = broker.getState();
		try {
			return connectedDeviceForTarget(state, target);
		} catch (error) {
			const udid =
				'udid' in target
					? target.udid
					: state.devices.find((device) => device.info.id === target.deviceId)
							?.info.simulatorUdid;
			const offline =
				error instanceof AgentCliError &&
				(error.code === 'device_offline' || error.code === 'target_not_found');
			if (!offline || udid === undefined) throw error;
			const { devices } = await simulator.refresh();
			const device = devices.find(
				(candidate) => candidate.udid.toUpperCase() === udid.toUpperCase()
			);
			const woken =
				device &&
				(await wake(device, context, command.kind, {
					// A wait gets no longer than it asked for.
					...(command.kind === 'wait'
						? { waitMs: Math.min(WAKE_WAIT_MS, command.timeoutMs) }
						: {}),
				}));
			throw woken ? simulatorRestarted(woken, command.kind) : error;
		}
	};

	return async (command, context) => {
		switch (command.kind) {
			case 'android':
				if (!android) unavailable('Android emulator controls are unavailable.');
				try {
					return await android.runAgent(command, context.agent, context.signal);
				} catch (error) {
					throw new AgentCliError({
						code: 'action_failed',
						message: safeErrorText(error),
						retryable: false,
					});
				}
			case 'supabase': {
				if (!supabase) supabaseUnavailable();
				const mapped = supabaseAgentOperationFromCommand(command);
				if (!mapped.ok) required(mapped.message);
				assertSupabaseManaged(supabase.getState());
				// Identity comes from the envelope only. A shared MCP identity is
				// matched by worktree, so it carries no session directory.
				const holder = context.agent;
				const sessionCwd = sessionCwdOf(agents, holder);
				let result: SupabaseAgentResult;
				try {
					result = await supabase.runAgentOperation(
						mapped.operation,
						{
							requestId: context.requestId,
							synthetic: holder !== undefined && isSyntheticHolder(holder),
							...(holder ? { holder } : {}),
							...(sessionCwd ? { sessionCwd } : {}),
						},
						context.signal
					);
				} catch (error) {
					throw supabaseAgentFailure(error, context.signal);
				}
				return checkedSupabaseResult(mapped.operation, result);
			}
			case 'input': {
				if (!simulatorInput) {
					unavailable(
						'Native Simulator input is not available in this desktop session.',
						'Update RN Devtools and retry.'
					);
				}
				// Resolve against the fresh inventory so a typo in the UDID reads as
				// target_not_found rather than a HID error from the host.
				const target = simulatorByUdid(
					await simulator.refresh(),
					command.input.udid
				);
				const assertAccess = () =>
					assertDeviceAccess(agents, target.udid, context.agent);
				const woken = await wake(target, context, 'input');
				if (woken) throw simulatorRestarted(woken, 'input');
				assertAccess();
				try {
					return await simulatorInput(
						{ ...command.input, udid: target.udid },
						context.signal,
						assertAccess
					);
				} catch (error) {
					if (error instanceof AgentCliError) throw error;
					const code =
						error instanceof NativeHostResponseError
							? error.code
							: 'input_failed';
					throw new AgentCliError({
						code: code.replace(/[^a-z0-9_]/g, '_'),
						message: error instanceof Error ? error.message : String(error),
						retryable: true,
						...(code === 'simulator_input_unavailable'
							? {
									recovery:
										'This Xcode does not expose the Simulator HID path the host needs; update Xcode or drive the app through its connected session instead.',
								}
							: {}),
					});
				}
			}
			case 'agents': {
				if (!agents) {
					unavailable(
						'Agent attribution is not available in this desktop session.',
						'Update RN Devtools and retry.'
					);
				}
				const state = await agents.refresh();
				return {
					sessions: state.sessions,
					devices: Object.entries(state.byDevice).map(([udid, attached]) => ({
						udid,
						agents: attached,
					})),
					claims: state.claims,
					// Which Simulators are held, by whom, and whether that holder is
					// still alive: the direct answer to "which device may I take".
					holds: Object.values(state.holds),
					// The same for each session's local Supabase stacks.
					...(supabase
						? { supabaseHolds: supabaseHolds(supabase.getState()) }
						: {}),
					discovery: state.discovery,
					...(context.agent ? { you: context.agent } : {}),
				};
			}
			case 'claim':
			case 'release': {
				if (!agents) {
					unavailable(
						'Agent attribution is not available in this desktop session.',
						'Update RN Devtools and retry.'
					);
				}
				if (!context.agent) {
					throw new AgentCliError({
						code: 'no_agent_session',
						message:
							'This CLI is not running inside a recognised agent session, so it cannot claim or release.',
						retryable: false,
						recovery:
							'Run from Claude Code or Codex, or export RNDEVTOOLS_AGENT_SESSION_ID.',
					});
				}
				if (command.kind === 'release' && command.all) {
					// Only Claude sessions have an exit that can be told from a pause;
					// a shared identity names no one session to wait for.
					if (
						command.resumable &&
						agents.parkSession &&
						context.agent.kind === 'claude' &&
						!isSyntheticHolder(context.agent)
					) {
						return {
							you: context.agent,
							stoppedLanes: [],
							pendingLanes: [],
							releasedClaims: [],
							errors: [],
							parkedUntil: await agents.parkSession(
								context.agent,
								command.sessionCwd
							),
						} satisfies AgentReleaseAllResult;
					}
					return releaseEverything(
						agents,
						lanes,
						supabase,
						context,
						command.sessionCwd,
						android
					);
				}
				// Release only touches this session's stored claim. An external
				// viewer may already have removed the device from CoreSimulator.
				const requested =
					command.udid ?? required('release requires udid or all.');
				const udid =
					command.kind === 'claim'
						? simulatorByUdid(await simulator.refresh(), requested).udid
						: requested.toUpperCase();
				// A claim is a hold, so a device someone else holds is refused.
				// Nothing is awaited between this check and the claim, so two
				// sessions racing for a free device cannot both get it.
				if (command.kind === 'claim') {
					assertDeviceAccess(agents, udid, context.agent);
				}
				const state = await agents.runOperation(
					command.kind === 'claim'
						? {
								kind: 'agent.claim',
								simulatorUdid: udid,
								agent: context.agent,
								...(command.note ? { note: command.note } : {}),
							}
						: {
								kind: 'agent.release',
								simulatorUdid: udid,
								agent: context.agent,
							}
				);
				return {
					udid,
					you: context.agent,
					agents: state.byDevice[udid] ?? [],
					claims: state.claims.filter((claim) => claim.simulatorUdid === udid),
				};
			}
			case 'native': {
				if (!nativePlan) {
					unavailable(
						'Native build planning is not available in this desktop session.',
						'Update RN Devtools and retry.'
					);
				}
				const plan = await nativePlan(
					{
						projectRoot: command.worktreePath,
						platform: 'ios',
						configuration: command.configuration,
					},
					context.signal
				);
				// Installed state, for a plan given a UDID: list the Simulator's
				// apps now and look for the bundle the worktree declares. Only a
				// listing that completes counts. A Simulator that is not booted
				// cannot be listed, and what it listed while it last ran may be
				// stale, so installed is then left out and the recommendation says
				// why. An install never asks: it refreshes the binary either way.
				let installed: boolean | undefined;
				let installedUnknown: string | undefined;
				let target: SimulatorState['devices'][number] | undefined;
				if (command.udid) {
					target = simulatorByUdid(await simulator.refresh(), command.udid);
					const bundle = plan.bundleIdentifier;
					if (command.operation === 'plan' && bundle) {
						if (target.state !== 'booted') {
							installedUnknown = `installed is left out: this Simulator is ${UNBOOTED_STATE_WORDS[target.state]}, and its apps can be listed only while it is booted (\`rndevtools lane --operation up --worktree ${shellWord(command.worktreePath)} --udid ${target.udid} --launch=false\` boots it).`;
						} else {
							if (context.signal.aborted) throw abortError();
							const listing = simulator.runAction({
								actionId: actionId(context.requestId),
								kind: 'app.list',
								udid: target.udid,
							});
							const job =
								listing.accepted && listing.jobId
									? await waitForJob(simulator, listing.jobId, context.signal, {
											abortError,
										})
									: undefined;
							if (job?.status === 'complete') {
								const wanted = bundle.toLowerCase();
								installed = (
									simulator.getState().appsByDevice[target.udid] ?? []
								).some((app) => app.bundleIdentifier.toLowerCase() === wanted);
							} else {
								installedUnknown = `installed is left out: listing this Simulator's apps failed (${sanitizeDialogText(
									job?.message ?? listing.error,
									{
										maxLength: MAX_LISTING_FAILURE_LENGTH,
										fallback: job?.status ?? 'action rejected',
									}
								)}).`;
							}
						}
					}
				}
				// Debug is run:ios's default, and Expo CLI starts its own Metro (on
				// 8081, on every interface) whenever --configuration Debug is passed,
				// --no-bundler or not. Name the configuration only when it is another.
				const configurationFlag =
					command.configuration === 'Debug'
						? ''
						: ` --configuration ${command.configuration}`;
				// Expo CLI refuses --port with --no-bundler (BAD_ARGS from
				// build/src/run/resolveBundlerProps.js in @expo/cli 57, before it
				// builds anything), and even --no-bundler opens the app it
				// installed, against port 8081. So the build names no port, and a
				// lane launch then reopens the app with the lane's own Metro, with
				// restart when the lane can restart it (afterNativeBuild). Both
				// are given only once that Metro is ready, which the lane service
				// marks once it proves the Metro answering on the port is the
				// lane's own. A lane still starting is waited for.
				const buildStep = async (): Promise<
					{ command: string; afterward: string } | { first: string }
				> => {
					const lane = await awaitBuildLane(
						lanes,
						plan.projectRoot,
						target?.udid,
						context.signal
					);
					if (lane?.metro === 'ready') {
						return {
							command: `npx expo run:ios${configurationFlag} --device ${lane.simulatorUdid} --no-bundler`,
							afterward: afterNativeBuild(lane, plan.scheme),
						};
					}
					return {
						first: lane
							? `Metro for lane ${lane.id} on port ${lane.port} is not ready: it is still starting, or RN Devtools could not prove it is the lane's own, so the launch that follows a build would have no Metro of the lane's to open the app with. Call lane with operation ls for its error and operation log for its output, then call native with operation plan again.`
							: 'Call lane with operation up, this worktree, and launch=false to reserve its Simulator and Metro port, then call native with operation plan again.',
					};
				};
				const active = lanes
					?.getState()
					.lanes.find(
						(lane) =>
							laneAppDirectory(lane) === plan.projectRoot &&
							(!target || lane.simulatorUdid === target.udid)
					);
				const wrongTarget =
					plan.laneIdentityMismatch ||
					(active?.bundleIdentifier &&
						plan.bundleIdentifier &&
						active.bundleIdentifier !== plan.bundleIdentifier);
				const problem = wrongTarget
					? {
							code: 'lane_identity_mismatch',
							message:
								'The lane targets a different iOS bundle than the one reported by Expo.',
							recovery:
								'Check the development variant in this app’s ignored .env.local. In .rndevtools.json next to app.json, list its required settings under lane.envNames and set lane.ios to the development scheme and bundleIdentifier from the plan. Recreate only your own lane and retry the plan.',
						}
					: plan.cache === 'unknown'
						? {
								code: 'cache_unknown',
								message:
									'RN Devtools could not verify a local cached binary for this provider and fingerprint.',
								recovery:
									'Check the project’s build cache settings and artifact before deciding whether a build is needed.',
							}
						: undefined;
				if (command.operation === 'plan') {
					// Validate the fragment with the actual config parser. Existing
					// envNames stay local. A plan never writes to the app checkout.
					// Dynamic-only apps may have no static identity to compare.
					const suggested = worktreeConfigSchema.safeParse({
						lane: {
							ios: {
								scheme: plan.scheme,
								bundleIdentifier: plan.bundleIdentifier,
							},
						},
					});
					let advice: string;
					if (problem) {
						advice = `${problem.message} ${problem.recovery}`;
					} else if (plan.cache === 'hit') {
						advice = target
							? `install: a cached binary matches this fingerprint; run \`rndevtools native --operation install --worktree ${shellWord(command.worktreePath)} --udid ${target.udid}${configurationFlag}\` to put it on the Simulator without building.`
							: 'cached: a binary for this fingerprint exists; pass --udid to install it.';
					} else if (installed) {
						advice =
							'This bundle is installed. Reuse it for JavaScript-only changes if its native inputs match. The installed bundle identifier alone cannot verify its fingerprint.';
					} else {
						const step = await buildStep();
						advice =
							'first' in step
								? `build: ${step.first}`
								: plan.cache === 'miss'
									? `build: no cached binary for this fingerprint; run \`${step.command}\` from this app directory, ${step.afterward}.`
									: `build: this project declares no buildCacheProvider, so every worktree builds; run \`${step.command}\`, ${step.afterward}.`;
					}
					return {
						...plan,
						...(suggested.success
							? { suggestedLaneConfig: suggested.data }
							: {}),
						...(target ? { simulatorUdid: target.udid } : {}),
						...(installed !== undefined ? { installed } : {}),
						recommendation: installedUnknown
							? `${advice} ${installedUnknown}`
							: advice,
					};
				}
				if (!target) required('The install operation requires udid.');
				// Installing can replace the dev client a lane runs, so only the
				// device's holder may.
				assertDeviceAccess(agents, target.udid, context.agent);
				if (problem) throw new AgentCliError(problem);
				if (plan.cache === 'no-provider') {
					throw new AgentCliError({
						code: 'no_cache_provider',
						message:
							'This project declares no buildCacheProvider for a cached install.',
						recovery:
							'Call native with operation plan and the same device to check for an installed client before considering a build.',
					});
				}
				// app.list proves a bundle exists, not its native fingerprint.
				// An explicit install must refresh an older binary of that bundle.
				if (plan.cache !== 'hit' || !plan.artifactPath) {
					const step = await buildStep();
					throw new AgentCliError({
						code: 'cache_miss',
						message: `No cached binary for fingerprint ${plan.fingerprintHash}; build it first.`,
						retryable: false,
						recovery:
							'first' in step
								? step.first
								: `Run \`${step.command}\`, ${step.afterward}.`,
					});
				}
				// The app it would reopen is the one this install replaces.
				await wake(target, context, 'native', { reopen: false });
				const job = ensureComplete(
					(await runSimulatorAction(
						simulator,
						{
							actionId: actionId(context.requestId),
							kind: 'app.install',
							udid: target.udid,
						},
						context.signal,
						true,
						{
							selectedPath: plan.artifactPath,
							assertLifecycleOwnership: () =>
								assertDeviceAccess(agents, target.udid, context.agent),
						}
					)) as SimulatorJob
				);
				return {
					...plan,
					simulatorUdid: target.udid,
					installed: true,
					action: 'installed-from-cache',
					job,
				};
			}
			case 'doctor': {
				const setupCheck = agentSetup
					? await agentSetup().catch(() => ({
							status: 'not-checked',
							message:
								'Agent configuration could not be checked. Open Lanes → Agents → Agent setup checks to retry.',
						}))
					: undefined;
				const [simulatorState, slimmingState] = await Promise.all([
					simulator.refresh(),
					slimming.refresh(),
				]);
				const brokerState = broker.getState();
				const { urls: _urls, ...brokerSummary } = brokerState.broker;
				const connectedSessions = brokerState.devices
					.filter((device) => device.status !== 'offline')
					.map(compactConnectedSession);
				return {
					broker: brokerSummary,
					...(lanes
						? {
								laneFeatures: {
									worktreeConfig: true,
									status: true,
									autoSelect: 'shutdown',
								},
							}
						: {}),
					...(setupCheck ? { agentSetup: setupCheck } : {}),
					connectedDevices: connectedSessions.length,
					connectedSessions,
					simulator: simulatorState.capability,
					native: simulatorState.native,
					slimming: slimmingState.helper,
					// Platform, whether it is on, and each repository's CLI gate.
					...(supabase ? { supabase: supabaseDoctor(supabase) } : {}),
				};
			}
			case 'simulators': {
				return compactSimulatorState(
					await simulator.refresh(),
					command.includeUnavailable,
					idleShutdown?.()
				);
			}
			case 'simulator': {
				if (context.signal.aborted) throw abortError();
				const assertOwnership = () =>
					assertSimulatorLifecycleOwnership(
						agents,
						command.udid,
						context.agent
					);
				// The service refreshes inventory inside the per-device lease.
				const udid = assertOwnership();
				const receipt = (await runSimulatorAction(
					simulator,
					{
						actionId: actionId(context.requestId),
						kind:
							command.operation === 'boot' ? 'device.boot' : 'device.shutdown',
						udid,
					},
					context.signal,
					false,
					{ assertLifecycleOwnership: assertOwnership }
				)) as SimulatorActionReceipt;
				const jobId =
					receipt.jobId ?? required('The Simulator did not return a job ID.');
				const job = await waitForAgentJob(
					simulator,
					jobId,
					context.signal,
					20_000,
					{ cancelOnAbort: true }
				);
				if (TERMINAL_JOB_STATUSES.has(job.status)) {
					ensureComplete(
						job,
						`Run rndevtools jobs --operation get --job-id ${jobId} for the failure and verify the device state with rndevtools simulators.`
					);
				}
				return {
					operation: command.operation,
					udid,
					completed: job.status === 'complete',
					jobId,
					job,
					...(job.status === 'complete'
						? {}
						: {
								next: `Use rndevtools wait --condition job --job-id ${jobId} to follow this operation.`,
							}),
				};
			}
			case 'apps': {
				const fresh = await simulator.refresh();
				const target = simulatorByUdid(fresh, command.udid);
				const woken = await wake(target, context, 'apps');
				const job = ensureComplete(
					(await runSimulatorAction(
						simulator,
						{
							actionId: actionId(context.requestId),
							kind: 'app.list',
							udid: target.udid,
						},
						context.signal
					)) as SimulatorJob
				);
				return {
					job,
					apps: simulator.getState().appsByDevice[target.udid] ?? [],
					...(woken ? { next: wokenNote(woken) } : {}),
				};
			}
			case 'screen': {
				return compactScreen(
					await connectedDevice(command, command.target, context)
				);
			}
			case 'elements': {
				const device = await connectedDevice(command, command.target, context);
				const query = command.query?.trim().toLowerCase();
				const elements = device.tools.components
					.filter(
						(element) =>
							!query ||
							[
								element.name,
								element.testID,
								element.accessibilityLabel,
								element.accessibilityRole,
								element.route,
							]
								.filter(Boolean)
								.join(' ')
								.toLowerCase()
								.includes(query)
					)
					.slice(0, command.limit);
				return {
					screenHash: device.tools.componentSummary.screenHash,
					truncated:
						device.tools.componentSummary.truncated ||
						elements.length < device.tools.components.length,
					elements,
				};
			}
			case 'act': {
				const device = await connectedDevice(command, command.target, context);
				return await dispatchConnectedAction(
					broker,
					device,
					context.requestId,
					command.action
				);
			}
			case 'wait': {
				if (command.condition.kind === 'job') {
					const jobId = command.condition.jobId;
					if (isSupabaseJobId(jobId)) {
						if (!supabase) supabaseUnavailable();
						let job: SupabaseJob | undefined;
						try {
							// Resolves at the timeout with the job still running.
							job = await supabase.waitForJob(
								jobId,
								command.timeoutMs,
								context.signal
							);
						} catch (error) {
							throw supabaseAgentFailure(error, context.signal);
						}
						return followedSupabaseJob(job, jobId);
					}
					const simulatorJob = simulator
						.getState()
						.jobs.find((job) => job.id === jobId);
					if (simulatorJob) {
						return await waitForAgentJob(
							simulator,
							jobId,
							context.signal,
							command.timeoutMs
						);
					}
					const slimmingJob = slimming
						.getState()
						.jobs.find((job) => job.id === jobId);
					if (slimmingJob) {
						return await waitForAgentJob(
							slimming,
							jobId,
							context.signal,
							command.timeoutMs
						);
					}
					throw new AgentCliError({
						code: 'target_not_found',
						message: 'The requested job was not found.',
						retryable: true,
					});
				}
				if (!command.target)
					required('This wait condition requires an exact target.');
				const device = await connectedDevice(command, command.target, context);
				if (command.condition.kind === 'network-idle') {
					return await waitForNetworkIdle(
						broker,
						device,
						command.condition.quietMs,
						context.signal
					);
				}
				const action: ConnectedWaitAction =
					command.condition.kind === 'element'
						? {
								tool: 'components',
								command: 'waitForElement',
								payload: {
									id: command.condition.elementId,
									timeoutMs: command.timeoutMs,
								},
							}
						: {
								tool: 'components',
								command: 'waitForScreenChange',
								payload: {
									screenHash: command.condition.screenHash,
									timeoutMs: command.timeoutMs,
								},
							};
				return await dispatchConnectedWait(
					broker,
					device,
					context.requestId,
					action,
					command.timeoutMs,
					context.signal
				);
			}
			case 'capture': {
				const state = await simulator.refresh();
				const target = simulatorByUdid(state, command.udid);
				const passive = command.wake === false;
				if (passive && target.state !== 'booted') {
					throw new AgentCliError({
						code: 'simulator_not_booted',
						message: `${target.name} is ${UNBOOTED_STATE_WORDS[target.state]}. This preview requires a booted Simulator.`,
						retryable: true,
						recovery:
							'Capture with wake enabled to start a Simulator your session holds.',
					});
				}
				const woken = passive
					? undefined
					: await wake(target, context, 'capture');
				const job = ensureComplete(
					(await runSimulatorAction(
						simulator,
						{
							actionId: passive
								? `${PASSIVE_CAPTURE_ACTION_PREFIX}${randomUUID()}`
								: actionId(context.requestId),
							kind: 'capture.screenshot',
							udid: target.udid,
							format: command.format,
							mask: 'alpha',
							...(command.name ? { name: command.name } : {}),
						},
						context.signal
					)) as SimulatorJob
				);
				const capture = captureForJob(simulator.getState(), job);
				// The CLI is a verified local peer reading the operator's own files, so the
				// path lets it (and the MCP server built on it) return the image itself.
				const path = simulator.verifiedCapturePath
					? await simulator.verifiedCapturePath(capture.id)
					: undefined;
				return {
					job,
					capture,
					...(path ? { path } : {}),
					...(woken
						? {
								next: `${wokenNote(woken)}${woken.reopened ? ' If it is still loading, capture again in a moment.' : ''}`,
							}
						: {}),
				};
			}
			case 'record': {
				if (command.operation === 'start') {
					const state = await simulator.refresh();
					const target = simulatorByUdid(state, command.udid);
					const woken = await wake(target, context, 'record');
					const receipt = (await runSimulatorAction(
						simulator,
						{
							actionId: actionId(context.requestId),
							kind: 'capture.video',
							udid: target.udid,
							codec: command.codec,
							mask: 'black',
							...(command.name ? { name: command.name } : {}),
						},
						context.signal,
						false
					)) as SimulatorActionReceipt;
					if (context.agent && receipt.jobId) {
						recordings.add(receipt.jobId, context.agent);
					}
					return woken ? { ...receipt, next: wokenNote(woken) } : receipt;
				}
				const target = simulatorByUdid(await simulator.refresh(), command.udid);
				const isActiveRecording = (candidate: SimulatorJob) =>
					candidate.kind === 'capture.video' &&
					candidate.deviceUdid === target.udid &&
					!TERMINAL_JOB_STATUSES.has(candidate.status);
				const jobs = simulator.getState().jobs;
				// Without a jobId the caller's own recording goes first, so a stop
				// never reaches for someone else's while the caller has one going.
				const job = command.jobId
					? jobs.find(
							(candidate) =>
								candidate.id === command.jobId && isActiveRecording(candidate)
						)
					: (jobs.find(
							(candidate) =>
								isActiveRecording(candidate) &&
								recordings.startedBy(candidate.id, context.agent)
						) ?? jobs.find(isActiveRecording));
				if (!job)
					required('No active recording matches this target and jobId.');
				// A session may always stop a recording it started. Anyone else's
				// recording on a held device is for the holder to stop.
				if (!recordings.startedBy(job.id, context.agent)) {
					assertDeviceAccess(agents, target.udid, context.agent);
				}
				if (!simulator.cancelJob(job.id))
					required('The recording is no longer active.');
				const finished = await waitForJob(simulator, job.id, context.signal, {
					abortError,
				});
				return {
					job: finished,
					...(finished.captureId
						? { capture: captureForJob(simulator.getState(), finished) }
						: {}),
				};
			}
			case 'network': {
				const device = await connectedDevice(command, command.target, context);
				if (command.operation === 'status') {
					return (
						device.tools.networkProfile ?? {
							id: 'none',
							name: 'No profile',
							active: false,
							scope: 'instrumented-fetch',
						}
					);
				}
				return await dispatchConnectedAction(
					broker,
					device,
					context.requestId,
					command.operation === 'clear'
						? { tool: 'network', command: 'clearProfile', payload: {} }
						: {
								tool: 'network',
								command: 'setProfile',
								payload: { profileId: command.profileId },
							}
				);
			}
			case 'jobs': {
				const jobs = [
					...simulator
						.getState()
						.jobs.map((job) => ({ source: 'simulator', ...job })),
					...slimming
						.getState()
						.jobs.map((job) => ({ source: 'slimming', ...job })),
					...(supabase?.getState().jobs ?? []).map((job) => ({
						source: 'supabase',
						...job,
					})),
				];
				if (command.operation === 'list') return jobs;
				if (!command.jobId) required('jobs get and cancel require jobId.');
				if (isSupabaseJobId(command.jobId)) {
					if (!supabase) supabaseUnavailable();
					const job = followedSupabaseJob(
						supabase.job(command.jobId),
						command.jobId
					);
					if (command.operation === 'get') {
						return { source: 'supabase', ...job };
					}
					// A start or reset stops safely only from the desktop.
					return {
						cancelled: false,
						next: 'Agents cannot cancel local Supabase jobs. Wait for it with wait --condition job, or ask the user to cancel it in RN Devtools › Supabase.',
					};
				}
				const job = jobs.find((candidate) => candidate.id === command.jobId);
				if (!job) unavailable('The requested job was not found.');
				if (command.operation === 'get') return job;
				// A session may always cancel a recording it started. Cancelling
				// any other boot, recording, or slim on a held device breaks the
				// holder's work as surely as driving it would.
				if (!recordings.startedBy(command.jobId, context.agent)) {
					for (const udid of jobSimulators(
						simulator.getState(),
						slimming.getState(),
						command.jobId
					)) {
						assertDeviceAccess(agents, udid, context.agent);
					}
				}
				return {
					cancelled:
						simulator.cancelJob(command.jobId) ||
						slimming.cancelJob(command.jobId),
				};
			}
			case 'slimming': {
				if (command.operation === 'status') return await slimming.refresh();
				if (!command.udids?.length) {
					required(
						'Slimming preview, doctor, verify, apply, undo, and restore require one or more udids.'
					);
				}
				const simulatorInventory = await simulator.refresh();
				const canonicalUdids = command.udids.map(
					(udid) => simulatorByUdid(simulatorInventory, udid).udid
				);
				const action: SlimmingAction = slimmingActionFor(
					command,
					canonicalUdids,
					actionId(context.requestId),
					context.agent
				);
				if (MUTATING_SLIMMING_OPERATIONS.has(command.operation)) {
					// Ownership is also checked inside the slimming service; doing it
					// here first gives the agent the typed device_held error with its
					// recovery text instead of a generic action_rejected.
					for (const udid of canonicalUdids) {
						assertDeviceAccess(agents, udid, context.agent);
					}
				}
				const job = await runSlimmingAction(slimming, action, context.signal);
				if (TERMINAL_JOB_STATUSES.has(job.status)) ensureComplete(job);
				const state = slimming.getState();
				return {
					completed: job.status === 'complete',
					...(job.status === 'complete'
						? {}
						: {
								jobId: job.id,
								next: `SimSlim is still running. Use wait --condition job --job-id ${job.id} to follow it; do not start another mutation.`,
							}),
					job,
					statusBySimulator: Object.fromEntries(
						canonicalUdids.map((udid) => [udid, state.statusBySimulator[udid]])
					),
					previewBySimulator: Object.fromEntries(
						canonicalUdids.map((udid) => [udid, state.previewBySimulator[udid]])
					),
					doctorBySimulator: Object.fromEntries(
						canonicalUdids.map((udid) => [udid, state.doctorBySimulator[udid]])
					),
				};
			}
			case 'recipe': {
				if (!recipes) {
					unavailable(
						'The local recipe provider is not installed.',
						'Create or import a recipe in the Automation workspace first.'
					);
				}
				switch (command.operation) {
					case 'list':
						return await recipes.list();
					case 'get':
						return await recipes.get(
							command.recipeId ?? required('recipe get requires recipeId.')
						);
					case 'run': {
						const recipeUdids =
							command.udids ??
							required('recipe run requires one or more udids.');
						const recipeInventory = await simulator.refresh();
						const recipeId =
							command.recipeId ?? required('recipe run requires recipeId.');
						const targets = recipeUdids.map((udid) =>
							simulatorByUdid(recipeInventory, udid)
						);
						// A recipe can shut down, boot, relaunch, and reconfigure every
						// target, so each must be free or the caller's.
						for (const { udid } of targets) {
							assertDeviceAccess(agents, udid, context.agent);
						}
						if (recipes.needsBootedSimulator(recipeId)) {
							const wakes = await Promise.all(
								targets.map((target) => wake(target, context, 'recipe'))
							);
							const woken = wakes.find((entry) => entry !== undefined);
							if (woken) throw simulatorRestarted(woken, 'recipe');
						}
						return await recipes.run(
							recipeId,
							targets.map(({ udid }) => udid)
						);
					}
					case 'cancel':
						return await recipes.cancel(
							command.runId ?? required('recipe cancel requires runId.')
						);
					case 'status':
						return await recipes.status(command.runId);
					default:
						return required('Unsupported recipe operation.');
				}
			}
			case 'lane': {
				if (!lanes) {
					unavailable(
						'Lanes are not available in this desktop session.',
						'Update RN Devtools and retry.'
					);
				}
				const operationId = actionId(context.requestId);
				// The CLI fills `agent` from the session variables. When MCP has no
				// session or thread ID it supplies a per-server `mcp-*` owner; without it the lane would belong to the operator and refuse
				// the very session that started it.
				const laneAgent = command.agent ?? context.agent;
				switch (command.operation) {
					case 'status': {
						const inventory = await simulator.refresh();
						return laneStatus(
							laneForTarget(lanes.getState(), command),
							inventory,
							broker.getState()
						);
					}
					case 'ls': {
						const state = await lanes.refresh();
						return {
							environments: state.environments,
							lanes: state.lanes,
							worktrees: state.worktrees,
							deviceRequests: state.deviceRequests,
							...(state.error ? { error: state.error } : {}),
						};
					}
					case 'up': {
						const worktreePath =
							command.worktreePath ??
							required('The up operation requires worktreePath.');
						// A device another agent holds is refused before anything boots:
						// the named one or, without a udid, the device of the app's
						// existing lane, which the lane service resumes. With neither,
						// the lane service picks a free device itself. It checks the
						// resumed lane again in turn, for a lane that a start queued
						// ahead of this one creates.
						const appDirectory = posix.resolve(worktreePath);
						const udid =
							command.udid ??
							lanes
								.getState()
								.lanes.find((lane) => laneAppDirectory(lane) === appDirectory)
								?.simulatorUdid;
						if (udid) assertDeviceAccess(agents, udid, laneAgent);
						const receipt = await lanes.runOperation(
							{
								actionId: operationId,
								kind: 'lane.start',
								worktreePath,
								...(command.udid ? { simulatorUdid: command.udid } : {}),
								environment: command.environment ?? 'development',
								launch: command.launch ?? true,
								...(command.restart ? { restart: true } : {}),
								...(command.preferredPort !== undefined
									? { preferredPort: command.preferredPort }
									: {}),
								...(command.slimProfileId
									? { slimProfileId: command.slimProfileId }
									: {}),
								...(command.backend ? { backend: command.backend } : {}),
								...(laneAgent ? { agent: laneAgent } : {}),
							},
							context.signal
						);
						if (receipt.completed && receipt.deviceRequest) {
							return {
								...laneReceiptResult(receipt),
								next: `No free Simulator: ${receipt.deviceRequest.message} RN Devtools is asking the user to start this lane on an existing Simulator or a new clone. Poll \`rndevtools lane --operation ls\`; the deviceRequests entry with id ${receipt.deviceRequest.id} reports fulfilled with a laneId, or dismissed. A fulfilled request whose lane did not launch says so in its message, with the command that launches it again.`,
							};
						}
						return laneUpResult(
							receipt,
							{
								operation: 'up',
								launch: command.launch ?? true,
								restart: command.restart,
							},
							{
								environment: command.environment,
								udid: command.udid,
								preferredPort: command.preferredPort,
								slimProfileId: command.slimProfileId,
							}
						);
					}
					case 'launch': {
						const lane = laneForTarget(lanes.getState(), command);
						// Launching drives the lane's device, so only its holder may.
						assertDeviceAccess(agents, lane.simulatorUdid, laneAgent);
						const receipt = await lanes.runOperation(
							{
								actionId: operationId,
								kind: 'lane.launch',
								laneId: lane.id,
								...(command.url ? { url: command.url } : {}),
								...(command.restart ? { restart: true } : {}),
								...(laneAgent ? { agent: laneAgent } : {}),
							},
							context.signal
						);
						return laneReceiptResult(receipt, {
							operation: 'launch',
							restart: command.restart,
							url: command.url,
						});
					}
					case 'down': {
						const lane = laneForTarget(lanes.getState(), command);
						assertDeviceAccess(agents, lane.simulatorUdid, context.agent);
						const receipt = await lanes.runOperation(
							{ actionId: operationId, kind: 'lane.stop', laneId: lane.id },
							context.signal
						);
						return { ...laneReceiptResult(receipt), laneId: lane.id };
					}
					case 'log': {
						const lane = laneForTarget(lanes.getState(), command);
						const receipt = await lanes.runOperation(
							{
								actionId: operationId,
								kind: 'lane.log',
								laneId: lane.id,
								maxCharacters: command.maxCharacters ?? 16 * 1024,
							},
							context.signal
						);
						return laneReceiptResult(receipt);
					}
				}
			}
		}
	};
}
