import { createHash, randomUUID } from 'node:crypto';
import path from 'node:path';
import { setTimeout as wait } from 'node:timers/promises';
import { redactDiagnosticText } from '@rndevtools/core/redact';
import {
	type DeviceAccessDecision,
	type DeviceHold,
	freeDevices,
} from '../shared/device-hold';
import {
	allocateLanePort,
	DEFAULT_LANE_ENVIRONMENTS,
	findLaneConflict,
	inPickOrder,
	LANE_METRO_HEALTH_TIMEOUT_MS,
	type Lane,
	type LaneAgent,
	type LaneBackendPolicy,
	type LaneDeviceRequest,
	type LaneEnvironment,
	type LaneOperation,
	type LaneOperationReceipt,
	type LaneReservation,
	type LaneSlim,
	type LaneState,
	type LaneView,
	type LaneWorktree,
	laneAppDirectory,
	laneDeepLink,
	laneDevClientLaunchUrl,
	laneOperationReceiptSchema,
	laneOperationSchema,
	laneStateSchema,
	MAX_DEVICE_REQUESTS,
	MAX_RECEIPT_WARNING_LENGTH,
	MAX_RECEIPT_WARNINGS,
	opensLaneDevClient,
} from '../shared/lane-protocol';
import {
	MAX_SIMULATOR_JOB_WARNINGS,
	type SimulatorAction,
	type SimulatorActionReceipt,
	type SimulatorDevice,
	type SimulatorJob,
	type SimulatorState,
} from '../shared/simulator-protocol';
import {
	SLIMMING_CONFIRMATIONS,
	type SlimmingAction,
	type SlimmingActionReceipt,
	type SlimmingState,
} from '../shared/slimming-protocol';
import {
	type LaneBackendSummary,
	type LaneWorktreeSupabase,
	laneBackendSummarySchema,
	laneWorktreeSupabaseSchema,
	sanitizeSupabaseDisplayText,
} from '../shared/supabase-protocol';
import { waitForJob } from './job-wait';
import {
	laneRetryRecovery,
	laneUpCommand,
	laneUpPlaceholder,
	shellWord,
} from './lane-agent-text';
import {
	BackendOwnedNameError,
	backendOwnedNameProblem,
	laneEnvProblem,
	METRO_KILL_GRACE_MS,
	METRO_OWNERSHIP_PROOF_TIMEOUT_MS,
	METRO_STOP_GRACE_MS,
	type MetroSupervisorPort,
	metroSupervisor,
	NotLaneMetroError,
	stopOwnedMetro,
} from './lane-metro';
import type { LaneStore } from './lane-store';
import {
	type DiscoveredWorktree,
	readWorktreeLaneConfig,
	type WorktreeExpoIdentity,
	type WorktreeInspectorPort,
	worktreeInspector,
} from './lane-worktree';
import { safeErrorText } from './security';
import type {
	SimulatorMutationCoordinatorPort,
	SimulatorMutationLease,
} from './simulator-mutation-coordinator';
import type { SimulatorActionContext } from './simulator-service';
import { boundText } from './supabase/cli-redact';
import {
	LANE_BACKEND_DEFAULT_WAIT_MS,
	type LaneBackendEnsureInput,
	type LaneBackendEnsureResult,
	type LaneBackendLateAttach,
	laneBackendYieldedSummary,
	type SupabaseMetroRestartReason,
	type SupabaseMetroRestartRequest,
} from './supabase/service-ports';

const HEALTH_POLL_INTERVAL_MS = 500;
const DEV_CLIENT_OPEN_RETRY_DELAY_MS = 1_000;
const RECONCILE_INTERVAL_MS = 5_000;
const WORKTREE_DIRTY_TTL_MS = 30_000;
/** How long a settled device request stays listed for the agent that made it. */
const DEVICE_REQUEST_TTL_MS = 30 * 60_000;
/**
 * How long a lane the operator owns (no agent) keeps its Simulator once its
 * Metro has stopped. Nothing else ends such a lane, and a stopped one serves
 * nobody while it keeps the device out of the pool.
 */
export const OPERATOR_LANE_STOPPED_TTL_MS = 60 * 60_000;
const OPERATOR_LANE_STOPPED_REASON = 'Operator lane Metro stopped for an hour';
/** How long the Metro log of a lane that is gone is kept once it stops growing. */
const LANE_LOG_RETENTION_MS = 7 * 24 * 60 * 60_000;
const LANE_LOG_PRUNE_INTERVAL_MS = 60 * 60_000;
/** How often a wait on the injected clock looks at it again. */
const CLOCK_POLL_INTERVAL_MS = 250;
/** How long a Metro restart waits for the old Metro to let go of the port. */
const METRO_EXIT_TIMEOUT_MS = 10_000;
const METRO_EXIT_POLL_INTERVAL_MS = 100;
/**
 * How long stopping the lanes, as the app quits, waits for the lane stops
 * under way, and then for a Metro spawn or the cleanup of a Metro no lane
 * keeps: a stop's or that cleanup's SIGTERM grace and SIGKILL wait, and the
 * ownership proof before each signal at its probes' timeouts
 * (METRO_OWNERSHIP_PROOF_TIMEOUT_MS, 8 s), with a second to spare for the
 * waits' polls. A spawn that has yet to return when the quit starts uses
 * part of it. Probes that answer, as they normally do within milliseconds,
 * end the wait far sooner.
 */
const METRO_SHUTDOWN_GRACE_MS =
	METRO_STOP_GRACE_MS +
	METRO_KILL_GRACE_MS +
	2 * METRO_OWNERSHIP_PROOF_TIMEOUT_MS +
	1_000;
const MAX_BACKEND_REASON_LENGTH = 1_024;
/** Why a `required` lane's Metro stopped, for that stop's diagnostics. */
const BACKEND_FAILED_METRO_STOP = 'Required backend failed to attach';
const BACKEND_YIELDED_METRO_STOP =
	'Required backend yielded to a name the app lists';

export type LaneSimulatorPort = {
	getState: () => SimulatorState;
	refresh: () => Promise<SimulatorState>;
	runAction: (
		action: SimulatorAction,
		context?: Pick<SimulatorActionContext, 'assertLifecycleOwnership'>
	) => SimulatorActionReceipt;
	cancelJob: (jobId: string) => boolean;
	subscribe: (listener: (state: SimulatorState) => void) => () => void;
};

/**
 * The slice of the SimSlim service a lane may drive. It is the same entry
 * point the Simulator panel and recipes use, so every gate in `runAction`
 * (experimental setting, compatibility tuple, signed-helper authorization)
 * applies to a lane exactly as it does to a click in the panel.
 */
export type LaneSlimmingPort = {
	getState: () => SlimmingState;
	refresh: () => Promise<SlimmingState>;
	runAction: (
		action: SlimmingAction,
		mutationLease?: SimulatorMutationLease
	) => SlimmingActionReceipt;
	cancelJob: (jobId: string) => boolean;
	subscribe: (listener: (state: SlimmingState) => void) => () => void;
};

/**
 * A worktree's local backend as a lane sees it: the Supabase service in
 * main. `ensureForLane` answers with a summary instead of rejecting over a
 * backend problem, and adds `lateAttach` (which never rejects) when the
 * backend is still starting. `detachLane` drops the lane's hold without
 * waiting for anything to stop, and `yieldLane` does for a lane whose app
 * lists a name the backend sets. `defaultPolicy` is what a start that
 * names no backend gets in that environment.
 */
export type LaneBackendPort = {
	ensureForLane: (
		input: LaneBackendEnsureInput,
		signal?: AbortSignal
	) => Promise<LaneBackendEnsureResult>;
	detachLane: (laneId: string) => void;
	/**
	 * Drops the hold of a lane the lane service found takes a name the
	 * backend sets from its app, and keeps the backend from restoring it.
	 * A port without it is told through detachLane.
	 */
	yieldLane?: (laneId: string) => void;
	defaultPolicy: (environmentId: string) => 'auto' | 'off';
	/**
	 * The app variables the backend may set on a lane (the policy's mapped
	 * names), or none where it never serves one. The Metro preflight of a
	 * `required` lane refuses an app's declared name among them before a
	 * Simulator boots.
	 */
	appEnvNames?: () => readonly string[];
	/** The worktree's Supabase project for the start form, when known. */
	describeWorktree?: (worktreePath: string) => LaneWorktreeSupabase | undefined;
	/** Cached health projection only: no probes or recursive state assembly. */
	describeSummary?: (previous: LaneBackendSummary) => LaneBackendSummary;
};

/**
 * Whether `requester` (an agent, or the operator when undefined) may drive
 * the Simulator: the agent service's answer, the one the router asks.
 */
export type LaneDeviceAccessPort = (
	simulatorUdid: string,
	requester: Pick<LaneAgent, 'kind' | 'sessionId'> | undefined
) => DeviceAccessDecision;

/** Where the user's Simulator order is kept; see `inPickOrder`. */
type LanePickOrderPort = {
	read: () => readonly string[];
	write: (udids: readonly string[]) => Promise<void>;
};

type LaneListener = (state: LaneState) => void;

type LaneStartInput = Extract<LaneOperation, { kind: 'lane.start' }>;

type BackendEnv = Readonly<Record<string, string>>;

/**
 * What main knows about one lane's local backend. In memory only: lanes.json
 * never holds its values. A desktop restart rebuilds it from the backend
 * port and compares the durable Metro environment hash before reusing values.
 */
type LaneBackendRecord = {
	policy: LaneBackendPolicy;
	/** The port's latest answer, as the lane wire allows it. */
	summary: LaneBackendSummary;
	/** What the lane's current Metro was spawned with; never stored or echoed. */
	env?: BackendEnv | undefined;
	/**
	 * New with every answer, and never taken again, not even by the lane's
	 * next record once a release forgot this one: an older late attach
	 * knows it lost.
	 */
	generation: number;
	/** A dev-client launch held back until the backend is ready. */
	deferredLaunch: boolean;
	/**
	 * The held-back launch was asked to restart the app, which it does when
	 * it opens. Never set without `deferredLaunch`: it goes with that launch.
	 */
	deferredRestart: boolean;
	metro?: 'restarted' | 'unchanged' | 'needs-restart' | undefined;
	/** The lane's own word on its backend, such as a restart that failed. */
	note?: string | undefined;
	/**
	 * Set when a refused ask let go of the lane, which then holds no stack:
	 * a Metro restart holds none for it (#restartMetroNow). Its next lane up
	 * that goes through (#runningPolicy) ends it, with a record without it
	 * or, for `off`, none. An ask refused again lets go of the lane again,
	 * with a record and mark of its own; any other lane up that does not go
	 * through keeps this record.
	 */
	unheld?: true | undefined;
};

/** An ensure in flight; its answer never rejects. */
type PendingBackend = {
	laneId: string;
	policy: 'auto' | 'required';
	answer: Promise<LaneBackendEnsureResult>;
	/** The names the app listed in lane.envNames when the ensure began. */
	declared: Promise<readonly string[]>;
};

/** What a lane does with its backend once its Metro is due. */
type BackendDecision = {
	summary: LaneBackendSummary;
	/** Present when the backend serves the lane now: this Metro gets it. */
	env?: BackendEnv | undefined;
	/** Present while the backend is still starting; settles when it is not. */
	late?: Promise<LaneBackendLateAttach> | undefined;
};

/**
 * A `required` lane start refused over its backend; the receipt carries
 * why. `message` stands for the summary's words, for a refusal before boot.
 */
class LaneBackendError extends Error {
	readonly summary: LaneBackendSummary;

	constructor(summary: LaneBackendSummary, message?: string) {
		const state = summary.reason
			? `${summary.status} (${summary.reason})`
			: summary.status;
		super(
			message ??
				`This lane requires its local backend, which is ${state}.${summary.reasonText ? ` ${summary.reasonText}` : ''}`
		);
		this.summary = summary;
	}
}

/**
 * A launch, of the dev client or a deep link, that failed on a stored lane,
 * or a lane up that failed or was cancelled while resuming a stored lane,
 * with the failure's own message. The `lane.start`, `lane.provide-device`,
 * or `lane.launch` receipt then names the lane, so the caller can open that
 * lane again rather than start another.
 */
class LaneLaunchError extends Error {
	readonly laneId: string;

	constructor(laneId: string, cause: unknown) {
		super(cause instanceof Error ? cause.message : String(cause), { cause });
		this.laneId = laneId;
	}
}

/**
 * A Simulator job that did not complete, with its own message and what its
 * best-effort steps warned of before it failed.
 */
class SimulatorJobError extends Error {
	readonly warnings: readonly string[];

	constructor(job: SimulatorJob) {
		super(job.message);
		this.warnings = job.warnings ?? [];
	}
}

/**
 * The lane up an agent runs to bring a lane back, Metro, backend and all, as
 * the CLI parses it: an operation is always its --operation flag.
 */
const LANE_UP = '`rndevtools lane --operation up --worktree <app directory>`';

/**
 * What quits the app of a lane that cannot terminate it, with what that
 * keeps: a shutdown and boot of the lane's Simulator, which the session that
 * holds the lane may run.
 */
function quitBySimulatorRestart(lane: Pick<Lane, 'simulatorUdid'>): string {
	return `\`rndevtools simulator --operation shutdown --udid ${lane.simulatorUdid}\`, then \`rndevtools simulator --operation boot --udid ${lane.simulatorUdid}\`, which keep the lane, its Metro and the Simulator's data`;
}

/**
 * A restart terminates the app by its bundle identifier, which a lane reads
 * from the worktree's .rndevtools.json lane.ios or app.json only when it
 * starts; without it nothing names the app. A lane that started without one
 * keeps having none, but its app still quits with its Simulator.
 */
function restartWithoutBundleIdentifier(
	lane?: Pick<Lane, 'id' | 'simulatorUdid'>
): Error {
	return new Error(
		lane
			? `A restart terminates the app by its bundle identifier, and lane ${lane.id} has none: neither the worktree's .rndevtools.json lane.ios nor its app.json named a bundle identifier when the lane started. To start the app fresh anyway, run ${quitBySimulatorRestart(lane)}, and then this without restart. Or set one, then replace the lane with \`rndevtools lane --operation down --lane-id ${lane.id}\` and ${LANE_UP}: a new lane's first dev-client launch restarts the app. Or ask the user to quit the app, and run this without restart.`
			: "A restart terminates the app by its bundle identifier, and neither the worktree's .rndevtools.json lane.ios nor its app.json names a bundle identifier. Set lane.ios in .rndevtools.json or ios.bundleIdentifier in app.json, or run this without restart."
	);
}

/** The longest message a device request carries. */
const MAX_DEVICE_REQUEST_MESSAGE_LENGTH = 4_096;

/**
 * What a device request says once the start it settled stored its lane and
 * then failed to launch it: the lane, that its launch failed and why, and
 * the retry a lane up that failed on that lane gets (laneRetryRecovery).
 * The cause gives way to the bound, so the retry is never cut off.
 */
function launchFailedMessage(
	lane: Lane,
	request: Pick<LaneDeviceRequest, 'launch' | 'restart'>,
	error: unknown,
	{ interrupted }: { interrupted: boolean }
): string {
	const cause = error instanceof LaneLaunchError ? error.cause : error;
	const retry = laneRetryRecovery(
		lane,
		{ operation: 'up', launch: request.launch, restart: request.restart },
		{
			interrupted,
			backendFailed:
				cause instanceof LaneBackendError &&
				cause.summary.policy === 'required',
		}
	);
	const head = `Started lane ${lane.id} on ${lane.simulatorUdid}, but its launch failed: `;
	return `${head}${boundText(
		safeErrorText(error),
		MAX_DEVICE_REQUEST_MESSAGE_LENGTH - head.length - retry.length - 1
	)} ${retry}`;
}

/**
 * A lane start either produces a lane or, when no Simulator was named and none
 * is free, a device request the user settles from the Lanes panel.
 */
export type LaneStartOutcome =
	| { lane: LaneView; deviceRequest?: undefined }
	| { lane?: undefined; deviceRequest: LaneDeviceRequest };

/**
 * What the lane's first dev-client launch says when it had no app to
 * terminate: a lane reads its bundle identifier from .rndevtools.json
 * lane.ios or app.json only when it starts.
 */
function firstLaunchUnnamed(lane: Pick<Lane, 'simulatorUdid'>): string {
	return `The lane's first launch did not restart the app: neither the worktree's .rndevtools.json lane.ios nor its app.json named a bundle identifier when the lane started, so nothing names the app to terminate. If a copy was already running, it stays registered as a debug target on the Metro it came from. To start it fresh, run ${quitBySimulatorRestart(lane)}, and launch the lane again; or set lane.ios in .rndevtools.json, or ios.bundleIdentifier in app.json, and replace the lane; or ask the user to quit the app.`;
}

/** Adds `warning` to what a receipt says, within the receipt's bounds. */
function warn(warnings: string[] | undefined, warning: string): void {
	if (warnings && warnings.length < MAX_RECEIPT_WARNINGS) {
		warnings.push(warning.slice(0, MAX_RECEIPT_WARNING_LENGTH));
	}
}

/** One line of redacted, bounded text the lane wire accepts as a reason. */
function backendReason(text: string): string {
	return sanitizeSupabaseDisplayText(
		redactDiagnosticText(text),
		MAX_BACKEND_REASON_LENGTH
	);
}

function backendSummary(
	policy: LaneBackendPolicy,
	status: LaneBackendSummary['status'],
	extra: Partial<LaneBackendSummary> = {}
): LaneBackendSummary {
	return { policy, status, appEnvNames: [], warnings: [], ...extra };
}

function failedBackend(
	policy: LaneBackendPolicy,
	text: string
): LaneBackendSummary {
	return backendSummary(policy, 'failed', {
		reason: 'failed',
		reasonText: backendReason(text),
	});
}

/** Compares two sets of backend variables, whatever their key order. */
function envFingerprint(env: BackendEnv | undefined): string {
	return createHash('sha256')
		.update(
			JSON.stringify(
				Object.entries(env ?? {}).sort(([left], [right]) =>
					left.localeCompare(right)
				)
			)
		)
		.digest('hex');
}

/** The backend's answer for a lane whose app lists a name it sets. */
function isYieldedSummary(summary: LaneBackendSummary): boolean {
	return summary.status === 'skipped' && summary.reason === 'dotenv-shadowed';
}

/** Unknown values may still be in a surviving Metro; a known empty hash is safe. */
function metroHasBackendEnv(
	lane: Lane,
	record: LaneBackendRecord | undefined
): boolean {
	if (record?.env !== undefined) return Object.keys(record.env).length > 0;
	if (lane.backendEnvHash !== undefined) {
		return lane.backendEnvHash !== envFingerprint(undefined);
	}
	return (record?.policy ?? lane.backendPolicy) !== 'off';
}

/** A request the user settled, which the agent that made it may still read. */
function isSettledRequest(request: LaneDeviceRequest): boolean {
	return request.status === 'fulfilled' || request.status === 'dismissed';
}

/** Whether `url` uses `scheme`, compared as URL schemes are: case-insensitively. */
function hasScheme(url: string, scheme: string): boolean {
	try {
		return new URL(url).protocol === `${scheme.toLowerCase()}:`;
	} catch {
		return false;
	}
}

/** Why a lane operation stopped once its caller's signal aborted. */
const OPERATION_CANCELLED = 'Lane operation cancelled.';
/** Why it stopped when that signal said its deadline passed. */
const OPERATION_TIMED_OUT = 'Lane operation timed out.';

/**
 * Whether `signal` aborted because its deadline passed: with a TimeoutError,
 * as AbortSignal.timeout() and the agent socket's own budget abort.
 */
function timedOut(signal: AbortSignal): boolean {
	return (
		signal.aborted &&
		(signal.reason as { name?: unknown } | undefined)?.name === 'TimeoutError'
	);
}

/** Resolves once `promise` settles either way; rejects if `signal` aborts first. */
function whenSettled(
	promise: Promise<unknown>,
	signal: AbortSignal
): Promise<void> {
	return new Promise((resolve, reject) => {
		const onAbort = () => reject(new Error(OPERATION_CANCELLED));
		if (signal.aborted) {
			onAbort();
			return;
		}
		signal.addEventListener('abort', onAbort, { once: true });
		const done = () => {
			signal.removeEventListener('abort', onAbort);
			resolve();
		};
		promise.then(done, done);
	});
}

/**
 * Waits `ms`, rejecting if `signal` aborts during the wait. A signal that is
 * already aborted does not cut the wait short; a caller that must stop checks
 * `aborted` itself.
 */
function sleep(ms: number, signal?: AbortSignal): Promise<void> {
	return wait(ms, undefined, {
		signal: signal?.aborted ? undefined : signal,
	}).catch(() => {
		throw new Error(OPERATION_CANCELLED);
	});
}

/**
 * Owns lane leases and the lifecycle around them: validate the worktree,
 * refuse to steal a device or port, boot the Simulator through the shared
 * mutation pipeline, optionally slim it, start a detached Metro, wait for it
 * to answer, and send the dev client a launch URL that points at exactly
 * that Metro. A lane's first dev-client launch, and any launch asked to
 * restart, terminates a copy of the app already running first, so the app
 * starts fresh instead of being re-pointed from another lane's Metro.
 *
 * Slimming rides along but never bypasses its gates. A lane start may name a
 * SimSlim profile; the desktop applies it before Metro starts, and the SimSlim
 * service checks the experimental setting, the device's compatibility tuple,
 * who holds the device (the lane's agent is the requester), and the helper's
 * signed-parent authorization. A refused slim is recorded as `skipped` with
 * the reason and the lane starts anyway, so an agent is never blocked on a
 * slim it cannot get.
 *
 * Concurrent starts never share a device or a port. Starts for one app
 * directory run one at a time, and a start holds an in-memory reservation of
 * its app directory, Simulator, and port from its first step until its lane
 * is stored, which other starts check alongside the stored lanes.
 *
 * A lane may get its worktree's local backend through the backend port. The
 * ensure runs while the Simulator boots and slims; Metro waits for it at most
 * LANE_BACKEND_DEFAULT_WAIT_MS more and then gets only the public values the
 * port maps (URL, publishable key). A backend that is late attaches later:
 * Metro starts without those names, the dev-client launch waits, and the
 * attach restarts Metro with them and launches. `auto` never fails a lane
 * over its backend. `required` fails the start before Metro spawns when the
 * backend cannot serve the lane, and stops the lane's Metro when a late
 * attach fails. One name has one owner: an app that lists a name the
 * backend sets in lane.envNames keeps it, so the backend gives the lane
 * nothing (laneBackendYieldedSummary) and a `required` start is refused
 * before its Simulator boots (#backendEnvNames). What the lane knows about
 * its backend lives in memory and on the wire only.
 */
export class LaneService {
	readonly #store: LaneStore;
	readonly #simulator: LaneSimulatorPort;
	readonly #slimming: LaneSlimmingPort | undefined;
	readonly #mutationCoordinator: SimulatorMutationCoordinatorPort | undefined;
	readonly #holds: (() => ReadonlyMap<string, DeviceHold>) | undefined;
	readonly #pickOrder: LanePickOrderPort | undefined;
	readonly #deviceAccess: LaneDeviceAccessPort | undefined;
	readonly #metro: MetroSupervisorPort;
	readonly #worktrees: WorktreeInspectorPort;
	readonly #environments: readonly LaneEnvironment[];
	readonly #maxWorkers: number;
	readonly #backends: LaneBackendPort | undefined;
	readonly #now: () => number;
	readonly #onMetroStop:
		| ((lane: Lane, reason: string) => Promise<void>)
		| undefined;
	readonly #listeners = new Set<LaneListener>();
	/** The worktrees' Supabase projects as last published. */
	#publishedBackendsKey = '';
	readonly #deviceRequests = new Map<string, LaneDeviceRequest>();
	readonly #reservations = new Set<LaneReservation>();
	/**
	 * The last start, Metro restart, or late attach queued for each app
	 * directory, settled or not.
	 */
	readonly #startsByApp = new Map<string, Promise<void>>();
	/**
	 * A stop owns its lane until signalling and durable removal settle; a
	 * second stop of the lane waits for it.
	 */
	readonly #stoppingLanes = new Map<string, Promise<void>>();
	/** PIDs spawned here or proven to belong to a surviving lease. */
	readonly #verifiedMetros = new Map<string, number>();
	/**
	 * When reconcile first saw each operator lane's Metro stopped, with the
	 * PID it saw stopped, by lane id. In memory only: after a desktop restart
	 * the hour starts again from the first pass.
	 */
	readonly #operatorMetroStoppedSince = new Map<
		string,
		{ pid: number | undefined; since: number }
	>();
	/** Why a lane's Metro could not be adopted or cleaned up, by the PID it concerns. */
	readonly #metroIdentityErrors = new Map<
		string,
		{ pid: number; message: string }
	>();
	/** Each lane's local backend, by lane id. */
	readonly #backendRecords = new Map<string, LaneBackendRecord>();
	/** The generation the latest backend record took (#recordBackend). */
	#backendGeneration = 0;
	/** Aborted by stop(): work the lanes do on their own ends with it. */
	readonly #lifecycle = new AbortController();
	/** Maintenance that has already committed to changing a durable lease. */
	readonly #maintenanceWrites = new Set<Promise<void>>();
	/**
	 * Metro spawns, cleanups of Metros no lane keeps, and stops of a required
	 * lane's Metro its backend failed, under way. A Metro whose spawn finishes
	 * as the lanes stop is cleaned up, and the app must not exit before that
	 * cleanup, or such a stop, has signalled it, SIGKILL and all.
	 */
	readonly #metroWork = new Set<Promise<unknown>>();
	#worktreeCache: LaneWorktree[] = [];
	#revision = 0;
	#updatedAt: number;
	#error: string | undefined;
	/** Why the last reconcile nobody awaited failed, until one succeeds. */
	#reconcileError: string | undefined;
	#reconcileTimer: NodeJS.Timeout | undefined;
	#refreshPromise: Promise<void> | undefined;
	#dirtyRefreshPromise: Promise<void> | undefined;
	readonly #dirtyCheckedAt = new WeakMap<LaneWorktree, number>();
	#logsPrunedAt: number | undefined;
	#stopped = false;

	constructor({
		store,
		simulator,
		slimming,
		mutationCoordinator,
		metro = metroSupervisor,
		worktrees = worktreeInspector,
		environments = DEFAULT_LANE_ENVIRONMENTS,
		metroMaxWorkers = 2,
		backends,
		holds,
		pickOrder,
		deviceAccess,
		onMetroStop,
		now = Date.now,
	}: {
		store: LaneStore;
		simulator: LaneSimulatorPort;
		/** Both must be given for a lane to slim; neither means "report only". */
		slimming?: LaneSlimmingPort;
		mutationCoordinator?: SimulatorMutationCoordinatorPort;
		metro?: MetroSupervisorPort;
		worktrees?: WorktreeInspectorPort;
		environments?: readonly LaneEnvironment[];
		metroMaxWorkers?: number;
		/**
		 * The worktree's own local backend. Without it a lane has none: `auto`
		 * is recorded as skipped and `required` is refused before boot. Its
		 * values reach only Metro's spawn env.
		 */
		backends?: LaneBackendPort;
		/**
		 * Who holds each Simulator, from the agent service. When set, reconcile
		 * releases a lane whose owning agent has been gone past the grace
		 * period, so devices return to the pool without anyone's cooperation.
		 */
		holds?: () => ReadonlyMap<string, DeviceHold>;
		/** Without it a lane picks in the default order and none can be saved. */
		pickOrder?: LanePickOrderPort;
		/**
		 * Who may drive a Simulator, from the agent service. When set, a lane
		 * up resumes the app's existing lane only for a requester its holder
		 * lets in, so one session's lane up never restarts another session's
		 * Metro or relaunches its dev client.
		 */
		deviceAccess?: LaneDeviceAccessPort;
		/** Persist an intentional stop before signalling Metro. Logging failure cannot prevent cleanup. */
		onMetroStop?: (lane: Lane, reason: string) => Promise<void>;
		now?: () => number;
	}) {
		this.#store = store;
		this.#simulator = simulator;
		this.#slimming = slimming;
		this.#mutationCoordinator = mutationCoordinator;
		this.#metro = metro;
		this.#worktrees = worktrees;
		this.#environments = environments;
		this.#maxWorkers = metroMaxWorkers;
		this.#backends = backends;
		this.#holds = holds;
		this.#pickOrder = pickOrder;
		this.#deviceAccess = deviceAccess;
		this.#onMetroStop = onMetroStop;
		this.#now = now;
		this.#updatedAt = now();
	}

	async start(): Promise<void> {
		await this.#store.start();
		await this.#reconcile();
		await this.refresh().catch(() => undefined);
		if (this.#stopped) return;
		// Ownership probes can take seconds. The window awaits start(), so
		// adopt surviving PIDs in the background, before any backend restore.
		// Until proven, reconcile leaves them starting and never opens an app.
		const adoptions = this.#store.lanes().map((lane) =>
			this.#serialize(
				laneAppDirectory(lane),
				this.#lifecycle.signal,
				async () => {
					if (!(await this.#verifyRecordedMetro(lane))) return;
					if (
						lane.backendPolicy === 'auto' ||
						lane.backendPolicy === 'required'
					) {
						await this.#restoreBackend(lane.id);
					}
				}
			)
		);
		void Promise.allSettled(adoptions).then(() =>
			this.#reconcileInBackground()
		);
		this.#reconcileTimer = setInterval(() => {
			void this.#reconcileInBackground();
		}, RECONCILE_INTERVAL_MS);
		this.#reconcileTimer.unref();
	}

	async stop(): Promise<void> {
		this.#stopped = true;
		this.#lifecycle.abort();
		if (this.#reconcileTimer) clearInterval(this.#reconcileTimer);
		// Probes can finish on their own. Wait only for maintenance that has
		// already started a write or an expired hold's release, and for every
		// lane stop under way: release --all answers before a slow Metro has
		// exited, and its stop must still finish that Metro off and drop the
		// lane. A stop's exit waits and the probes that prove the PID before
		// each signal have timeouts, which METRO_SHUTDOWN_GRACE_MS covers, but
		// the proof's file system calls have none (the app directory of a
		// worktree on a volume that stopped answering, say). So a stop still
		// running when the grace runs out is left behind: its lane stays in
		// lanes.json, and the next start reconciles it.
		await this.#settleBy(
			[...this.#maintenanceWrites, ...this.#stoppingLanes.values()],
			this.#now() + METRO_SHUTDOWN_GRACE_MS
		);
		// A Metro spawning now has no lane to keep it and is cleaned up once
		// its spawn returns; give that cleanup time to prove it, signal it and
		// kill it if it outlives SIGTERM, even with probes that run slow.
		await this.#drainMetroWork(this.#now() + METRO_SHUTDOWN_GRACE_MS);
		// Metro processes are detached on purpose; they keep serving the agents
		// that started them after the desktop app quits.
	}

	/** Waits for `work` to settle, until `deadline` on the injected clock. */
	async #settleBy(
		work: readonly Promise<unknown>[],
		deadline: number
	): Promise<void> {
		let settled = false;
		const all = Promise.allSettled(work).then(() => {
			settled = true;
		});
		while (!settled && this.#now() < deadline) {
			await Promise.race([all, sleep(CLOCK_POLL_INTERVAL_MS)]);
		}
	}

	/** Waits for Metro spawns and cleanups under way, until `deadline`. */
	async #drainMetroWork(deadline: number): Promise<void> {
		while (this.#metroWork.size > 0 && this.#now() < deadline) {
			await Promise.race([
				Promise.allSettled([...this.#metroWork]),
				sleep(CLOCK_POLL_INTERVAL_MS),
			]);
		}
	}

	#trackMetroWork<T>(work: Promise<T>): Promise<T> {
		this.#metroWork.add(work);
		const settled = () => {
			this.#metroWork.delete(work);
		};
		work.then(settled, settled);
		return work;
	}

	getState = (): LaneState => {
		const lanes = this.#store.lanes();
		const laneByWorktree = new Map(
			lanes.map((lane) => [lane.worktreePath, lane.id])
		);
		const error = [
			this.#error,
			this.#reconcileError,
			...[...this.#metroIdentityErrors.values()].map(({ message }) => message),
		]
			.filter(Boolean)
			.join('\n')
			.slice(0, 4_096);
		const pickOrder = this.#pickOrder?.read() ?? [];
		return laneStateSchema.parse({
			revision: this.#revision,
			updatedAt: this.#updatedAt,
			environments: this.#environments,
			lanes: lanes.map((lane) => this.#view(lane)),
			worktrees: this.#worktreeCache.map((worktree) => {
				const supabase = this.#describeWorktree(worktree.path);
				return {
					...worktree,
					...(laneByWorktree.has(worktree.path)
						? { laneId: laneByWorktree.get(worktree.path) }
						: {}),
					...(supabase ? { supabase } : {}),
				};
			}),
			repositories: this.#store.repositories(),
			deviceRequests: [...this.#deviceRequests.values()],
			...(pickOrder.length > 0 ? { pickOrder: [...pickOrder] } : {}),
			...(error ? { error } : {}),
		});
	};

	subscribe(listener: LaneListener): () => void {
		this.#listeners.add(listener);
		return () => this.#listeners.delete(listener);
	}

	/**
	 * Every lane that holds a Simulator, for the agent service: each stored
	 * lane, then each start that has reserved its device but not stored its
	 * lane yet (`starting`). Counting the starts is what keeps a claim off a
	 * device during its boot, rather than the lane overriding the claim once
	 * it is stored.
	 */
	holdingLanes(): {
		id: string;
		simulatorUdid: string;
		worktreePath: string;
		agent?: Pick<LaneAgent, 'kind' | 'sessionId'> | undefined;
		metro: Lane['metro'];
		startedAt: number;
		/** The latest stored sign of the lane's agent: its start or its own launch. */
		lastActivityAt: number;
		starting?: true;
	}[] {
		return [
			...this.#store.lanes().map((lane) => ({
				id: lane.id,
				simulatorUdid: lane.simulatorUdid,
				worktreePath: lane.worktreePath,
				agent: lane.agent,
				metro: lane.metro,
				startedAt: lane.startedAt,
				lastActivityAt: Math.max(lane.startedAt, lane.agent?.lastSeenAt ?? 0),
			})),
			...[...this.#reservations].flatMap(
				({ laneId, simulatorUdid, worktreePath, agent, startedAt }) =>
					laneId !== undefined &&
					simulatorUdid !== undefined &&
					worktreePath !== undefined &&
					startedAt !== undefined
						? [
								{
									id: laneId,
									simulatorUdid,
									worktreePath,
									agent,
									metro: 'starting' as const,
									startedAt,
									lastActivityAt: startedAt,
									starting: true as const,
								},
							]
						: []
			),
		];
	}

	/**
	 * Publish changed worktree configuration or attached backend health. A
	 * health downgrade stays until an explicit ensure applies current values.
	 */
	backendsChanged(): void {
		this.#refreshBackendSummaries();
		const key = this.#worktreeBackendsKey();
		if (key === this.#publishedBackendsKey) return;
		this.#touch();
	}

	#describeWorktree(worktreePath: string): LaneWorktreeSupabase | undefined {
		try {
			const described = this.#backends?.describeWorktree?.(worktreePath);
			return described &&
				laneWorktreeSupabaseSchema.safeParse(described).success
				? described
				: undefined;
		} catch {
			// The start form falls back to the Supabase state's own rows.
			return undefined;
		}
	}

	#worktreeBackendsKey(): string {
		return JSON.stringify({
			worktrees: this.#worktreeCache.map((worktree) => [
				worktree.path,
				this.#describeWorktree(worktree.path) ?? null,
			]),
			lanes: this.#store
				.lanes()
				.map((lane) => [lane.id, this.#view(lane).backend ?? null]),
		});
	}

	#describeBackend(record: LaneBackendRecord): LaneBackendSummary {
		if (!this.#backends?.describeSummary) return record.summary;
		try {
			const parsed = laneBackendSummarySchema.safeParse(
				this.#backends.describeSummary(record.summary)
			);
			if (parsed.success) return parsed.data;
		} catch {
			// An unavailable projector cannot keep an attached backend green.
		}
		return record.summary.status === 'ready' ||
			record.summary.status === 'shadowed'
			? {
					...failedBackend(
						record.policy,
						`Current backend health could not be read. Run ${LANE_UP} to recover this lane.`
					),
					...(record.summary.stackId
						? { stackId: record.summary.stackId }
						: {}),
				}
			: record.summary;
	}

	#refreshBackendSummaries(): void {
		for (const record of this.#backendRecords.values())
			record.summary = this.#describeBackend(record);
	}

	#assertRequiredBackendReady(lane: Lane): void {
		const record = this.#backendRecords.get(lane.id);
		if ((record?.policy ?? lane.backendPolicy) !== 'required') return;
		this.#refreshBackendSummaries();
		if (
			record?.summary.status !== 'ready' ||
			record.env === undefined ||
			record.metro === 'needs-restart'
		) {
			throw new LaneBackendError(
				record?.metro === 'needs-restart'
					? failedBackend(
							'required',
							record.note ??
								`Metro has not applied the current backend values. Run ${LANE_UP} to recover this lane.`
						)
					: (record?.summary ??
							backendSummary('required', 'failed', {
								reason: 'failed',
								reasonText: `Run ${LANE_UP} to recover this lane before launching.`,
							}))
			);
		}
	}

	/** Returns fresh checkout topology while display-only dirty flags update separately. */
	async refresh({ freshTopology = false } = {}): Promise<LaneState> {
		await this.#refreshTopology(freshTopology);
		void this.#refreshDirty().catch(() => undefined);
		return this.getState();
	}

	async #refreshTopology(fresh = false): Promise<void> {
		if (fresh && this.#refreshPromise) await this.#refreshPromise;
		if (!this.#refreshPromise) {
			this.#refreshPromise = this.#refreshWorktrees().finally(() => {
				this.#refreshPromise = undefined;
			});
		}
		return this.#refreshPromise;
	}

	#refreshDirty(fresh = false): Promise<void> {
		const previous = this.#dirtyRefreshPromise;
		if (previous && !fresh) return previous;
		const task = (async () => {
			await previous?.catch(() => undefined);
			await this.#hydrateDirty(fresh);
		})().finally(() => {
			if (this.#dirtyRefreshPromise === task) {
				this.#dirtyRefreshPromise = undefined;
			}
		});
		this.#dirtyRefreshPromise = task;
		return task;
	}

	async #hydrateDirty(fresh: boolean): Promise<void> {
		while (!this.#stopped) {
			const topology = this.#worktreeCache;
			const now = this.#now();
			const due = topology.filter(
				(worktree) =>
					fresh ||
					now - (this.#dirtyCheckedAt.get(worktree) ?? -Infinity) >=
						WORKTREE_DIRTY_TTL_MS
			);
			if (due.length === 0) return;
			const dirty = await this.#worktrees.readDirty(
				due.map((worktree) => worktree.path),
				this.#lifecycle.signal
			);
			if (this.#stopped) return;
			const current = new Set(this.#worktreeCache);
			const checkedAt = this.#now();
			let changed = false;
			for (const worktree of due) {
				// An entry is reused only while its checkout identity stays the same.
				if (!current.has(worktree)) continue;
				this.#dirtyCheckedAt.set(worktree, checkedAt);
				const next = dirty.get(worktree.path) ?? false;
				if (worktree.dirty === next) continue;
				worktree.dirty = next;
				changed = true;
			}
			if (changed) this.#touch();
			if (topology === this.#worktreeCache) return;
			// A newer listing can arrive while the flags are checked. Catch up
			// with its new entries on the same bounded worker batch.
			fresh = false;
		}
	}

	async runOperation(
		value: LaneOperation,
		signal: AbortSignal = new AbortController().signal
	): Promise<LaneOperationReceipt> {
		const operation = laneOperationSchema.parse(value);
		const base = { actionId: operation.actionId, kind: operation.kind };
		// What a launch could not do unasked, for the receipt to say.
		const warnings: string[] = [];
		const warned = () => (warnings.length > 0 ? { warnings } : {});
		try {
			if (this.#stopped) throw new Error('Lanes are shutting down.');
			switch (operation.kind) {
				case 'lane.start': {
					const outcome = await this.#startLane(operation, signal, {
						warnings,
					});
					return laneOperationReceiptSchema.parse({
						...base,
						completed: true,
						...outcome,
						...(outcome.lane?.backend ? { backend: outcome.lane.backend } : {}),
						...warned(),
						state: this.getState(),
					});
				}
				case 'lane.provide-device': {
					const outcome = await this.provideDevice(operation, signal, warnings);
					return laneOperationReceiptSchema.parse({
						...base,
						completed: true,
						...outcome,
						...(outcome.lane?.backend ? { backend: outcome.lane.backend } : {}),
						...warned(),
						state: this.getState(),
					});
				}
				case 'lane.launch': {
					const lane = await this.launchLane(
						operation.laneId,
						operation.url,
						operation.agent,
						signal,
						{ restart: operation.restart === true, wake: true, warnings }
					);
					return laneOperationReceiptSchema.parse({
						...base,
						completed: true,
						lane: this.#view(lane),
						...warned(),
						state: this.getState(),
					});
				}
				case 'lane.stop': {
					await this.stopLane(operation.laneId);
					return laneOperationReceiptSchema.parse({
						...base,
						completed: true,
						state: this.getState(),
					});
				}
				case 'lane.log': {
					const lane = this.#requireLane(operation.laneId);
					// The tail is raw Metro output, app console logs included, so it
					// leaves main redacted, and cut back to size because redaction
					// can lengthen it.
					const log = redactDiagnosticText(
						await this.#metro.readLogTail(lane.logPath, operation.maxCharacters)
					).slice(-operation.maxCharacters);
					return laneOperationReceiptSchema.parse({
						...base,
						completed: true,
						lane: this.#view(lane),
						log,
					});
				}
				case 'lane.refresh': {
					await this.#reconcile();
					// A pass that saved everything settles what a timed one reported.
					if (this.#reconcileError !== undefined) {
						this.#reconcileError = undefined;
						this.#touch();
					}
					await this.#refreshTopology(true);
					await this.#refreshDirty(true);
					return laneOperationReceiptSchema.parse({
						...base,
						completed: true,
						state: this.getState(),
					});
				}
				case 'lane.set-pick-order': {
					if (!this.#pickOrder) {
						throw new Error('This session cannot save a Simulator order.');
					}
					await this.#pickOrder.write(operation.simulatorUdids);
					this.#touch();
					return laneOperationReceiptSchema.parse({
						...base,
						completed: true,
						state: this.getState(),
					});
				}
				case 'lane.remove-repository': {
					await this.#store.removeRepository(operation.repositoryRoot);
					return laneOperationReceiptSchema.parse({
						...base,
						completed: true,
						state: await this.refresh({ freshTopology: true }),
					});
				}
				case 'lane.add-repository':
					throw new Error(
						'Repository selection must be resolved by the IPC layer before reaching the lane service.'
					);
			}
		} catch (error) {
			// A launch, or a lane up, that failed on a stored lane names the lane
			// as it is now. One that is stopping is about to go, and a retry on it
			// cannot work.
			const launch = error instanceof LaneLaunchError ? error : undefined;
			const lane =
				launch && !this.#stoppingLanes.has(launch.laneId)
					? this.#store.get(launch.laneId)
					: undefined;
			const cause = launch ? launch.cause : error;
			// A signal aborted at its deadline stopped this, not a cancel: the
			// agent socket's own budget, which every wait here hears as a cancel.
			const deadline = timedOut(signal);
			const text = safeErrorText(error);
			return laneOperationReceiptSchema.parse({
				...base,
				completed: false,
				...(deadline
					? { timedOut: true }
					: signal.aborted
						? { cancelled: true }
						: {}),
				error:
					deadline && text === OPERATION_CANCELLED ? OPERATION_TIMED_OUT : text,
				...(lane ? { lane: this.#view(lane) } : {}),
				...(cause instanceof LaneBackendError
					? { backend: cause.summary }
					: {}),
				...warned(),
			});
		}
	}

	async addRepository(root: string): Promise<LaneState> {
		const repositoryRoot = await this.#worktrees.repositoryRoot(
			root,
			this.#lifecycle.signal
		);
		await this.#store.addRepository(repositoryRoot);
		return this.refresh({ freshTopology: true });
	}

	/**
	 * Lane up is single-flight per app directory: a start for an app another
	 * start is still working on waits for that one to settle, then finds its
	 * lane (and resumes it) or its failure, so one app never gets two lanes.
	 * Starts for different apps run side by side and keep apart through their
	 * reservations. `held` is a reservation the caller took earlier (a device
	 * the user chose for a parked request), which this start takes over.
	 */
	async #startLane(
		input: LaneStartInput,
		signal: AbortSignal,
		{
			held,
			warnings,
		}: { held?: LaneReservation; warnings?: string[] | undefined } = {}
	): Promise<LaneStartOutcome> {
		// Whichever checkout contains it, the requested directory is the app
		// directory (the checkout itself, or the Expo app inside it), so it
		// keys the start before anything is looked up.
		const appDirectory = path.resolve(input.worktreePath);
		return this.#serialize(appDirectory, signal, async () => {
			const reservation = held ?? { appDirectory };
			this.#reservations.add(reservation);
			try {
				return await this.#startReserved(input, reservation, signal, warnings);
			} finally {
				this.#reservations.delete(reservation);
			}
		});
	}

	/**
	 * Runs `task` once everything queued before it for `appDirectory` has
	 * settled: starts, Metro restarts, and late attaches for one app never
	 * interleave. The next task for the app waits for this one and all
	 * before it, even when this one gives up waiting because `signal` fired.
	 */
	async #serialize<T>(
		appDirectory: string,
		signal: AbortSignal,
		task: () => Promise<T>
	): Promise<T> {
		const previous = this.#startsByApp.get(appDirectory);
		const run = (async () => {
			if (previous) await whenSettled(previous, signal);
			this.#assertOperationActive(signal);
			return task();
		})();
		const tail = Promise.allSettled([previous, run]).then(() => undefined);
		this.#startsByApp.set(appDirectory, tail);
		// A cancelled waiter can return before the operation ahead of it.
		void tail.then(() => {
			if (this.#startsByApp.get(appDirectory) === tail) {
				this.#startsByApp.delete(appDirectory);
			}
		});
		return run;
	}

	async #startReserved(
		input: LaneStartInput,
		reservation: LaneReservation,
		signal: AbortSignal,
		warnings?: string[]
	): Promise<LaneStartOutcome> {
		const requestedPath = path.resolve(input.worktreePath);
		const environment = this.#laneEnvironment(input.environment);

		// The agent passes wherever it is working. Resolve the checkout that
		// contains it: that is the lane's worktree, and the requested directory
		// (if deeper) is the Expo app inside a monorepo.
		const discoverySignal = AbortSignal.any([signal, this.#lifecycle.signal]);
		const repositoryRoot = await this.#worktrees.repositoryRoot(
			requestedPath,
			discoverySignal
		);
		const worktrees = await this.#worktrees.listWorktrees(
			repositoryRoot,
			discoverySignal
		);
		const worktree = worktrees
			.map((candidate) => ({
				...candidate,
				path: path.resolve(candidate.path),
			}))
			.filter(
				(candidate) =>
					requestedPath === candidate.path ||
					requestedPath.startsWith(`${candidate.path}${path.sep}`)
			)
			.sort((left, right) => right.path.length - left.path.length)[0];
		if (!worktree) {
			throw new Error(
				`${requestedPath} is not inside a worktree of ${repositoryRoot}.`
			);
		}
		const worktreePath = worktree.path;
		const appPath = requestedPath === worktreePath ? undefined : requestedPath;
		// Starting the lane that already exists for this app on this Simulator is
		// idempotent: agents retry `lane up` after an interruption, and a second
		// attempt should land them in the lane rather than at a conflict they
		// cannot resolve. A lane on another Simulator, or another app's lane on
		// this Simulator, is still a conflict.
		const candidateApp = laneAppDirectory({
			worktreePath,
			...(appPath ? { appPath } : {}),
		});
		// Without a named Simulator, the app's existing lane on any device is the
		// lane the agent means.
		const existing = this.#store
			.lanes()
			.find(
				(lane) =>
					laneAppDirectory(lane) === candidateApp &&
					(input.simulatorUdid === undefined ||
						lane.simulatorUdid.toUpperCase() ===
							input.simulatorUdid.toUpperCase())
			);
		if (existing) {
			// The router checks the named Simulator, or the device of the app's
			// existing lane, before anything starts. That lane may have been
			// created since by a start queued ahead of this one, possibly on
			// another session's device, so the check is made here too, in turn.
			const access = this.#deviceAccess?.(existing.simulatorUdid, input.agent);
			if (access && !access.allowed) throw new Error(access.reason);
			const resumed = await this.#resumeLane(
				existing,
				input,
				{ environment, branch: worktree.branch },
				reservation,
				signal,
				warnings
			);
			return { lane: this.#view(resumed) };
		}
		await this.#store.addRepository(repositoryRoot);
		// What no Simulator can change fails the start before one is picked,
		// so a start that cannot work never waits on the user for a device.
		const { identity, slimRequest, backendPolicy, declaredEnvNames } =
			await this.#checkNewLane(input, appPath ?? worktreePath, environment);
		this.#assertOperationActive(signal);

		// From the inventory to the reservation there is no await: the device
		// is picked, checked, and reserved before any other start can look.
		const inventory = await this.#simulator.refresh();
		const others = this.#otherReservations(reservation);
		const simulatorUdid =
			input.simulatorUdid ?? this.#pickFreeDevice(inventory.devices, others);
		if (!simulatorUdid) {
			return {
				deviceRequest: this.#parkDeviceRequest(input, {
					worktreePath,
					...(appPath ? { appPath } : {}),
					branch: worktree.branch,
					message: this.#noFreeDeviceReason(inventory.devices, others),
				}),
			};
		}
		const conflict = findLaneConflict(
			this.#store.lanes(),
			{
				worktreePath,
				...(appPath ? { appPath } : {}),
				simulatorUdid,
			},
			others
		);
		if (conflict) throw new Error(conflict);

		const device = inventory.devices.find(
			(candidate) =>
				candidate.udid.toUpperCase() === simulatorUdid.toUpperCase()
		);
		if (!device?.isAvailable) {
			throw new Error(
				'The Simulator is not available in the current inventory.'
			);
		}
		// The router checked a named device before this start began, and a
		// claim may have landed since. Checked again here, with nothing awaited
		// before the reservation, which from then on holds the device for this
		// start in the agent service's eyes (holdingLanes).
		this.#assertDeviceAccess(device.udid, input.agent);
		const id = this.#store.newLaneId();
		reservation.simulatorUdid = device.udid;
		reservation.laneId = id;
		reservation.worktreePath = worktreePath;
		reservation.startedAt = this.#now();
		if (input.agent) {
			reservation.agent = {
				kind: input.agent.kind,
				sessionId: input.agent.sessionId,
			};
		}

		const port = await allocateLanePort({
			environment,
			lanes: this.#store.lanes(),
			isPortFree: this.#metro.isPortFree,
			claim: (candidate) => this.#claimPort(reservation, candidate),
			...(input.preferredPort !== undefined
				? { preferredPort: input.preferredPort }
				: {}),
		});
		const logPath = this.#store.logPathFor(id);
		const startedAt = this.#now();
		const agent = this.#agentWithTimestamp(input.agent);
		const target = {
			id,
			worktreePath,
			...(appPath ? { appPath } : {}),
			branch: worktree.branch,
			simulatorUdid: device.udid,
			environment: environment.id,
			port,
		};

		// The backend starts now and comes up while the Simulator boots and
		// slims; nothing below waits for it until Metro is due.
		const pending = this.#beginBackend(
			target,
			backendPolicy,
			input.agent,
			declaredEnvNames
		);
		let lane: Lane | undefined;
		let decision: BackendDecision | undefined;
		let metroPid: number | undefined;
		try {
			// Boot first: a lane whose device cannot boot should not leave a
			// Metro running for nothing.
			if (device.state !== 'booted') {
				await this.#runSimulatorAction(
					{
						actionId: `lane-boot-${randomUUID()}`,
						kind: 'device.boot',
						udid: device.udid,
					},
					signal,
					warnings
				);
			}

			// Slim before Metro so the dev client's first launch lands on a device
			// that already has its services trimmed. Without approval the lane is
			// parked in needs-approval and everything else proceeds.
			let slim: LaneSlim | undefined;
			if (slimRequest) {
				slim = await this.#applySlim(
					device.udid,
					slimRequest,
					input.agent,
					signal
				);
			}

			// A `required` backend that cannot serve the lane fails it here,
			// before anything is spawned.
			decision = pending
				? await this.#decideBackend(pending, environment, signal)
				: undefined;
			lane = {
				...target,
				backendPolicy,
				backendEnvHash: envFingerprint(decision?.env),
				metro: 'starting',
				logPath,
				...(identity.bundleIdentifier
					? { bundleIdentifier: identity.bundleIdentifier }
					: {}),
				...(identity.scheme ? { scheme: identity.scheme } : {}),
				startedAt,
				...(agent ? { agent } : {}),
				...(slim ? { slim } : {}),
			};
			metroPid = await this.#spawnMetro(
				lane,
				environment,
				decision?.env,
				signal
			);
			lane = { ...lane, metroPid };
			if (decision) {
				// Recorded before the lane is stored, so its first broadcast says
				// where its backend stands.
				const record = this.#recordBackend(id, backendPolicy, decision.summary);
				record.env = decision.env;
				record.deferredLaunch = input.launch && decision.late !== undefined;
				// The first launch restarts the app anyway; one asked for stays
				// asked for, so a terminate that fails fails that launch.
				record.deferredRestart =
					record.deferredLaunch && input.restart === true;
			}
			// The reservation held the device for this start, but a claim that
			// got in anyway (as one can once an abandoned start's grace period
			// runs out) is never overridden: the start fails instead. Nothing is
			// awaited between this check and the store taking the lane.
			this.#assertDeviceAccess(device.udid, input.agent);
			await this.#store.upsert(lane);
		} catch (error) {
			// The lane never came to exist, so the backend lets go of it: now,
			// and again once the ensure settles in case it took the hold late.
			this.#releaseBackend(id);
			void pending?.answer.then(() => this.#releaseBackend(id));
			// Nor does its Metro have anyone to serve; left running it would
			// keep the port, and every retry would leave another.
			if (metroPid !== undefined && lane) {
				await this.#discardMetro({ ...lane, metroPid });
			}
			throw error;
		}
		// The stored lane holds the app, the device, and the port from here.
		this.#reservations.delete(reservation);
		// An explicit retry can bypass a pending request. Retire its card even
		// if launch fails, since cloning for this app would now orphan a device.
		for (const request of this.#deviceRequests.values()) {
			if (
				request.status === 'pending' &&
				laneAppDirectory(request) === candidateApp
			) {
				this.#updateDeviceRequest(request, {
					status: 'dismissed',
					message: `Lane ${lane.id} was created separately. Check its status before launching.`,
				});
			}
		}
		this.#touch();
		// The repository may be new to the store; make its worktrees visible
		// without waiting for the next explicit refresh.
		await this.refresh({ freshTopology: true }).catch(() => undefined);

		const record = this.#backendRecords.get(id);
		if (decision?.late && record) {
			this.#awaitLateAttach(lane, record.generation, decision.late);
		}
		if (input.launch && !record?.deferredLaunch) {
			lane = await this.launchLane(id, undefined, input.agent, signal, {
				restart: input.restart === true,
				warnings,
			});
		}
		return { lane: this.#view(lane) };
	}

	/** The lane environment `id` names; a start for any other fails. */
	#laneEnvironment(id: string): LaneEnvironment {
		const environment = this.#environments.find(
			(candidate) => candidate.id === id
		);
		if (!environment) throw new Error(`Unknown lane environment "${id}".`);
		return environment;
	}

	/**
	 * Refuses a new lane for `appDirectory` over what no Simulator changes,
	 * before one is picked, a device request parked, or a clone made: a
	 * restart its lane config cannot name the app for (a new lane's first launch
	 * restarts the app anyway, but one asked to must be able to), a SimSlim
	 * profile this build cannot apply, a backend this lane cannot have, and a
	 * desktop environment no Metro starts with. A typo fails at once instead
	 * of after a boot. Returns what the start goes on with.
	 */
	async #checkNewLane(
		input: LaneStartInput,
		appDirectory: string,
		environment: LaneEnvironment
	): Promise<{
		identity: WorktreeExpoIdentity;
		slimRequest: string | undefined;
		backendPolicy: LaneBackendPolicy;
		/** The app's lane.envNames, for the backend; none when it is off. */
		declaredEnvNames: readonly string[];
	}> {
		const identity = await this.#worktrees.readExpoIdentity(appDirectory);
		if (input.restart && input.launch && !identity.bundleIdentifier) {
			throw restartWithoutBundleIdentifier();
		}
		const slimRequest = input.slimProfileId
			? this.#slimRequest(input.slimProfileId)
			: undefined;
		const backendPolicy = this.#backendPolicy(input.backend, environment);
		await this.#checkMetroStart({
			worktreePath: appDirectory,
			...(environment.metroEnv ? { metroEnv: environment.metroEnv } : {}),
			...this.#backendEnvNames(backendPolicy),
		});
		const declaredEnvNames =
			backendPolicy === 'off' ? [] : await this.#declaredEnvNames(appDirectory);
		return { identity, slimRequest, backendPolicy, declaredEnvNames };
	}

	/**
	 * The Metro preflight of a lane start. A `required` lane whose app lists
	 * a name its backend sets is refused in the preflight's words, as the
	 * lane's backend refusal: the receipt carries the yield, so whoever
	 * asked is told that keeping the app's value or using the backend is the
	 * user's call.
	 */
	async #checkMetroStart(
		input: Parameters<MetroSupervisorPort['checkStart']>[0]
	): Promise<void> {
		try {
			await this.#metro.checkStart(input);
		} catch (error) {
			if (error instanceof BackendOwnedNameError) {
				throw new LaneBackendError(
					laneBackendYieldedSummary('required', error.envNames),
					error.message
				);
			}
			throw error;
		}
	}

	/**
	 * The names a `required` lane's backend may set, for the Metro preflight
	 * to refuse among the app's declared names: none for `auto`, whose
	 * backend yields to them, for `off`, or for a backend that cannot say.
	 * The spawn checks the values the lane is actually given either way.
	 */
	#backendEnvNames(policy: LaneBackendPolicy): {
		backendEnvNames?: readonly string[];
	} {
		if (policy !== 'required') return {};
		let names: readonly string[] = [];
		try {
			names = this.#backends?.appEnvNames?.() ?? [];
		} catch {
			// A backend that cannot say leaves the spawn to find out.
		}
		return names.length > 0 ? { backendEnvNames: [...names] } : {};
	}

	/**
	 * The names the app lists in lane.envNames now, or none when the file
	 * cannot say: the Metro start reports a file it cannot use.
	 */
	async #declaredEnvNames(appDirectory: string): Promise<readonly string[]> {
		try {
			return (await readWorktreeLaneConfig(appDirectory)).envNames ?? [];
		} catch {
			return [];
		}
	}

	/** Refuses a device someone other than `agent` holds (see LaneDeviceAccessPort). */
	#assertDeviceAccess(
		simulatorUdid: string,
		agent: Pick<LaneAgent, 'kind' | 'sessionId'> | undefined
	): void {
		const access = this.#deviceAccess?.(simulatorUdid, agent);
		if (access && !access.allowed) throw new Error(access.reason);
	}

	/**
	 * Stops the Metro a start spawned for a lane that never came to be. The
	 * stop proves the PID is that Metro first and otherwise leaves it alone.
	 * Only successful cleanup removes its lease. A refused cleanup keeps a
	 * durable recovery record so the child is never silently forgotten.
	 */
	async #discardMetro(lane: Lane): Promise<void> {
		await this.#cleanupUncommittedMetro(lane);
		if (this.#store.get(lane.id)?.metroPid === lane.metroPid) {
			await this.#store.remove(lane.id).catch(() => undefined);
		}
	}

	/** Keep a recoverable lease when identity-verified cleanup is refused. */
	#cleanupUncommittedMetro(
		lane: Lane,
		reason = 'Uncommitted Metro cleanup'
	): Promise<void> {
		return this.#trackMetroWork(this.#cleanupUncommittedMetroNow(lane, reason));
	}

	async #cleanupUncommittedMetroNow(lane: Lane, reason: string): Promise<void> {
		const pid = lane.metroPid;
		if (pid === undefined) return;
		this.#unverifyMetro(lane.id, pid);
		await this.#recordMetroStop(lane, reason);
		// The wait and the proven SIGKILL a lane stop uses: a Metro no lane
		// keeps that outlived its SIGTERM would hold its port with nothing left
		// to stop it.
		let failure: unknown;
		try {
			if (await this.#stopMetroUntilGone(lane, pid)) return;
			failure = new Error('It did not exit after SIGTERM and SIGKILL.');
		} catch (error) {
			failure = error;
		}
		const message = `${reason} failed for Metro ${pid} on port ${lane.port}: ${safeErrorText(failure)} The lane was retained so cleanup can be retried.`;
		this.#metroIdentityErrors.set(lane.id, { pid, message });
		try {
			await this.#store.upsert({ ...lane, metro: 'starting' });
		} catch (persistError) {
			throw new Error(
				`${message} Its recovery lease could not be saved: ${safeErrorText(persistError)}`,
				{ cause: failure }
			);
		}
		this.#touch();
		throw new Error(message, { cause: failure });
	}

	/**
	 * The free Simulator a lane gets when the agent named none: nobody's lane,
	 * no other start's reservation, nobody's live claim, available in the
	 * inventory. Another app's embedded viewer can own a booted or booting
	 * device without an RN Devtools hold. Only an explicit UDID or an existing
	 * lane can select one. The first in the user's pick order wins.
	 */
	#pickFreeDevice(
		devices: readonly SimulatorDevice[],
		others: readonly LaneReservation[]
	): string | undefined {
		const laneUdids = this.#takenUdids(others);
		const holds = this.#holds?.() ?? new Map<string, DeviceHold>();
		const candidates = devices.filter(
			(device) =>
				device.isAvailable &&
				device.state === 'shutdown' &&
				!laneUdids.has(device.udid.toUpperCase())
		);
		const free = new Set(
			freeDevices(
				candidates.map((device) => device.udid),
				holds,
				this.#now()
			).map((udid) => udid.toUpperCase())
		);
		return inPickOrder(
			candidates.filter((device) => free.has(device.udid.toUpperCase())),
			this.#pickOrder?.read()
		)[0]?.udid;
	}

	#noFreeDeviceReason(
		devices: readonly SimulatorDevice[],
		others: readonly LaneReservation[]
	): string {
		const available = devices.filter((device) => device.isAvailable);
		if (available.length === 0) {
			return 'No Simulator is available in the current inventory.';
		}
		// A device another start is taking counts as its lane's already.
		const laneUdids = this.#takenUdids(others);
		const holds = this.#holds?.();
		let byLanes = 0;
		let bySessions = 0;
		let running = 0;
		for (const device of available) {
			const udid = device.udid.toUpperCase();
			if (laneUdids.has(udid)) byLanes += 1;
			else if (holds?.get(udid)) bySessions += 1;
			else if (device.state !== 'shutdown') running += 1;
		}
		if (running) {
			return `No free shut-down Simulator. ${running} may be in use outside RN Devtools. To share an intended device, select it in Lanes or pass its exact --udid. The first launch can restart the app.`;
		}
		return `All ${available.length} available Simulators are in use: ${byLanes} by lanes, ${bySessions} claimed by other sessions.`;
	}

	#otherReservations(reservation: LaneReservation): LaneReservation[] {
		return [...this.#reservations].filter((other) => other !== reservation);
	}

	/** Upper-cased UDIDs a stored lane or another in-flight start has. */
	#takenUdids(others: readonly LaneReservation[]): Set<string> {
		return new Set([
			...this.#store.lanes().map((lane) => lane.simulatorUdid.toUpperCase()),
			...others.flatMap((other) =>
				other.simulatorUdid ? [other.simulatorUdid.toUpperCase()] : []
			),
		]);
	}

	/**
	 * Who already has `port`: a live lane other than `laneId`, or another
	 * in-flight start that claimed it. A stopped lane's port is free again.
	 */
	#portHolder(
		reservation: LaneReservation,
		port: number,
		laneId?: string
	): string | undefined {
		const lane = this.#store
			.lanes()
			.find(
				(candidate) =>
					candidate.id !== laneId &&
					candidate.metro !== 'stopped' &&
					candidate.port === port
			);
		if (lane) return `lane ${lane.id}`;
		for (const other of this.#reservations) {
			if (other !== reservation && other.port === port) {
				return `a lane starting for ${other.appDirectory}`;
			}
		}
		return undefined;
	}

	/**
	 * Takes `port` for `reservation` unless someone already has it. The check
	 * and the claim are one synchronous step, so no other start can slip in
	 * between them.
	 */
	#claimPort(reservation: LaneReservation, port: number): boolean {
		if (this.#portHolder(reservation, port)) return false;
		reservation.port = port;
		return true;
	}

	/**
	 * Records a start that is waiting on a Simulator. One request per app
	 * directory: a retry replaces its predecessor instead of stacking cards.
	 * Lane state lists at most MAX_DEVICE_REQUESTS, so a new request takes the
	 * place of the oldest settled one, and with every listed request still
	 * open the start is refused instead of parked.
	 */
	#parkDeviceRequest(
		input: LaneStartInput,
		resolved: {
			worktreePath: string;
			appPath?: string;
			branch: string;
			message: string;
		}
	): LaneDeviceRequest {
		const appDirectory = laneAppDirectory(resolved);
		for (const [id, request] of this.#deviceRequests) {
			if (
				laneAppDirectory(request) === appDirectory &&
				request.status !== 'starting'
			) {
				this.#deviceRequests.delete(id);
			}
		}
		if (!this.#makeDeviceRequestRoom()) {
			throw new Error(
				`${MAX_DEVICE_REQUESTS} lane starts are already waiting on the user for a Simulator, so this one was not added. ${resolved.message} Ask the user to settle or dismiss the waiting requests in RN Devtools, then run ${LANE_UP} again.`
			);
		}
		const now = this.#now();
		const request: LaneDeviceRequest = {
			id: `device-request-${randomUUID()}`,
			status: 'pending',
			requestedAt: now,
			updatedAt: now,
			message: resolved.message,
			worktreePath: resolved.worktreePath,
			...(resolved.appPath ? { appPath: resolved.appPath } : {}),
			branch: resolved.branch,
			environment: input.environment,
			...(input.preferredPort !== undefined
				? { preferredPort: input.preferredPort }
				: {}),
			launch: input.launch,
			...(input.restart ? { restart: true } : {}),
			...(input.slimProfileId ? { slimProfileId: input.slimProfileId } : {}),
			...(input.backend ? { backend: input.backend } : {}),
			...(input.agent ? { agent: input.agent } : {}),
		};
		this.#deviceRequests.set(request.id, request);
		this.#touch();
		return request;
	}

	/**
	 * Drops the oldest settled device requests until one more fits; false
	 * when every listed request is still waiting or starting.
	 */
	#makeDeviceRequestRoom(): boolean {
		while (this.#deviceRequests.size >= MAX_DEVICE_REQUESTS) {
			const oldest = [...this.#deviceRequests.values()]
				.filter(isSettledRequest)
				.sort((left, right) => left.updatedAt - right.updatedAt)[0];
			if (!oldest) return false;
			this.#deviceRequests.delete(oldest.id);
		}
		return true;
	}

	#updateDeviceRequest(
		request: LaneDeviceRequest,
		patch: Partial<Pick<LaneDeviceRequest, 'status' | 'message' | 'laneId'>>
	): LaneDeviceRequest {
		const next = { ...request, ...patch, updatedAt: this.#now() };
		this.#deviceRequests.set(next.id, next);
		this.#touch();
		return next;
	}

	/**
	 * Settles a device request from the Lanes panel. `use` starts the lane on
	 * the chosen Simulator; `clone` first clones it (the signed helper's clone
	 * path, the same one the Simulator panel uses) and starts on the copy. A
	 * start that fails before its lane is stored leaves the request pending
	 * with the reason, so the user can pick again and the agent keeps seeing
	 * an open request. One that stored its lane and then failed to launch it
	 * fulfils the request with that lane and says why.
	 */
	async provideDevice(
		input: Extract<LaneOperation, { kind: 'lane.provide-device' }>,
		signal: AbortSignal,
		warnings?: string[]
	): Promise<LaneStartOutcome> {
		const request = this.#deviceRequests.get(input.requestId);
		if (!request) {
			throw new Error(`Device request ${input.requestId} does not exist.`);
		}
		if (request.status !== 'pending') {
			throw new Error(
				`Device request ${input.requestId} is ${request.status}.`
			);
		}
		if (input.decision === 'dismiss') {
			return {
				deviceRequest: this.#updateDeviceRequest(request, {
					status: 'dismissed',
					message: 'Dismissed by the operator.',
				}),
			};
		}
		if (!input.simulatorUdid) {
			throw new Error(
				`Choosing to ${input.decision} a Simulator needs its UDID.`
			);
		}
		let current = this.#updateDeviceRequest(request, {
			status: 'starting',
			message:
				input.decision === 'clone'
					? 'Cloning the Simulator…'
					: 'Starting the lane…',
		});
		const start: Omit<LaneStartInput, 'simulatorUdid'> = {
			actionId: input.actionId,
			kind: 'lane.start',
			worktreePath: current.appPath ?? current.worktreePath,
			environment: current.environment,
			launch: current.launch,
			...(current.restart ? { restart: true } : {}),
			...(current.preferredPort !== undefined
				? { preferredPort: current.preferredPort }
				: {}),
			...(current.slimProfileId
				? { slimProfileId: current.slimProfileId }
				: {}),
			...(current.backend ? { backend: current.backend } : {}),
			...(current.agent ? { agent: current.agent } : {}),
		};
		// Hold the device the user chose from this moment (a clone from the
		// moment it exists), so a lane up that picks its own device cannot take
		// it while the clone or the start is still running.
		const reservation: LaneReservation = {
			appDirectory: laneAppDirectory(request),
			...(input.decision === 'use'
				? { simulatorUdid: input.simulatorUdid }
				: {}),
		};
		this.#reservations.add(reservation);
		try {
			// A clone is a new Simulator that stays, so a lane that cannot start
			// on it is refused before it is made, as often as the user picks it.
			// A clone never holds the app's lane, so the start makes a new one.
			if (input.decision === 'clone') {
				await this.#checkNewLane(
					start,
					laneAppDirectory(current),
					this.#laneEnvironment(current.environment)
				);
			}
			const simulatorUdid =
				input.decision === 'clone'
					? await this.#cloneDevice(
							input.simulatorUdid,
							request.branch,
							reservation,
							signal
						)
					: input.simulatorUdid;
			const outcome = await this.#startLane(
				{ ...start, simulatorUdid },
				signal,
				{ held: reservation, warnings }
			);
			if (!outcome.lane) {
				throw new Error('The lane did not start on the chosen Simulator.');
			}
			current = this.#updateDeviceRequest(current, {
				status: 'fulfilled',
				message: `Started on ${simulatorUdid}.`,
				laneId: outcome.lane.id,
			});
			return { lane: outcome.lane };
		} catch (error) {
			// A start that stored its lane before its launch failed settled the
			// request with that lane: the agent polling for it finds its lane,
			// and nobody starts a second one on another device or clone. Its
			// message says the launch failed, and gives the retry a lane up that
			// failed on that lane would.
			const stored =
				error instanceof LaneLaunchError &&
				!this.#stoppingLanes.has(error.laneId)
					? this.#store.get(error.laneId)
					: undefined;
			this.#updateDeviceRequest(
				current,
				stored
					? {
							status: 'fulfilled',
							laneId: stored.id,
							message: launchFailedMessage(stored, current, error, {
								interrupted: signal.aborted,
							}),
						}
					: { status: 'pending', message: safeErrorText(error) }
			);
			throw error;
		} finally {
			this.#reservations.delete(reservation);
		}
	}

	/**
	 * Clones a Simulator for a lane and returns the copy's UDID, reserving it
	 * for the lane the moment it shows up in the inventory.
	 */
	async #cloneDevice(
		sourceUdid: string,
		branch: string,
		reservation: LaneReservation,
		signal: AbortSignal
	): Promise<string> {
		const before = this.#simulator.getState().devices;
		const source = before.find(
			(device) => device.udid.toUpperCase() === sourceUdid.toUpperCase()
		);
		if (!source) {
			throw new Error(
				'The Simulator to clone is not in the current inventory.'
			);
		}
		const taken = new Set(before.map((device) => device.name));
		const base = `${source.name} · ${branch}`.slice(0, 100);
		let name = base;
		for (let n = 2; taken.has(name); n += 1) name = `${base} ${n}`;
		await this.#runSimulatorAction(
			{
				actionId: `lane-clone-${randomUUID()}`,
				kind: 'device.clone',
				udid: source.udid,
				name,
			},
			signal
		);
		const clone = (await this.#simulator.refresh()).devices.find(
			(device) =>
				device.name === name &&
				!before.some((known) => known.udid === device.udid)
		);
		if (!clone) {
			throw new Error(`The clone "${name}" did not appear in the inventory.`);
		}
		reservation.simulatorUdid = clone.udid;
		return clone.udid;
	}

	/**
	 * Brings an existing lane back to running for a repeated `lane up`: if its
	 * Metro is gone, start a fresh one on the lane's own port; then launch the
	 * dev client when asked, terminating the app first when the start asked
	 * for a restart. The lane keeps its id, port, and log.
	 *
	 * The backend is asked again each time, for the worktree's branch as it is
	 * now. A Metro that is gone respawns with whatever the backend serves
	 * within the wait. A running one restarts only when the backend's values
	 * changed (its API URL moved, say) or when what it was spawned with is
	 * unknown, as after a desktop restart. A backend still starting attaches
	 * late, and the launch waits for it unless Metro already has values; a
	 * restart waits with it.
	 */
	async #resumeLane(
		existing: Lane,
		input: Extract<LaneOperation, { kind: 'lane.start' }>,
		worktree: { environment: LaneEnvironment; branch: string },
		reservation: LaneReservation,
		signal: AbortSignal,
		warnings?: string[]
	): Promise<Lane> {
		this.#requireLane(existing.id);
		// A restart terminates the app the lane started with; a lane that has
		// none to name refuses it before anything boots or respawns.
		const restart = input.launch && input.restart === true;
		if (restart && !existing.bundleIdentifier) {
			throw restartWithoutBundleIdentifier(existing);
		}
		// Past the lane lookup and the restart check the lane exists, so
		// whatever stops this lane up names it: a boot, a slim, a backend or a
		// Metro that failed or was cancelled, as much as its launch.
		try {
			return await this.#resumeLaneNow(
				existing,
				input,
				worktree,
				reservation,
				restart,
				signal,
				warnings
			);
		} catch (error) {
			throw error instanceof LaneLaunchError
				? error
				: new LaneLaunchError(existing.id, error);
		}
	}

	/** Never terminate or re-open a previous app after a worktree changes variant. */
	async #checkStoredIdentity(lane: Lane): Promise<void> {
		const identity = await this.#worktrees.readExpoIdentity(
			laneAppDirectory(lane)
		);
		if (
			(lane.bundleIdentifier &&
				identity.bundleIdentifier !== lane.bundleIdentifier) ||
			(lane.scheme &&
				identity.scheme?.toLowerCase() !== lane.scheme.toLowerCase())
		) {
			throw new Error(
				`The worktree's iOS identity changed since lane ${lane.id} started. Check .rndevtools.json and the Expo build settings. To use the new identity, stop your lane with \`rndevtools lane --operation down --lane-id ${lane.id}\` and run \`${laneUpCommand(lane)} --udid ${lane.simulatorUdid}\`.`
			);
		}
	}

	async #resumeLaneNow(
		existing: Lane,
		input: Extract<LaneOperation, { kind: 'lane.start' }>,
		{ environment, branch }: { environment: LaneEnvironment; branch: string },
		reservation: LaneReservation,
		restart: boolean,
		signal: AbortSignal,
		warnings: string[] | undefined
	): Promise<Lane> {
		reservation.simulatorUdid = existing.simulatorUdid;
		reservation.worktreePath = existing.worktreePath;
		await this.#checkStoredIdentity(existing);
		this.#assertOperationActive(signal);
		this.#requireLane(existing.id);
		let lane = existing;
		// Retrying an existing lane must validate and honor --slim too.
		const slimRequest = input.slimProfileId
			? this.#slimRequest(input.slimProfileId)
			: undefined;
		// Only the lane's own Metro counts as alive: a packager answering on the
		// port may be another worktree's, which is no reason to skip a respawn.
		await this.#verifyRecordedMetro(lane, { fresh: true });
		this.#requireLane(lane.id);
		const metroAlive = this.#isMetroRunning(lane);
		if (metroAlive) reservation.port = lane.port;
		const startPolicy = this.#backendPolicy(
			input.backend ??
				this.#backendRecords.get(lane.id)?.policy ??
				lane.backendPolicy,
			environment
		);
		if (!metroAlive) {
			// A stopped lane's port reads as free to other starts. Claim it before
			// the first await, and never take it back from a lane that got it
			// meanwhile.
			const holder = this.#portHolder(reservation, lane.port, lane.id);
			if (holder) {
				throw new Error(
					`Port ${lane.port} now belongs to ${holder}. Stop lane ${lane.id} and start it again to lease a new port.`
				);
			}
			reservation.port = lane.port;
			// As for a new lane, a Metro the desktop's environment would refuse
			// fails the lane up before its Simulator boots or its backend starts.
			await this.#checkMetroStart({
				worktreePath: laneAppDirectory(lane),
				...(environment.metroEnv ? { metroEnv: environment.metroEnv } : {}),
				...this.#backendEnvNames(startPolicy),
			});
			// A separate simulator tool can have taken a dead Metro's port
			// without a lane reservation. Catch that before boot or backend work.
			await this.#checkMetroPort(lane);
			this.#assertOperationActive(signal);
			this.#requireLane(lane.id);
		} else {
			// A running Metro needs no preflight, but a `required` lane whose app
			// lists a name its backend sets is refused before the Simulator
			// boots all the same, in the preflight's words.
			const { backendEnvNames } = this.#backendEnvNames(startPolicy);
			if (backendEnvNames) {
				const declared = await this.#declaredEnvNames(laneAppDirectory(lane));
				this.#assertOperationActive(signal);
				const current = this.#requireLane(lane.id);
				const owned = declared.filter((name) => backendEnvNames.includes(name));
				if (owned.length > 0) {
					await this.#stopYieldedRequiredMetro(
						current,
						laneBackendYieldedSummary('required', owned)
					);
					throw new LaneBackendError(
						laneBackendYieldedSummary('required', owned),
						backendOwnedNameProblem(owned)
					);
				}
			}
		}
		const inventory = await this.#simulator.refresh();
		const device = inventory.devices.find(
			(candidate) => candidate.udid === lane.simulatorUdid
		);
		if (!device?.isAvailable)
			throw new Error(
				'The Simulator is not available in the current inventory.'
			);
		if (device.state !== 'booted') {
			await this.#runSimulatorAction(
				{
					actionId: `lane-boot-${randomUUID()}`,
					kind: 'device.boot',
					udid: lane.simulatorUdid,
				},
				signal,
				warnings
			);
		}
		if (slimRequest) {
			const slim = await this.#applySlim(
				lane.simulatorUdid,
				slimRequest,
				input.agent,
				signal
			);
			const current = this.#store.get(lane.id);
			if (!current)
				throw new Error(
					`Lane ${lane.id} stopped while its Simulator was being slimmed.`
				);
			lane = { ...current, slim };
			await this.#store.upsert(lane);
			this.#touch();
		}
		const previous = this.#backendRecords.get(lane.id);
		const policy = this.#backendPolicy(
			input.backend ?? previous?.policy ?? lane.backendPolicy,
			environment
		);
		// A running Metro skips its start preflight. Re-read after any boot
		// or slim and fail before asking for a stack if we cannot establish
		// which variables belong to this app. Reuse this exact snapshot.
		const declared =
			policy === 'off'
				? []
				: ((await readWorktreeLaneConfig(laneAppDirectory(lane))).envNames ??
					[]);
		this.#assertOperationActive(signal);
		this.#requireLane(lane.id);
		const pending = this.#beginBackend(
			{ ...lane, branch },
			policy,
			lane.agent,
			declared
		);
		let decision: BackendDecision | undefined;
		try {
			decision = pending
				? await this.#decideBackend(pending, environment, signal)
				: undefined;
		} catch (error) {
			// A required backend that cannot serve the lane fails this lane up;
			// the lane itself keeps running as it was. But a lane that runs
			// `required` and whose app came to list a name the backend sets
			// after the check before boot read the names: its Metro stops, as
			// there.
			if (error instanceof LaneBackendError) {
				const current = this.#store.get(lane.id);
				// A lane stopped meanwhile stays stopped, by its own stop, as below.
				if (!current || this.#stoppingLanes.has(lane.id)) {
					this.#releaseBackend(lane.id);
					throw new Error(
						`Lane ${lane.id} stopped while its backend was being ensured.`
					);
				}
				const stopped =
					metroAlive &&
					isYieldedSummary(error.summary) &&
					(await this.#stopYieldedRequiredMetro(current, error.summary));
				if (!stopped) {
					const running = this.#runningPolicy(current);
					if (running === 'auto' || running === 'required') {
						this.#recordBackend(lane.id, policy, error.summary);
					} else {
						// A lane that runs off, or one stored before lanes kept a
						// policy, holds no stack, though one served the refused ask:
						// the port lets go of it, and the ask stays recorded without
						// that stack, so the lane goes on saying why it was refused
						// whatever becomes of the stack, until its next lane up that
						// goes through. A Metro restart the stack asked for meanwhile
						// leaves it as it is (#restartMetroNow).
						const {
							stackId: _stackId,
							apiUrl: _apiUrl,
							...unheld
						} = error.summary;
						const record = this.#recordBackend(lane.id, policy, unheld);
						record.unheld = true;
						this.#detachBackend(lane.id);
					}
					this.#touch();
				}
			} else if (pending) {
				// Any other error, such as a cancel or the deadline, ends this lane
				// up while the port may hold the lane for its ask: it does not go
				// through.
				this.#letGoOfUnansweredAsk(lane, pending);
			}
			throw error;
		}
		const current = this.#store.get(lane.id);
		if (!current || this.#stoppingLanes.has(lane.id)) {
			this.#releaseBackend(lane.id);
			throw new Error(
				`Lane ${lane.id} stopped while its backend was being ensured.`
			);
		}
		try {
			this.#assertOperationActive(signal);
		} catch (error) {
			// Cancelled once the answer came, before this lane up took it: it
			// does not go through either.
			if (pending) this.#letGoOfUnansweredAsk(lane, pending);
			throw error;
		}
		lane = current;
		// Whether the running Metro may have the backend's values, as the lane
		// was before this lane up.
		const metroHadValues = metroAlive && metroHasBackendEnv(lane, previous);
		if (!decision) {
			// Off: a running Metro that may have the backend's values restarts
			// without them, whether or not the lane has a record, and the
			// backend lets go of the lane only then, so a lane up that fails at
			// that restart keeps the lane's record, its hold and its policy.
			if (metroHadValues) {
				lane = await this.#respawnMetro(lane, environment, undefined, signal);
			}
			// The port may hold a lane that runs auto or required with no record
			// here, as one it attached at a desktop start whose Metro this
			// service could not prove its own.
			const running = this.#runningPolicy(lane);
			if (previous || running === 'auto' || running === 'required') {
				this.#releaseBackend(lane.id);
			}
		}
		const record = decision
			? this.#recordBackend(lane.id, policy, decision.summary)
			: undefined;
		// The lane up goes through: the lane runs the policy it asked for,
		// whatever fails from here (#runningPolicy).
		lane = { ...lane, backendPolicy: policy };
		// If this write fails, the lane up fails, but only after the yield's
		// Metro restart below, if one runs: the port has let go of the stack.
		let unstored: { error: unknown } | undefined;
		try {
			await this.#store.upsert(lane);
		} catch (error) {
			unstored = { error };
		}
		// The app came to list a name the backend sets: a running Metro that
		// has the backend's values restarts without them, as for off.
		if (record && isYieldedSummary(record.summary) && metroHadValues) {
			lane = await this.#respawnWithoutBackend(
				lane,
				environment,
				record,
				signal
			);
		}
		if (unstored) throw unstored.error;
		if (!metroAlive) {
			const metroPid = await this.#spawnMetro(
				lane,
				environment,
				decision?.env,
				signal
			);
			try {
				// A lane stopped while its Metro spawned stays stopped, and that
				// Metro, which no lane would ever stop, goes.
				if (!this.#store.get(lane.id) || this.#stoppingLanes.has(lane.id)) {
					throw new Error(
						`Lane ${lane.id} was stopped while its Metro started.`
					);
				}
				lane = {
					...lane,
					metroPid,
					metro: 'starting',
					backendEnvHash: envFingerprint(decision?.env),
					startedAt: this.#now(),
				};
				if (record) record.env = decision?.env;
				await this.#store.upsert(lane);
			} catch (error) {
				await this.#cleanupUncommittedMetro(
					{
						...lane,
						metroPid,
						backendEnvHash: envFingerprint(decision?.env),
						startedAt: this.#now(),
					},
					safeErrorText(error)
				);
				throw error;
			}
			this.#reservations.delete(reservation);
			this.#touch();
		} else if (record && decision?.env) {
			await this.#attachEnv(lane, environment, record, decision.env, signal);
			lane = this.#store.get(lane.id) ?? lane;
		}
		// A launch held back by an earlier start counts as asked for, and so
		// does the restart held back with it: from the lane's record, or from
		// the one that turning the backend off just let go of.
		const wantsLaunch = input.launch || previous?.deferredLaunch === true;
		const wantsRestart =
			restart || (record ?? previous)?.deferredRestart === true;
		if (record) {
			record.deferredLaunch =
				wantsLaunch && decision?.late !== undefined && record.env === undefined;
			// The restart goes with the launch: held back with it, or handed to
			// the launch below. Never one without the other, so a restart cannot
			// outlive its launch and land on some later relaunch.
			record.deferredRestart = record.deferredLaunch && wantsRestart;
			if (decision?.late) {
				this.#awaitLateAttach(lane, record.generation, decision.late);
			}
			this.#touch();
		}
		if (wantsLaunch && !record?.deferredLaunch) {
			lane = await this.launchLane(lane.id, undefined, input.agent, signal, {
				restart: wantsRestart,
				warnings,
			});
		}
		return lane;
	}

	/**
	 * Spawns a lane's Metro with its environment's metroEnv and the public
	 * values its backend serves.
	 */
	#spawnMetro(
		lane: Lane,
		environment: LaneEnvironment,
		backendEnv?: BackendEnv,
		signal: AbortSignal = this.#lifecycle.signal
	): Promise<number> {
		return this.#trackMetroWork(
			this.#spawnMetroNow(lane, environment, backendEnv, signal)
		);
	}

	async #spawnMetroNow(
		lane: Lane,
		environment: LaneEnvironment,
		backendEnv: BackendEnv | undefined,
		signal: AbortSignal
	): Promise<number> {
		this.#assertOperationActive(signal);
		// The in-memory reservation cannot prevent an external listener from
		// taking the port during a boot, a slim or backend startup.
		const stored = this.#store.get(lane.id);
		await this.#checkMetroPort(lane);
		this.#assertOperationActive(signal);
		if (stored) this.#requireLane(lane.id);
		const pid = await this.#metro.start({
			worktreePath: laneAppDirectory(lane),
			port: lane.port,
			logPath: lane.logPath,
			maxWorkers: this.#maxWorkers,
			...(environment.metroEnv ? { metroEnv: environment.metroEnv } : {}),
			...(backendEnv && Object.keys(backendEnv).length > 0
				? { laneEnv: backendEnv }
				: {}),
		});
		try {
			this.#assertOperationActive(signal);
		} catch (error) {
			// Cancellation can arrive while the async spawn resolves. This PID
			// has no durable owner yet, so do not leave it serving forever.
			await this.#cleanupUncommittedMetro(
				{
					...lane,
					metroPid: pid,
					backendEnvHash: envFingerprint(backendEnv),
					startedAt: this.#now(),
				},
				safeErrorText(error)
			);
			throw error;
		}
		this.#verifiedMetros.set(lane.id, pid);
		this.#metroIdentityErrors.delete(lane.id);
		return pid;
	}

	async #checkMetroPort(lane: Lane): Promise<void> {
		if (await this.#metro.isPortFree(lane.port)) return;
		const retry = this.#store.get(lane.id)
			? `To lease another port, stop lane ${lane.id} and start it again.`
			: 'Retry the up operation without a preferred port.';
		throw new Error(
			`Metro port ${lane.port} is already in use by another process. Leave that process running. ${retry}`
		);
	}

	#assertOperationActive(signal: AbortSignal): void {
		if (this.#stopped) throw new Error('Lanes are shutting down.');
		if (signal.aborted) throw new Error(OPERATION_CANCELLED);
	}

	/**
	 * Opens the lane's dev client, or `url`, once the lane's own Metro
	 * answers. A `url` that opens the dev client against this lane's Metro
	 * (opensLaneDevClient), the only launch that opens a lane without a URL
	 * scheme, is a dev-client launch too. The app is terminated first when
	 * `restart` asks, and, for a dev-client launch, when the held-back launch
	 * this one fulfils asked or when this is the lane's first dev-client
	 * launch: a deep link opens the app as it is, pointed wherever it was,
	 * so it neither counts as the lane's launch nor uses up that fresh
	 * start. React Native keeps one
	 * debugger (inspector) connection per bundler host and port for as long
	 * as the app's process lives, and retries it whatever Metro answers there
	 * later, so a dev client another lane or a person started, only pointed
	 * here, stays registered as a debug target on the Metro it came from. A
	 * deep link without restart keeps the app as it is. A terminate that was
	 * asked for and fails stops the launch; the first launch's own is best
	 * effort.
	 * A Simulator that has shut down since boots first when `wake` asks, as a
	 * launch someone asked for does: a lane outlasts its Simulator's idle
	 * shutdown.
	 * Past the lane lookup and the restart check, a failure is a
	 * LaneLaunchError naming the lane.
	 */
	async launchLane(
		laneId: string,
		url: string | undefined,
		agent: Pick<LaneAgent, 'kind' | 'sessionId'> | undefined,
		signal: AbortSignal,
		{
			restart = false,
			wake = false,
			warnings,
		}: {
			restart?: boolean;
			wake?: boolean;
			/** Where the launch adds what it could not do unasked. */
			warnings?: string[] | undefined;
		} = {}
	): Promise<Lane> {
		const lane = this.#requireLane(laneId);
		if (restart && !lane.bundleIdentifier) {
			throw restartWithoutBundleIdentifier(lane);
		}
		try {
			return await this.#launch(lane, url, agent, signal, {
				restart,
				wake,
				warnings,
			});
		} catch (error) {
			throw new LaneLaunchError(lane.id, error);
		}
	}

	async #launch(
		lane: Lane,
		url: string | undefined,
		agent: Pick<LaneAgent, 'kind' | 'sessionId'> | undefined,
		signal: AbortSignal,
		{
			restart,
			wake,
			warnings,
		}: { restart: boolean; wake: boolean; warnings: string[] | undefined }
	): Promise<Lane> {
		const laneId = lane.id;
		this.#assertRequiredBackendReady(lane);
		const metro = await this.#waitForMetro(lane, signal);
		if (metro !== 'ready') {
			// The wait awaited; write onto the lane as it is now, and not at all
			// if it was stopped or got a new Metro meanwhile. A Metro that is
			// gone or exited reads as stopped, which tells the caller, and the
			// retry the receipt's lane gets, that only lane up, which starts it
			// again, can launch this lane now.
			const current = this.#store.get(laneId);
			if (current && current.metroPid === lane.metroPid) {
				await this.#store.upsert({
					...current,
					metro: this.#metroStatus(current),
				});
				this.#touch();
			}
			throw new Error(
				metro === 'gone'
					? `Metro isn't running for lane ${laneId}. Run \`${laneUpCommand(current ?? lane)}\` to start it again.`
					: metro === 'exited'
						? `Metro for ${lane.branch} exited before it became ready. Check the lane's log. Expo starts directly without your package script or automatic dotenv loading. Declare required settings in .rndevtools.json under lane.envNames and supply them in this app’s .env.local.`
						: `Metro on port ${lane.port} did not become ready within ${LANE_METRO_HEALTH_TIMEOUT_MS / 1_000}s. Read the lane's log for the bundler error.`
			);
		}
		const target =
			url !== undefined
				? laneDeepLink(lane, url)
				: lane.scheme
					? laneDevClientLaunchUrl(lane.scheme, lane.port)
					: undefined;
		if (!target) {
			// A lane reads its scheme only when it starts, so declaring one now
			// gives this lane none: only a launch with a URL of its own opens it.
			throw new Error(
				`Lane ${laneId} has no URL scheme: neither the worktree's .rndevtools.json lane.ios nor its app.json gave one when the lane started, so its dev client has no launch URL. Open it with \`rndevtools lane --operation launch --lane-id ${laneId} --url <full launch URL>\`; the up operation takes no URL.`
			);
		}
		// A URL that opens the dev client against this lane's Metro, as a lane
		// without a scheme must be opened, is a dev-client launch as much as
		// one with no URL. Any other URL is a deep link.
		const devClient =
			url === undefined || opensLaneDevClient(target, lane.port);
		await this.#checkStoredIdentity(lane);
		this.#assertLaunchTarget(lane, signal);
		if (wake) await this.#wakeSimulator(lane, signal, warnings);
		// Opening a scheme the Simulator has no app for fails with an opaque
		// FBSOpenApplicationServiceErrorDomain error; check first and say what to
		// build. The check only runs when the worktree told us its bundle id.
		await this.#assertDevClientInstalled(lane, signal);
		// The waits above may have let a stop or a Metro restart through. A
		// lane that no longer holds its Simulator terminates nothing there.
		const checked = this.#assertLaunchTarget(lane, signal);
		this.#assertRequiredBackendReady(lane);
		const asked =
			restart ||
			(devClient && this.#backendRecords.get(laneId)?.deferredRestart === true);
		// The lane's first dev-client launch, read as the lane is now: one that
		// finished during the waits above makes this one no longer the first.
		// A deep link never counts, since it never points the app at this
		// lane's Metro, so one that came first leaves the fresh start to this.
		if (asked || (devClient && checked.lastLaunchedAt === undefined)) {
			await this.#terminateApp(lane, signal, {
				asked,
				opening: devClient ? 'its dev client' : 'the URL',
				warnings,
			});
		}
		// A URL in the lane's own scheme is for the lane's own app, so it opens
		// there without iOS asking "Open in …?" first, as after `expo run:ios`.
		// Any other URL opens as it is, and iOS may ask.
		const ownApp =
			lane.bundleIdentifier && lane.scheme && hasScheme(target, lane.scheme)
				? { bundleIdentifier: lane.bundleIdentifier }
				: {};
		// What each open could not do of its best-effort steps, whether or not
		// it then opened: with its scheme unapproved, iOS may ask "Open in …?"
		// first. The lane's agent reads the lane log, so each warning goes
		// there once, an attempt that failed or was retried included.
		const openWarnings = new Set<string>();
		try {
			for (let attempt = 0; attempt < 2; attempt++) {
				this.#assertLaunchTarget(lane, signal);
				this.#assertRequiredBackendReady(lane);
				try {
					const opened = await this.#runSimulatorAction(
						{
							actionId: `lane-launch-${randomUUID()}`,
							kind: 'url.open',
							udid: lane.simulatorUdid,
							url: target,
							...ownApp,
						},
						signal,
						undefined,
						lane
					);
					for (const warning of opened.warnings ?? []) {
						openWarnings.add(warning);
					}
					break;
				} catch (error) {
					if (error instanceof SimulatorJobError) {
						for (const warning of error.warnings) openWarnings.add(warning);
					}
					// CoreSimulator can time out immediately after a native install.
					// Reopening a dev-client URL is safe; an arbitrary app deep link
					// could repeat a user action, so never retry it.
					if (
						attempt !== 0 ||
						!devClient ||
						!(error instanceof Error) ||
						error.message !== 'xcrun failed with exit code 60.'
					) {
						throw error;
					}
					if (signal.aborted) throw new Error(OPERATION_CANCELLED);
					await sleep(DEV_CLIENT_OPEN_RETRY_DELAY_MS, signal);
					const current = this.#store.get(laneId);
					if (
						!current ||
						current.metroPid !== lane.metroPid ||
						current.simulatorUdid !== lane.simulatorUdid ||
						current.port !== lane.port
					) {
						throw new Error(
							'The lane changed before its dev-client launch retry.'
						);
					}
				}
			}
		} finally {
			const notes = [...openWarnings].slice(0, MAX_SIMULATOR_JOB_WARNINGS);
			for (const note of notes) warn(warnings, note);
			await this.#noteInLog(lane, notes);
		}
		// The checks and the open awaited, and a stop or a Metro restart may
		// have run meanwhile: write onto the lane as it is now. A lane stopped
		// mid-launch stays stopped, and a Metro that replaced the one that was
		// checked keeps its PID and its own status.
		const current = this.#store.get(laneId);
		if (!current) {
			throw new Error(
				`Lane ${laneId} was stopped while its dev client opened.`
			);
		}
		// A launch never moves the hold. The lane's agent stays its holder for
		// the lane's life: its own launch refreshes when it was last seen, and a
		// launch by anyone else (another session, or an agent on an operator's
		// lane) leaves the holder as it was. Refusing non-holders is the
		// router's job; this keeps ownership intact whoever gets through.
		const holder =
			current.agent &&
			agent &&
			current.agent.kind === agent.kind &&
			current.agent.sessionId === agent.sessionId
				? this.#agentWithTimestamp(agent)
				: current.agent;
		const launched: Lane = {
			...current,
			...(current.metroPid === lane.metroPid
				? { metro: 'ready' as const }
				: {}),
			// When the dev client last opened against this lane's Metro, which a
			// Metro restart then opens it against again (reopensDevClient).
			...(devClient ? { lastLaunchedAt: this.#now() } : {}),
			...(holder ? { agent: holder } : {}),
		};
		// A launch held back for the backend opens the dev client, so only a
		// dev-client launch, whoever asked for it, fulfils it, and it took the
		// held-back restart too (`asked`). A deep link, restarting or not, opens
		// the app as it is, pointed wherever it was: the held-back launch stays,
		// its restart with it, for the dev client to open on this lane's Metro.
		const record = this.#backendRecords.get(laneId);
		if (record && devClient) {
			record.deferredLaunch = false;
			record.deferredRestart = false;
		}
		await this.#store.upsert(launched);
		this.#touch();
		return launched;
	}

	/**
	 * Boots the lane's Simulator if it has shut down since the lane started,
	 * or is about to: the boot waits for a shutdown that is under way, and an
	 * automatic one that is only queued gives way to it.
	 */
	async #wakeSimulator(
		lane: Lane,
		signal: AbortSignal,
		warnings: string[] | undefined
	): Promise<void> {
		const { devices, jobs } = await this.#simulator.refresh();
		const device = devices.find(({ udid }) => udid === lane.simulatorUdid);
		const shuttingDown = jobs.some(
			(job) =>
				job.kind === 'device.shutdown' &&
				job.deviceUdid === lane.simulatorUdid &&
				job.finishedAt === undefined
		);
		if (!device || (device.state === 'booted' && !shuttingDown)) return;
		await this.#runSimulatorAction(
			{
				actionId: `lane-wake-${randomUUID()}`,
				kind: 'device.boot',
				udid: lane.simulatorUdid,
			},
			signal,
			warnings,
			lane
		);
	}

	/**
	 * Whether a Metro restart opens the lane's dev client again: it was open
	 * against the lane's Metro, and the lane has a scheme to open it with. A
	 * lane without one was opened through its dev client's full URL, which is
	 * never kept. On a Simulator that has shut down no app is open, and a
	 * restarted Metro is no reason to boot it: the next launch does.
	 */
	#reopensDevClient(lane: Lane): boolean {
		return (
			lane.lastLaunchedAt !== undefined &&
			lane.scheme !== undefined &&
			this.#simulator
				.getState()
				.devices.find(({ udid }) => udid === lane.simulatorUdid)?.state !==
				'shutdown'
		);
	}

	/**
	 * Terminates any running copy of the lane's app on its Simulator, so the
	 * dev client or URL that opens next starts fresh against this lane's Metro
	 * alone. An app that is not running counts as terminated (the Simulator
	 * service says so), and the wait follows the launch's signal, cancelling
	 * the job when it fires. A lane whose lane config named no bundle identifier
	 * has nothing to name; an explicit restart was refused before it got here.
	 *
	 * A terminate someone `asked` for that fails, rejected or not, stops the
	 * launch. The first launch's own terminate, which nobody asked for, never
	 * fails a launch that worked before lanes restarted apps: when this
	 * Simulator cannot terminate the app (an Xcode without app support, say),
	 * the launch goes ahead as it did then, and the lane log and the receipt
	 * (`warnings`) say so, as they do when the lane has no app to name.
	 */
	async #terminateApp(
		lane: Lane,
		signal: AbortSignal,
		{
			asked,
			opening,
			warnings,
		}: { asked: boolean; opening: string; warnings: string[] | undefined }
	): Promise<void> {
		const bundleIdentifier = lane.bundleIdentifier;
		if (!bundleIdentifier) {
			if (!asked)
				await this.#noteFirstLaunch(lane, warnings, firstLaunchUnnamed(lane));
			return;
		}
		try {
			await this.#runSimulatorAction(
				{
					actionId: `lane-terminate-${randomUUID()}`,
					kind: 'app.terminate',
					udid: lane.simulatorUdid,
					bundleIdentifier,
				},
				signal,
				undefined,
				lane
			);
		} catch (error) {
			if (signal.aborted) throw error;
			if (asked) {
				throw new Error(
					`${bundleIdentifier} could not be terminated before ${opening} opened, so the launch stopped there: ${safeErrorText(error)} Metro on port ${lane.port} is still running.`
				);
			}
			await this.#noteFirstLaunch(
				lane,
				warnings,
				`${bundleIdentifier} could not be terminated before the lane's first launch (${safeErrorText(error)}). If a copy was already running, it stays registered as a debug target on the Metro it came from; run \`rndevtools lane --operation launch --lane-id ${lane.id} --restart\` to start it fresh.`
			);
		}
	}

	/** Says, in the lane log and on the receipt, what a first launch could not do. */
	async #noteFirstLaunch(
		lane: Lane,
		warnings: string[] | undefined,
		note: string
	): Promise<void> {
		warn(warnings, note);
		await this.#noteInLog(lane, [note]);
	}

	async stopLane(
		laneId: string,
		reason = 'Explicit lane stop or session release'
	): Promise<void> {
		// A stop already under way is the stop asked for: a double click, a
		// session release racing the operator, or a grace-period teardown gets
		// its outcome instead of a refusal. Starts, launches and restarts are
		// still refused while a lane stops.
		const underWay = this.#stoppingLanes.get(laneId);
		if (underWay) return underWay;
		const lane = this.#requireLane(laneId);
		// The lane is the stop's from before its first step.
		const stopping = Promise.resolve().then(() =>
			this.#stopLaneNow(lane, reason)
		);
		this.#stoppingLanes.set(laneId, stopping);
		try {
			await stopping;
		} finally {
			if (this.#stoppingLanes.get(laneId) === stopping) {
				this.#stoppingLanes.delete(laneId);
			}
		}
	}

	async #stopLaneNow(lane: Lane, reason: string): Promise<void> {
		const laneId = lane.id;
		await this.#recordMetroStop(lane, reason);
		const pid = lane.metroPid;
		if (pid !== undefined && !(await this.#stopMetroUntilGone(lane, pid))) {
			throw new Error(
				`Metro ${pid} on port ${lane.port} did not exit after SIGTERM and SIGKILL. The lane was kept so it can be stopped again.`
			);
		}
		await this.#store.remove(laneId);
		this.#verifiedMetros.delete(laneId);
		this.#metroIdentityErrors.delete(laneId);
		// The backend lets go of the lane without anything waiting for a stop,
		// and nothing it does can keep the lane alive.
		this.#releaseBackend(laneId);
		this.#touch();
	}

	/**
	 * Stops a lane's Metro and waits for it to exit, so a stopped lane never
	 * leaves a Metro that no lane knows of. One that outlives its SIGTERM by
	 * METRO_STOP_GRACE_MS is proven to be the lane's Metro again and killed.
	 * True once it is gone, false when it outlived SIGKILL too. Throws when
	 * the PID cannot be proven to be the lane's Metro; either way the caller
	 * keeps the lane, and so its lease, for a later stop.
	 */
	async #stopMetroUntilGone(lane: Lane, pid: number): Promise<boolean> {
		return stopOwnedMetro(
			this.#metro,
			pid,
			lane.port,
			laneAppDirectory(lane),
			this.#now
		);
	}

	/** Adds notes to the lane's log; a note that cannot be written changes nothing. */
	async #noteInLog(lane: Lane, notes: readonly string[]): Promise<void> {
		for (const note of notes) {
			try {
				await this.#metro.appendLogNote(lane.logPath, note);
			} catch {
				// The log is diagnostics; the launch it describes already happened.
			}
		}
	}

	async #recordMetroStop(lane: Lane, reason: string): Promise<void> {
		try {
			await this.#onMetroStop?.(lane, reason);
		} catch {
			// Diagnostics cannot prevent intentional cleanup.
		}
	}

	/**
	 * Restarts a lane's own Metro on its port with the lane's current backend
	 * values, for the backend port: after a stack attached late, moved its
	 * ports, or followed a branch switch, or when the operator asks. For
	 * `detach` the new Metro gets no backend values. For every other reason
	 * the backend port is asked for the lane's values again (ensureForLane
	 * with waitMs 0, which must answer from the port's own records rather than
	 * wait on the work that asked for this restart), as `auto` for a lane
	 * stored with no policy, which keeps that policy. A lane that a refused
	 * ask let go of holds no stack: `detach` keeps its refused ask on
	 * record, and every other reason leaves the lane as it is, since the
	 * stack asked for such a restart while the ask held the lane. A restart
	 * asked for while the lane ran `auto` or `required`, for any reason but
	 * `operator`, likewise leaves a lane that a lane up has since turned off
	 * as it is, if its Metro has none of the backend's values.
	 * The lane keeps its id, port, and log, the old Metro is stopped only
	 * once its PID is proven to be this lane's, and a dev client that was
	 * open relaunches against the new Metro. A launch still held back stays
	 * for launchDeferred.
	 */
	async restartMetro(
		laneId: string,
		reason: SupabaseMetroRestartReason,
		request?: SupabaseMetroRestartRequest
	): Promise<void> {
		if (this.#stopped) throw new Error('Lanes are shutting down.');
		const lane = this.#requireLane(laneId);
		// The policy the lane ran when this restart was asked for.
		const asked = this.#runningPolicy(lane);
		// Cancel only while queued. Once a verified Metro swap begins, finish
		// replacing the process even if the client disconnects midway.
		const lifecycle = this.#lifecycle.signal;
		const signal = request
			? AbortSignal.any([lifecycle, request.signal])
			: lifecycle;
		await this.#serialize(path.resolve(laneAppDirectory(lane)), signal, () => {
			if (request) {
				const current = this.#requireLane(laneId);
				if (
					current.agent?.kind !== request.holder?.kind ||
					current.agent?.sessionId !== request.holder?.sessionId
				)
					throw new Error('Only the lane owner can restart this Metro.');
				this.#assertDeviceAccess(current.simulatorUdid, request.holder);
			}
			return this.#restartMetroNow(laneId, reason, lifecycle, asked);
		});
	}

	async #restartMetroNow(
		laneId: string,
		reason: SupabaseMetroRestartReason,
		signal: AbortSignal,
		asked: LaneBackendPolicy | undefined
	): Promise<void> {
		const lane = this.#requireLane(laneId);
		if (!this.#isMetroRunning(lane)) {
			throw new Error(
				`Metro isn't running for lane ${laneId}. Run ${LANE_UP} to start it again.`
			);
		}
		const environment = this.#environmentFor(lane);
		const previous = this.#backendRecords.get(laneId);
		if (reason === 'detach') {
			// Nothing to take back from a Metro known to have no backend values;
			// one spawned before a desktop restart may have them.
			const hasValues = metroHasBackendEnv(lane, previous);
			if (hasValues) await this.#respawnMetro(lane, environment, undefined);
			// A lane a refused ask let go of holds no stack, and its refused ask
			// stays on record, mark and all, until its next lane up that goes
			// through.
			if (previous && !previous.unheld) {
				const record = this.#recordBackend(laneId, previous.policy, {
					...backendSummary(previous.policy, 'stopped'),
					...(previous.summary.stackId
						? { stackId: previous.summary.stackId }
						: {}),
				});
				record.env = undefined;
				record.metro = hasValues ? 'restarted' : 'unchanged';
				// An auto lane's held-back launch goes ahead without the backend;
				// a required lane's waits for the backend to come back.
				if (record.deferredLaunch && record.policy !== 'required') {
					await this.#launchInBackground(laneId, record, signal);
				}
			}
			this.#touch();
			return;
		}
		if (previous?.unheld) {
			// A refused ask let go of the lane, which holds no stack. A restart
			// the stack asked for while the ask held the lane comes after that,
			// and leaves its Metro, its app and the refused ask as they were.
			throw new Error(
				`Lane ${laneId} holds no stack since its ask for a local backend was refused, so its Metro was left as it was. Run \`${laneUpPlaceholder({ environment: lane.environment, backendPolicy: previous.policy })}\` again once what the refusal names is fixed.`
			);
		}
		const running = this.#runningPolicy(lane);
		const policy = running ?? 'auto';
		if (policy === 'off') {
			// The stack asked for this restart while it held the lane, and a lane
			// up has turned the backend off since: a Metro with none of the
			// backend's values, and its app, stay as they are.
			if (
				reason !== 'operator' &&
				(asked === 'auto' || asked === 'required') &&
				!metroHasBackendEnv(lane, previous)
			) {
				return;
			}
			const restarted = await this.#respawnMetro(lane, environment, undefined);
			if (this.#reopensDevClient(restarted)) {
				await this.launchLane(laneId, undefined, undefined, signal);
			}
			return;
		}
		if (running === undefined) {
			// A lane stored before lanes kept a policy restarts as auto, and runs
			// as auto from now on: the port holds it and its Metro gets the
			// stack's values, so a refused ask keeps that hold and a desktop
			// restart gives it back.
			await this.#store.upsert({ ...lane, backendPolicy: policy });
		}
		const decision = await this.#decideBackend(
			this.#ensureBackend(
				{ ...lane, branch: this.#currentBranch(lane) },
				policy,
				lane.agent,
				0
			),
			environment,
			signal,
			{ refuse: false }
		);
		const record = this.#recordBackend(laneId, policy, decision.summary);
		this.#touch();
		if (!decision.env) {
			// Still starting: the late attach restarts Metro once it is ready.
			if (decision.late) {
				this.#awaitLateAttach(lane, record.generation, decision.late);
				return;
			}
			if (isYieldedSummary(decision.summary)) {
				await this.#restartYieldedMetro(lane, environment, record, signal);
				// A required lane's Metro stopped instead: the restart failed,
				// and whoever asked is told why, as a refused lane up tells it.
				if (record.policy === 'required') {
					throw new Error(
						record.note ??
							backendReason(
								`The lane requires its local backend, so its Metro was stopped.${decision.summary.reasonText ? ` ${decision.summary.reasonText}` : ''}`
							)
					);
				}
				return;
			}
			throw new Error(
				`The lane's local backend is ${decision.summary.status}, so its Metro was left as it was.${decision.summary.reasonText ? ` ${decision.summary.reasonText}` : ''}`
			);
		}
		let restarted: Lane;
		try {
			restarted = await this.#respawnMetro(lane, environment, decision.env);
		} catch (error) {
			this.#assertOperationActive(signal);
			record.metro = 'needs-restart';
			record.note = backendReason(
				`Metro could not be restarted with the backend: ${safeErrorText(error)}`
			);
			this.#touch();
			throw error;
		}
		record.env = decision.env;
		record.metro = 'restarted';
		this.#touch();
		if (this.#reopensDevClient(restarted) && !record.deferredLaunch) {
			await this.#launchInBackground(laneId, record, signal);
		}
	}

	/**
	 * A Metro restart for a lane whose app came to list a name the backend
	 * sets: Metro restarts without the backend's values, as for a lane whose
	 * backend is off, and the dev client opens again or for the first time.
	 * A `required` lane's Metro stops instead, as its late attach stops it.
	 */
	async #restartYieldedMetro(
		lane: Lane,
		environment: LaneEnvironment,
		record: LaneBackendRecord,
		signal: AbortSignal
	): Promise<void> {
		if (record.policy === 'required') {
			record.deferredLaunch = false;
			record.deferredRestart = false;
			await this.#stopMetroWithoutBackend(
				lane,
				record,
				BACKEND_YIELDED_METRO_STOP
			);
			this.#touch();
			return;
		}
		const restarted = await this.#respawnWithoutBackend(
			lane,
			environment,
			record,
			signal
		);
		this.#touch();
		if (record.deferredLaunch || this.#reopensDevClient(restarted)) {
			await this.#launchInBackground(lane.id, record, signal);
		}
	}

	/**
	 * The backend policy a lane runs: the one its start, or its last lane up
	 * that went through, gave it, and none for a lane stored before lanes
	 * kept one, until a Metro restart runs it as `auto` and stores that. A
	 * lane up goes through once it takes its backend's answer or, for `off`,
	 * once a Metro that may have the backend's values has restarted without
	 * them (at once if there is none), whatever fails after that, such as its
	 * Metro or its launch. A refused one does not, nor one that ends before
	 * then.
	 * A refused lane up records the policy it asked for, so that its retry
	 * asks the same and a launch waits for that backend, but the lane runs
	 * on as it was: its Metro restarts, and stops for a yield, by the policy
	 * it runs, never by that record. Its next lane up that goes through ends
	 * such an ask. A lane that runs `auto` or `required` keeps its hold
	 * meanwhile, and a Metro restart ends the ask too, recording the policy
	 * the lane runs. One that runs `off`, or none, holds no stack meanwhile:
	 * a lane up that does not go through asks nothing, or lets go of the
	 * lane again (a refused one as at the first refusal, any other through
	 * #letGoOfUnansweredAsk), and a Metro restart holds none for it.
	 */
	#runningPolicy(lane: Lane): LaneBackendPolicy | undefined {
		return lane.backendPolicy;
	}

	/**
	 * A lane up refused for a lane that runs `required` once its app lists a
	 * name its backend sets (`summary`, the yield): such a lane cannot run,
	 * so its Metro stops, as at a Metro restart (#restartYieldedMetro), the
	 * lane's backend says why, and the port lets go of the lane. A lane only
	 * asked to turn `required`, by this lane up or a refused one before it,
	 * keeps its Metro as it was (#runningPolicy). Says whether it stopped the
	 * lane's Metro.
	 */
	async #stopYieldedRequiredMetro(
		lane: Lane,
		summary: LaneBackendSummary
	): Promise<boolean> {
		if (this.#runningPolicy(lane) !== 'required') return false;
		const record = this.#recordBackend(lane.id, 'required', summary);
		this.#yieldBackend(lane.id);
		record.deferredLaunch = false;
		record.deferredRestart = false;
		await this.#stopMetroWithoutBackend(
			lane,
			record,
			BACKEND_YIELDED_METRO_STOP
		);
		this.#touch();
		return true;
	}

	/**
	 * Restarts a lane's Metro without the backend's values. If that fails
	 * while the operation is still active, the lane says it needs a restart
	 * (`needs-restart`) and the error goes on to whoever asked.
	 */
	async #respawnWithoutBackend(
		lane: Lane,
		environment: LaneEnvironment,
		record: LaneBackendRecord,
		signal: AbortSignal
	): Promise<Lane> {
		let restarted: Lane;
		try {
			restarted = await this.#respawnMetro(
				lane,
				environment,
				undefined,
				signal
			);
		} catch (error) {
			this.#assertOperationActive(signal);
			record.metro = 'needs-restart';
			record.note = backendReason(
				`Metro could not be restarted without the backend's values: ${safeErrorText(error)}`
			);
			this.#touch();
			throw error;
		}
		record.env = undefined;
		record.metro = 'restarted';
		return restarted;
	}

	/**
	 * Opens the dev client a lane start held back for its backend, if it is
	 * still held back; otherwise does nothing. The lane's own late attach
	 * launches too, and whichever comes first wins.
	 */
	async launchDeferred(laneId: string): Promise<void> {
		if (this.#stopped) throw new Error('Lanes are shutting down.');
		const lane = this.#requireLane(laneId);
		if (!this.#backendRecords.get(laneId)?.deferredLaunch) return;
		const signal = this.#lifecycle.signal;
		await this.#serialize(
			path.resolve(laneAppDirectory(lane)),
			signal,
			async () => {
				if (!this.#backendRecords.get(laneId)?.deferredLaunch) return;
				await this.launchLane(laneId, undefined, undefined, signal, {
					wake: true,
				});
			}
		);
	}

	/**
	 * Whether an operator's lane (no agent) has had its Metro stopped for
	 * OPERATOR_LANE_STOPPED_TTL_MS. The hour runs from the first pass that
	 * saw this Metro stopped and starts over whenever the lane gets a Metro
	 * again, or an agent.
	 */
	#operatorLaneExpired(
		lane: Lane,
		status: Lane['metro'],
		now: number
	): boolean {
		if (lane.agent || status !== 'stopped') {
			this.#operatorMetroStoppedSince.delete(lane.id);
			return false;
		}
		const seen = this.#operatorMetroStoppedSince.get(lane.id);
		if (!seen || seen.pid !== lane.metroPid) {
			this.#operatorMetroStoppedSince.set(lane.id, {
				pid: lane.metroPid,
				since: now,
			});
			return false;
		}
		return now - seen.since >= OPERATOR_LANE_STOPPED_TTL_MS;
	}

	async #trackMaintenanceWrite(write: Promise<void>): Promise<void> {
		this.#maintenanceWrites.add(write);
		try {
			await write;
		} finally {
			this.#maintenanceWrites.delete(write);
		}
	}

	/**
	 * Refreshes the Metro liveness of every lane and releases abandoned ones.
	 *
	 * A lane's `agent` is the hold's owner and stays for the lane's lifetime;
	 * whether that owner is still around is the agent service's call (its
	 * session is alive or not), not a matter of recent CLI touches. When the
	 * owner has been gone for the grace period the lane is torn down, Metro
	 * stopped, and the device returns to the pool. A lane the operator owns
	 * has no session to go, so it ends once its Metro has been stopped for
	 * OPERATOR_LANE_STOPPED_TTL_MS instead.
	 */
	async #reconcile(): Promise<void> {
		if (this.#stopped) return;
		let changed = false;
		const holds = this.#holds?.();
		const now = this.#now();
		for (const [id, request] of this.#deviceRequests) {
			if (
				isSettledRequest(request) &&
				now - request.updatedAt >= DEVICE_REQUEST_TTL_MS
			) {
				this.#deviceRequests.delete(id);
				changed = true;
			}
		}
		for (const snapshot of this.#store.lanes()) {
			if (this.#stopped) return;
			// Earlier lanes' probes awaited. Read this lane as it is now, and leave
			// one whose Metro was replaced meanwhile to whatever replaced it: its
			// old, dead PID says nothing about the Metro now serving the lane.
			const lane = this.#store.get(snapshot.id);
			if (!lane || lane.metroPid !== snapshot.metroPid) continue;
			// A lane that is stopping is its stop's: it reports what is left.
			if (this.#stoppingLanes.has(lane.id)) continue;
			const hold = holds?.get(lane.simulatorUdid.toUpperCase());
			if (
				hold?.laneId === lane.id &&
				!hold.holderLive &&
				hold.releaseAt !== undefined &&
				now >= hold.releaseAt
			) {
				// Not awaited: the stop waits for its Metro to exit, SIGKILL and
				// all, and one Metro slow to go must not hold up every other
				// lane's health or a Refresh. Quit still waits for it, and a
				// later pass leaves the lane to it.
				void this.#trackMaintenanceWrite(
					this.stopLane(lane.id, 'Agent session exit grace period elapsed')
				).catch(() => undefined);
				continue;
			}
			const status = this.#metroStatus(lane);
			const liveStatus =
				status === 'stopped' || lane.metroPid === undefined
					? 'stopped'
					: this.#verifiedMetros.get(lane.id) !== lane.metroPid
						? 'starting'
						: (await this.#metro.isHealthy(lane.port, lane.metroPid))
							? 'ready'
							: 'starting';
			if (this.#stopped) return;
			// The probe awaited; write back onto the lane as it is now, and not
			// at all if it was stopped or got a new Metro meanwhile.
			const current = this.#store.get(lane.id);
			if (
				current &&
				current.metroPid === lane.metroPid &&
				liveStatus !== current.metro
			) {
				await this.#trackMaintenanceWrite(
					this.#store.upsert({ ...current, metro: liveStatus })
				);
				changed = true;
			}
			if (
				current &&
				current.metroPid === lane.metroPid &&
				this.#operatorLaneExpired(current, liveStatus, now)
			) {
				// Not awaited, like an abandoned lane's stop above.
				void this.#trackMaintenanceWrite(
					this.stopLane(current.id, OPERATOR_LANE_STOPPED_REASON)
				).catch(() => undefined);
			}
		}
		for (const laneId of this.#operatorMetroStoppedSince.keys()) {
			if (!this.#store.get(laneId)) {
				this.#operatorMetroStoppedSince.delete(laneId);
			}
		}
		if (this.#stopped) return;
		// A status this pass or an earlier one could not save is held in
		// memory only. Write it again, and fail the pass, so that its error
		// stays reported, until the disk takes it.
		await this.#trackMaintenanceWrite(this.#store.flush());
		if (this.#stopped) return;
		// Only stopLane removes lanes and it forgets their backends; this is the
		// backstop for anything that slipped past it.
		const laneIds = new Set(this.#store.lanes().map((lane) => lane.id));
		for (const laneId of this.#backendRecords.keys()) {
			if (!laneIds.has(laneId)) {
				this.#backendRecords.delete(laneId);
				changed = true;
			}
		}
		if (changed) this.#touch();
		// Logs of lanes that are gone go a week after they stop growing,
		// checked when the service starts and hourly after that.
		if (
			this.#logsPrunedAt === undefined ||
			now - this.#logsPrunedAt >= LANE_LOG_PRUNE_INTERVAL_MS
		) {
			this.#logsPrunedAt = now;
			try {
				await this.#store.pruneLogs(LANE_LOG_RETENTION_MS, now);
			} catch {
				// Best effort: a log that cannot go now goes on a later pass.
			}
		}
	}

	/**
	 * A reconcile nobody awaits, from the timer or after adoption. It never
	 * rejects: a pass that fails, such as one whose status write the disk
	 * refused, is reported in lane state until a later pass succeeds.
	 */
	async #reconcileInBackground(): Promise<void> {
		let failure: string | undefined;
		try {
			await this.#reconcile();
		} catch (error) {
			failure = `Lane status could not be refreshed: ${safeErrorText(error)}`;
		}
		if (this.#stopped || failure === this.#reconcileError) return;
		this.#reconcileError = failure;
		this.#touch();
	}

	async #refreshWorktrees(): Promise<void> {
		const registered = this.#store.repositories();
		const roots = new Set(registered);
		const signal = this.#lifecycle.signal;
		for (const lane of this.#store.lanes()) {
			if (signal.aborted) return;
			try {
				roots.add(
					await this.#worktrees.repositoryRoot(lane.worktreePath, signal)
				);
			} catch {
				// A lane whose worktree vanished is reported through its own entry.
			}
		}
		const worktrees: DiscoveredWorktree[] = [];
		const errors: string[] = [];
		for (const root of roots) {
			if (signal.aborted) return;
			try {
				for (const entry of await this.#worktrees.listWorktrees(root, signal)) {
					worktrees.push(entry);
				}
			} catch (error) {
				errors.push(`${root}: ${safeErrorText(error)}`);
			}
		}
		const currentRoots = this.#store.repositories();
		if (
			signal.aborted ||
			registered.length !== currentRoots.length ||
			registered.some((root, index) => root !== currentRoots[index])
		)
			return;
		// This bounded listing also drives backend discovery. Never let a large
		// unrelated repository push active lanes or registered main checkouts
		// out of it and make their existing stacks look untracked.
		const activePaths = new Set(
			this.#store.lanes().map((lane) => path.resolve(lane.worktreePath))
		);
		const priority = (worktree: DiscoveredWorktree) =>
			activePaths.has(path.resolve(worktree.path))
				? 0
				: roots.has(worktree.path)
					? 1
					: 2;
		const previous = new Map(
			this.#worktreeCache.map((worktree) => [worktree.path, worktree])
		);
		this.#worktreeCache = [
			...new Map(worktrees.map((w) => [w.path, w])).values(),
		]
			.sort(
				(left, right) =>
					priority(left) - priority(right) ||
					left.path.localeCompare(right.path)
			)
			.slice(0, 128)
			.sort((left, right) => left.path.localeCompare(right.path))
			.map((worktree) => {
				const cached = previous.get(worktree.path);
				return cached?.branch === worktree.branch &&
					cached.repositoryRoot === worktree.repositoryRoot
					? cached
					: { ...worktree, dirty: false };
			});
		this.#error = errors.length ? errors.join('\n').slice(0, 4_096) : undefined;
		this.#touch();
	}

	#metroStatus(lane: Lane): Lane['metro'] {
		if (
			lane.metroPid === undefined ||
			!this.#metro.isProcessRunning(lane.metroPid)
		) {
			// Only what was known about this very PID goes: a Metro that replaced
			// it keeps its proof and its refusal.
			this.#unverifyMetro(lane.id, lane.metroPid);
			this.#clearIdentityError(lane.id, lane.metroPid);
			return 'stopped';
		}
		// A running PID that is not proven the lane's Metro keeps a starting
		// lane starting until it is. A lane that reads stopped stays stopped:
		// its Metro exited or was stopped, and PIDs get reused, so whatever
		// runs under that PID now is some other process until a check that
		// proves otherwise (adoption, lane up or launch) has run.
		if (this.#verifiedMetros.get(lane.id) !== lane.metroPid) {
			return lane.metro === 'stopped' ? 'stopped' : 'starting';
		}
		return lane.metro === 'stopped' ? 'starting' : lane.metro;
	}

	/**
	 * Waits for the lane's own Metro to serve its port, and says how the wait
	 * ended: ready, gone before it began, exited first, or timed out. Another
	 * packager answering there does not count, so a lane can never be
	 * reported ready, or its dev client launched, against another worktree's
	 * Metro.
	 */
	async #waitForMetro(
		lane: Lane,
		signal: AbortSignal
	): Promise<'ready' | 'gone' | 'exited' | 'timeout'> {
		this.#assertLaunchTarget(lane, signal);
		if (!(await this.#verifyRecordedMetro(lane, { fresh: true }))) {
			// No PID to wait for, one that turned out to be another process's, or
			// that of a Metro that had exited before this launch (the lane was
			// past starting: ready once, or stopped, as after a reboot): the lane
			// has no Metro, and only lane up starts one. A Metro that exits while
			// it starts is reported below as one that exited before it was ready.
			this.#assertOperationActive(signal);
			const current = this.#requireLane(lane.id);
			if (
				current.metroPid === undefined ||
				(lane.metro !== 'starting' &&
					!this.#metro.isProcessRunning(current.metroPid))
			) {
				return 'gone';
			}
		}
		const deadline = this.#now() + LANE_METRO_HEALTH_TIMEOUT_MS;
		while (this.#now() < deadline) {
			this.#assertLaunchTarget(lane, signal);
			if (
				lane.metroPid !== undefined &&
				this.#verifiedMetros.get(lane.id) === lane.metroPid &&
				(await this.#metro.isHealthy(lane.port, lane.metroPid))
			) {
				// Publish the verified packager independently of the app. A missing
				// dev client must not leave native planning waiting on a healthy Metro.
				const current = this.#assertLaunchTarget(lane, signal);
				if (current.metro !== 'ready') {
					await this.#store.upsert({ ...current, metro: 'ready' });
					this.#touch();
					this.#assertLaunchTarget(lane, signal);
				}
				return 'ready';
			}
			if (
				lane.metroPid !== undefined &&
				!this.#metro.isProcessRunning(lane.metroPid)
			) {
				return 'exited';
			}
			await sleep(HEALTH_POLL_INTERVAL_MS, signal);
		}
		return 'timeout';
	}

	/** The lane as it is now, once it is still the one the launch checked. */
	#assertLaunchTarget(lane: Lane, signal: AbortSignal): Lane {
		this.#assertOperationActive(signal);
		const current = this.#requireLane(lane.id);
		if (
			current.metroPid !== lane.metroPid ||
			current.simulatorUdid !== lane.simulatorUdid ||
			current.port !== lane.port
		) {
			throw new Error('The lane changed before its dev-client launch.');
		}
		return current;
	}

	async #verifyRecordedMetro(
		lane: Lane,
		{ fresh = false }: { fresh?: boolean } = {}
	): Promise<boolean> {
		const pid = lane.metroPid;
		if (pid === undefined || !this.#metro.isProcessRunning(pid)) {
			this.#unverifyMetro(lane.id, pid);
			return false;
		}
		if (!fresh && this.#verifiedMetros.get(lane.id) === pid) return true;
		// A fresh probe keeps the proof it re-checks until it has an answer, so
		// whatever reads the lane meanwhile sees the Metro it saw before.
		try {
			if (
				!(await this.#metro.verifyOwnership(
					pid,
					lane.port,
					laneAppDirectory(lane)
				))
			) {
				this.#unverifyMetro(lane.id, pid);
				this.#clearIdentityError(lane.id, pid);
				return false;
			}
		} catch (error) {
			this.#unverifyMetro(lane.id, pid);
			if (error instanceof NotLaneMetroError) {
				// The PID names some other process now, which proves the lane's own
				// Metro is gone, as a stop takes it. Forgetting the PID keeps that
				// process from ever being signalled and lets lane up start a new
				// Metro on the lane's port.
				this.#clearIdentityError(lane.id, pid);
				await this.#forgetRecycledMetro(lane.id, pid);
				return false;
			}
			const message = `Cannot adopt Metro for lane ${lane.id}: ${safeErrorText(error)} Lane up will retry ownership verification.`;
			const current = this.#store.get(lane.id);
			if (
				!this.#stopped &&
				current?.metroPid === pid &&
				!this.#stoppingLanes.has(lane.id)
			) {
				this.#metroIdentityErrors.set(lane.id, { pid, message });
				await this.#trackMaintenanceWrite(
					this.#store.upsert({ ...current, metro: 'starting' })
				).catch(() => undefined);
				if (!this.#stopped) this.#touch();
			}
			throw new Error(message, { cause: error });
		}
		const current = this.#store.get(lane.id);
		if (
			this.#stopped ||
			current?.metroPid !== pid ||
			this.#stoppingLanes.has(lane.id)
		) {
			this.#unverifyMetro(lane.id, pid);
			return false;
		}
		this.#verifiedMetros.set(lane.id, pid);
		this.#metroIdentityErrors.delete(lane.id);
		return true;
	}

	/**
	 * Records that the lane's Metro is gone because its PID now names another
	 * process: the lane reads stopped and keeps no PID, unless it was stopped
	 * or got a new Metro while that was being found out.
	 */
	async #forgetRecycledMetro(laneId: string, pid: number): Promise<void> {
		const current = this.#store.get(laneId);
		if (
			this.#stopped ||
			current?.metroPid !== pid ||
			this.#stoppingLanes.has(laneId)
		)
			return;
		const { metroPid: _recycled, ...rest } = current;
		await this.#trackMaintenanceWrite(
			this.#store.upsert({ ...rest, metro: 'stopped' })
		).catch(() => undefined);
		if (!this.#stopped) this.#touch();
	}

	/**
	 * Drops the proof that `pid` is the lane's Metro, and nothing else: a lane
	 * read before its Metro was replaced must not unverify the replacement.
	 */
	#unverifyMetro(laneId: string, pid: number | undefined): void {
		if (this.#verifiedMetros.get(laneId) === pid) {
			this.#verifiedMetros.delete(laneId);
		}
	}

	/** Drops the lane's adoption or cleanup refusal if it concerns `pid`. */
	#clearIdentityError(laneId: string, pid: number | undefined): void {
		if (this.#metroIdentityErrors.get(laneId)?.pid === pid) {
			this.#metroIdentityErrors.delete(laneId);
		}
	}

	#isMetroRunning(lane: Lane): boolean {
		return (
			lane.metroPid !== undefined &&
			this.#verifiedMetros.get(lane.id) === lane.metroPid &&
			this.#metro.isProcessRunning(lane.metroPid)
		);
	}

	/**
	 * The lane's worktree branch as the last worktree listing saw it; the
	 * lane's own record keeps the branch it started on.
	 */
	#currentBranch(lane: Lane): string {
		return (
			this.#worktreeCache.find(
				(worktree) => path.resolve(worktree.path) === lane.worktreePath
			)?.branch ?? lane.branch
		);
	}

	/** The lane's environment; one this build no longer lists has no metroEnv. */
	#environmentFor(lane: Lane): LaneEnvironment {
		return (
			this.#environments.find(
				(candidate) => candidate.id === lane.environment
			) ?? { id: lane.environment, portRange: [lane.port, lane.port] }
		);
	}

	/**
	 * Replaces the lane's own Metro with a fresh one on the lane's port, given
	 * `backendEnv`. The old Metro is stopped only once the supervisor proves
	 * its PID is this lane's (a refusal leaves it running and throws), and the
	 * lane stays stored the whole time, so its port stays leased.
	 */
	async #respawnMetro(
		lane: Lane,
		environment: LaneEnvironment,
		backendEnv: BackendEnv | undefined,
		signal: AbortSignal = this.#lifecycle.signal
	): Promise<Lane> {
		// A stop may remove the stored lane while its replacement spawns.
		// Keep its resources reserved until cleanup or a recovery lease wins.
		const reservation: LaneReservation = {
			appDirectory: laneAppDirectory(lane),
			simulatorUdid: lane.simulatorUdid,
			port: lane.port,
		};
		this.#reservations.add(reservation);
		try {
			return await this.#respawnMetroNow(lane, environment, backendEnv, signal);
		} finally {
			this.#reservations.delete(reservation);
		}
	}

	async #respawnMetroNow(
		lane: Lane,
		environment: LaneEnvironment,
		backendEnv: BackendEnv | undefined,
		signal: AbortSignal
	): Promise<Lane> {
		this.#assertOperationActive(signal);
		this.#requireLane(lane.id);
		// A replacement the desktop's environment would refuse to start must
		// fail before the lane's running Metro is stopped, not after.
		await this.#metro.checkStart({
			worktreePath: laneAppDirectory(lane),
			...(environment.metroEnv ? { metroEnv: environment.metroEnv } : {}),
			...(backendEnv ? { laneEnv: backendEnv } : {}),
		});
		this.#assertOperationActive(signal);
		const checked = this.#store.get(lane.id);
		if (
			!checked ||
			this.#stoppingLanes.has(lane.id) ||
			checked.metroPid !== lane.metroPid
		) {
			throw new Error(
				`Lane ${lane.id} stopped or got another Metro while this one restarted.`
			);
		}
		const pid = lane.metroPid;
		if (pid !== undefined && this.#metro.isProcessRunning(pid)) {
			await this.#recordMetroStop(
				lane,
				'Managed Metro restart to refresh its lane environment'
			);
			await this.#metro.stop(pid, lane.port, laneAppDirectory(lane));
			await this.#waitForMetroExit(pid, lane.port);
		}
		const current = this.#store.get(lane.id);
		if (
			!current ||
			this.#stoppingLanes.has(lane.id) ||
			current.metroPid !== pid
		) {
			throw new Error(
				`Lane ${lane.id} stopped or got another Metro while this one restarted.`
			);
		}
		const metroPid = await this.#spawnMetro(
			current,
			environment,
			backendEnv,
			signal
		);
		// A lane stopped while its Metro spawned leaves that Metro no one to
		// serve, so it goes too.
		const latest = this.#store.get(lane.id);
		if (
			!latest ||
			this.#stoppingLanes.has(lane.id) ||
			latest.metroPid !== pid
		) {
			await this.#cleanupUncommittedMetro({
				...current,
				metroPid,
				backendEnvHash: envFingerprint(backendEnv),
				startedAt: this.#now(),
			});
			throw new Error(`Lane ${lane.id} stopped while its Metro restarted.`);
		}
		const next: Lane = {
			...latest,
			metroPid,
			metro: 'starting',
			backendEnvHash: envFingerprint(backendEnv),
			startedAt: this.#now(),
		};
		try {
			await this.#store.upsert(next);
		} catch (error) {
			// Without a durable PID a desktop restart cannot recover this child.
			await this.#cleanupUncommittedMetro(next, safeErrorText(error));
			throw error;
		}
		this.#touch();
		return next;
	}

	/** Waits for a stopped Metro to exit and let go of the lane's port. */
	async #waitForMetroExit(pid: number, port: number): Promise<void> {
		const deadline = this.#now() + METRO_EXIT_TIMEOUT_MS;
		while (
			this.#metro.isProcessRunning(pid) ||
			!(await this.#metro.isPortFree(port))
		) {
			if (this.#now() >= deadline) {
				throw new Error(
					`Metro on port ${port} did not exit within ${METRO_EXIT_TIMEOUT_MS / 1_000}s of being stopped. The lane keeps its port; start it again once the port is free.`
				);
			}
			await sleep(METRO_EXIT_POLL_INTERVAL_MS, this.#lifecycle.signal);
		}
	}

	/**
	 * The backend policy a start or a resume runs with: what it asked for,
	 * else the environment's default from the backend port, else off. Without
	 * a backend port nothing can honour `required`, so it fails here, before
	 * anything boots.
	 */
	#backendPolicy(
		requested: LaneBackendPolicy | undefined,
		environment: LaneEnvironment
	): LaneBackendPolicy {
		const policy = requested ?? this.#defaultBackendPolicy(environment);
		if (policy === 'required' && !this.#backends) {
			throw new Error(
				'This desktop session has no local backends, so a lane cannot require one. Start it with backend auto or off.'
			);
		}
		return policy;
	}

	#defaultBackendPolicy(environment: LaneEnvironment): LaneBackendPolicy {
		try {
			return this.#backends?.defaultPolicy(environment.id) === 'auto'
				? 'auto'
				: 'off';
		} catch {
			return 'off';
		}
	}

	/** Restore only the backend hold and summary; the detached Metro stays untouched. */
	async #restoreBackend(laneId: string): Promise<void> {
		const lane = this.#store.get(laneId);
		if (
			this.#stopped ||
			!lane ||
			!this.#isMetroRunning(lane) ||
			(lane.backendPolicy !== 'auto' && lane.backendPolicy !== 'required')
		) {
			return;
		}
		const policy = lane.backendPolicy;
		const record = this.#recordBackend(
			lane.id,
			policy,
			backendSummary(policy, 'starting')
		);
		this.#touch();
		const pending = this.#ensureBackend(
			{ ...lane, branch: this.#currentBranch(lane) },
			policy,
			lane.agent,
			0
		);
		const declared = await pending.declared;
		const apply = (answer: LaneBackendLateAttach): boolean => {
			if (this.#stopped) return false;
			const current = this.#store.get(lane.id);
			if (!current || !this.#isMetroRunning(current)) {
				this.#releaseBackend(lane.id);
				return false;
			}
			if (
				current.metroPid !== lane.metroPid ||
				this.#backendRecords.get(lane.id)?.generation !== record.generation
			) {
				return false;
			}
			const read = this.#readBackend(
				lane.id,
				policy,
				this.#environmentFor(current),
				answer.summary,
				answer.laneEnv,
				declared
			);
			record.summary = read.summary;
			if (read.env) {
				if (current.backendEnvHash === envFingerprint(read.env)) {
					record.env = read.env;
					record.metro = 'unchanged';
				} else {
					record.metro = 'needs-restart';
					record.note = `The restored Metro's backend values changed or could not be verified. Run ${LANE_UP} to apply the current backend.`;
				}
			} else if (
				isYieldedSummary(read.summary) &&
				metroHasBackendEnv(current, record)
			) {
				// The app came to list a name the backend sets while the desktop
				// was away; a restore never restarts the Metro it finds. A
				// required lane's lane up is refused: its summary says what works.
				record.metro = 'needs-restart';
				record.note =
					policy === 'required'
						? backendReason(
								`Its Metro still has the local backend's values. ${read.summary.reasonText ?? ''}`.trim()
							)
						: `Its Metro still has the local backend's values. Run ${LANE_UP} to restart it without them.`;
			}
			this.#touch();
			return true;
		};
		const answer = await pending.answer;
		if (apply(answer) && answer.lateAttach) {
			void answer.lateAttach
				.catch(
					(error: unknown): LaneBackendLateAttach => ({
						summary: failedBackend(policy, safeErrorText(error)),
					})
				)
				.then((late) =>
					this.#serialize(
						laneAppDirectory(lane),
						this.#lifecycle.signal,
						async () => {
							apply(late);
						}
					)
				)
				.catch(() => undefined);
		}
	}

	/** Starts asking the backend port for a lane, unless its policy is off. */
	#beginBackend(
		target: Pick<
			Lane,
			'id' | 'worktreePath' | 'appPath' | 'branch' | 'environment'
		>,
		policy: LaneBackendPolicy,
		agent: Pick<LaneAgent, 'kind' | 'sessionId'> | undefined,
		declared?: readonly string[]
	): PendingBackend | undefined {
		return policy === 'off'
			? undefined
			: this.#ensureBackend(
					target,
					policy,
					agent,
					LANE_BACKEND_DEFAULT_WAIT_MS,
					declared
				);
	}

	/**
	 * Asks the backend port to ensure a lane's backend, starting now. Its
	 * answer never rejects: a port that throws reads as a failed backend.
	 * Without a port the backend is skipped (`required` never gets here).
	 *
	 * The ensure is detached from the request that asked: a cancelled lane up
	 * stops waiting and lets go through detachLane, while a stack already on
	 * its way keeps starting for the next lane up to attach.
	 */
	#ensureBackend(
		target: Pick<
			Lane,
			'id' | 'worktreePath' | 'appPath' | 'branch' | 'environment'
		>,
		policy: 'auto' | 'required',
		agent: Pick<LaneAgent, 'kind' | 'sessionId'> | undefined,
		waitMs: number = LANE_BACKEND_DEFAULT_WAIT_MS,
		known?: readonly string[]
	): PendingBackend {
		const port = this.#backends;
		if (!port) {
			return {
				laneId: target.id,
				policy,
				answer: Promise.resolve({
					summary: backendSummary(policy, 'skipped', {
						reason: 'disabled',
						reasonText:
							'Local backends are not available in this desktop session.',
					}),
				}),
				declared: Promise.resolve([]),
			};
		}
		const input: LaneBackendEnsureInput = {
			laneId: target.id,
			worktreePath: target.worktreePath,
			...(target.appPath ? { appPath: target.appPath } : {}),
			branch: target.branch,
			environmentId: target.environment,
			policy,
			...(agent
				? { agent: { kind: agent.kind, sessionId: agent.sessionId } }
				: {}),
			waitMs,
		};
		const failed = (error: unknown): LaneBackendEnsureResult => ({
			summary: failedBackend(
				policy,
				`The local backend could not be ensured: ${safeErrorText(error)}`
			),
		});
		const ask = (
			names: readonly string[]
		): Promise<LaneBackendEnsureResult> => {
			try {
				return port
					.ensureForLane(
						names.length > 0
							? { ...input, declaredEnvNames: [...names] }
							: input,
						this.#lifecycle.signal
					)
					.catch(failed);
			} catch (error) {
				return Promise.resolve(failed(error));
			}
		};
		// The port yields a lane whose app lists a name it maps, before it
		// starts anything for it. A new lane read the names in its preflight,
		// so its ensure begins before its Simulator boots.
		if (known) {
			return {
				laneId: target.id,
				policy,
				answer: ask(known),
				declared: Promise.resolve(known),
			};
		}
		const declared = this.#declaredEnvNames(laneAppDirectory(target));
		return { laneId: target.id, policy, answer: declared.then(ask), declared };
	}

	/**
	 * Waits for the backend at most LANE_BACKEND_DEFAULT_WAIT_MS past now,
	 * the moment a Metro is due, and decides what that Metro gets. Unless
	 * `refuse` is off, a `required` backend that cannot serve the lane and is
	 * not still starting throws a LaneBackendError.
	 */
	async #decideBackend(
		pending: PendingBackend,
		environment: LaneEnvironment,
		signal: AbortSignal,
		{ refuse = true }: { refuse?: boolean } = {}
	): Promise<BackendDecision> {
		// A port can synchronously cancel the request before the deadline
		// helper has installed its abort listener.
		this.#assertOperationActive(signal);
		const answer = await this.#untilDeadline(
			pending.answer,
			this.#now() + LANE_BACKEND_DEFAULT_WAIT_MS,
			signal
		);
		let decision: BackendDecision;
		if (!answer) {
			// Not ready in time: Metro goes without the backend's names, and
			// the answer, whenever it comes, attaches it.
			decision = {
				summary: backendSummary(pending.policy, 'starting'),
				late: pending.answer.then((late) => this.#lateAnswer(late)),
			};
		} else {
			const read = this.#readBackend(
				pending.laneId,
				pending.policy,
				environment,
				answer.summary,
				answer.laneEnv,
				await pending.declared
			);
			decision =
				read.summary.status === 'starting' && !read.env && answer.lateAttach
					? { summary: read.summary, late: answer.lateAttach }
					: read;
		}
		if (
			refuse &&
			pending.policy === 'required' &&
			!decision.env &&
			!decision.late
		) {
			throw new LaneBackendError(decision.summary);
		}
		return decision;
	}

	/** What a port's answer that came after the wait amounts to. */
	#lateAnswer(
		answer: LaneBackendEnsureResult
	): LaneBackendLateAttach | Promise<LaneBackendLateAttach> {
		if (answer.summary.status === 'starting' && answer.lateAttach) {
			return answer.lateAttach;
		}
		return {
			summary: answer.summary,
			...(answer.laneEnv ? { laneEnv: answer.laneEnv } : {}),
		};
	}

	/**
	 * Reads one answer from the backend port: the summary to record and, when
	 * the backend serves the lane now, the variables its Metro gets. A name
	 * the environment's metroEnv sets stays the environment's
	 * (`pinned-by-environment`), and a summary the lane wire would refuse, or
	 * variables Metro would refuse, read as a failed backend. `shadowed` (the
	 * app's own dotenv files win) serves an `auto` lane with a warning and
	 * never a `required` one. Values for a name the app lists in
	 * lane.envNames (`declared`) are never taken: the lane yields as the port
	 * should have, and tells the port so (#yieldBackend).
	 */
	#readBackend(
		laneId: string,
		policy: 'auto' | 'required',
		environment: LaneEnvironment,
		summary: LaneBackendSummary,
		laneEnv: BackendEnv | undefined,
		declared: readonly string[] = []
	): { summary: LaneBackendSummary; env?: BackendEnv } {
		const parsed = laneBackendSummarySchema.safeParse({ ...summary, policy });
		if (!parsed.success) {
			return {
				summary: failedBackend(
					policy,
					'The local backend answered in a form RN Devtools could not read.'
				),
			};
		}
		// Whether the launch waits and how Metro took the backend are the
		// lane's to say.
		const { launch: _launch, metro: _metro, ...read } = parsed.data;
		const serves =
			read.status === 'ready' ||
			(read.status === 'shadowed' && policy === 'auto');
		if (!serves) return { summary: read };
		const listed = Object.keys(laneEnv ?? {}).filter((name) =>
			declared.includes(name)
		);
		if (listed.length > 0) {
			this.#yieldBackend(laneId);
			return { summary: laneBackendYieldedSummary(policy, listed) };
		}
		const offered = Object.entries(laneEnv ?? {});
		const pinned = new Set(
			offered
				.filter(([name]) => environment.metroEnv?.[name] !== undefined)
				.map(([name]) => name)
		);
		const env = Object.fromEntries(
			offered.filter(([name]) => !pinned.has(name))
		);
		const problem = laneEnvProblem(env);
		if (problem) {
			return {
				summary: {
					...failedBackend(
						policy,
						`Metro would refuse the backend's app variables. ${problem}`
					),
					...(read.stackId ? { stackId: read.stackId } : {}),
				},
			};
		}
		if (pinned.size === 0) return { summary: read, env };
		return {
			summary: {
				...read,
				appEnvNames: read.appEnvNames.filter((name) => !pinned.has(name)),
				warnings: read.warnings.includes('pinned-by-environment')
					? read.warnings
					: [...read.warnings, 'pinned-by-environment'],
			},
			env,
		};
	}

	/**
	 * Records the port's latest answer for a lane, superseding any late attach
	 * still waiting on an earlier one. What the current Metro was spawned
	 * with, and a launch still held back (with its restart), carry over.
	 */
	#recordBackend(
		laneId: string,
		policy: LaneBackendPolicy,
		summary: LaneBackendSummary
	): LaneBackendRecord {
		const previous = this.#backendRecords.get(laneId);
		const record: LaneBackendRecord = {
			policy,
			summary,
			env: previous?.env,
			generation: ++this.#backendGeneration,
			deferredLaunch: previous?.deferredLaunch ?? false,
			deferredRestart: previous?.deferredRestart ?? false,
		};
		this.#backendRecords.set(laneId, record);
		return record;
	}

	/**
	 * Forgets a lane's backend and tells the port to drop the lane's hold,
	 * without waiting on it: a port that throws or rejects changes nothing
	 * for the lane.
	 */
	#releaseBackend(laneId: string): void {
		this.#backendRecords.delete(laneId);
		this.#detachBackend(laneId);
	}

	/**
	 * Lets go of the lane for the ask of a lane up that ended before it took
	 * the answer, cancelled or past its deadline while it waited or once the
	 * answer came, if the lane holds no stack: one that runs `off`, or one
	 * stored before lanes kept a policy, as at a refusal. The port may take
	 * the hold after the lane up ends, so the lane is let go of now and again
	 * once the ask settles. That second time waits behind whatever else runs
	 * for the lane's app: a later lane up that went through gave the lane its
	 * policy, and one that runs `auto` or `required` keeps its hold. The
	 * lane's record, such as a refused ask's, stays.
	 */
	#letGoOfUnansweredAsk(lane: Lane, pending: PendingBackend): void {
		const letGo = () => {
			const current = this.#store.get(lane.id);
			const running = current ? this.#runningPolicy(current) : undefined;
			if (running !== 'auto' && running !== 'required') {
				this.#detachBackend(lane.id);
			}
		};
		letGo();
		const appDirectory = path.resolve(laneAppDirectory(lane));
		const signal = this.#lifecycle.signal;
		void pending.answer
			.then(() => this.#serialize(appDirectory, signal, async () => letGo()))
			.catch(() => undefined);
	}

	/** Tells the port to drop the lane's hold; the lane's record stays. */
	#detachBackend(laneId: string): void {
		const port = this.#backends;
		if (!port) return;
		try {
			const result: unknown = port.detachLane(laneId);
			// Typed void, but an async port's rejection must not go unhandled.
			if (result instanceof Promise) result.catch(() => undefined);
		} catch {
			// The lane holds nothing whatever the backend makes of it.
		}
	}

	/**
	 * Tells the port a lane takes the backend's names from its app, so it
	 * drops the lane's hold and does not restore it, without waiting: a port
	 * that throws or rejects changes nothing for the lane, whose record stays.
	 */
	#yieldBackend(laneId: string): void {
		const port = this.#backends;
		if (!port) return;
		try {
			const result: unknown = port.yieldLane
				? port.yieldLane(laneId)
				: port.detachLane(laneId);
			// Typed void, but an async port's rejection must not go unhandled.
			if (result instanceof Promise) result.catch(() => undefined);
		} catch {
			// The lane yields whatever the backend makes of it.
		}
	}

	/** A stored lane as the wire reports it, with its backend when known. */
	#view(lane: Lane): LaneView {
		const record = this.#backendRecords.get(lane.id);
		if (!record) return lane;
		const summary = this.#describeBackend(record);
		return {
			...lane,
			backend: {
				...summary,
				...(record.note
					? {
							reasonText: backendReason(
								[
									summary.reasonText &&
									!record.note.includes(summary.reasonText)
										? summary.reasonText
										: undefined,
									record.note,
								]
									.filter(Boolean)
									.join(' ')
							),
						}
					: {}),
				...(record.deferredLaunch ? { launch: 'deferred' as const } : {}),
				...(record.metro ? { metro: record.metro } : {}),
			},
		};
	}

	/**
	 * Attaches a backend that was not ready when the lane's Metro spawned,
	 * once it is, or settles the lane without it once it failed. Queued
	 * behind whatever else runs for the lane's app, and dropped when the lane
	 * stopped or a newer answer superseded this one.
	 */
	#awaitLateAttach(
		lane: Lane,
		generation: number,
		late: Promise<LaneBackendLateAttach>
	): void {
		const appDirectory = path.resolve(laneAppDirectory(lane));
		const signal = this.#lifecycle.signal;
		void late
			.catch(
				(error: unknown): LaneBackendLateAttach => ({
					summary: failedBackend(
						'auto',
						`The local backend did not attach: ${safeErrorText(error)}`
					),
				})
			)
			.then((answer) =>
				this.#serialize(appDirectory, signal, () =>
					this.#applyLateAttach(lane.id, generation, answer, signal)
				)
			)
			.catch(() => undefined);
	}

	async #applyLateAttach(
		laneId: string,
		generation: number,
		answer: LaneBackendLateAttach,
		signal: AbortSignal
	): Promise<void> {
		// Read again: the app may have come to list a name while the stack
		// started, and its Metro would refuse a restart with that name.
		const asked = this.#store.get(laneId);
		const declared =
			asked && answer.laneEnv
				? await this.#declaredEnvNames(laneAppDirectory(asked))
				: [];
		const record = this.#backendRecords.get(laneId);
		const lane = this.#store.get(laneId);
		if (this.#stopped || !lane || record?.generation !== generation) return;
		const policy = record.policy === 'required' ? 'required' : 'auto';
		const environment = this.#environmentFor(lane);
		const read = this.#readBackend(
			laneId,
			policy,
			environment,
			answer.summary,
			answer.laneEnv,
			declared
		);
		record.summary = read.summary;
		record.metro = undefined;
		record.note = undefined;
		if (read.env) {
			await this.#attachEnv(lane, environment, record, read.env);
			// A Metro that could not take the backend keeps a held-back launch
			// held back; lane up or Restart Metro picks it up.
			if (
				record.metro !== 'needs-restart' &&
				(record.deferredLaunch ||
					(record.metro === 'restarted' && this.#reopensDevClient(lane)))
			) {
				await this.#launchInBackground(laneId, record, signal);
			}
		} else if (policy === 'required') {
			record.deferredLaunch = false;
			record.deferredRestart = false;
			await this.#stopMetroWithoutBackend(
				lane,
				record,
				isYieldedSummary(read.summary)
					? BACKEND_YIELDED_METRO_STOP
					: BACKEND_FAILED_METRO_STOP
			);
		} else if (
			isYieldedSummary(read.summary) &&
			this.#isMetroRunning(lane) &&
			metroHasBackendEnv(lane, record)
		) {
			// Its Metro still has an earlier answer's values: as at a lane up.
			// One that cannot restart says why (needs-restart) and keeps a
			// held-back launch held back.
			await this.#restartYieldedMetro(lane, environment, record, signal).catch(
				() => undefined
			);
		} else if (record.deferredLaunch) {
			// An auto lane launches without the backend, which says why.
			await this.#launchInBackground(laneId, record, signal);
		}
		this.#touch();
	}

	/**
	 * Gives a running lane's Metro the backend's values: a PID-verified
	 * restart on the lane's port, unless the current Metro was spawned with
	 * exactly these. A Metro that is gone, or a restart the supervisor
	 * refuses, marks the backend `needs-restart` with the reason instead of
	 * failing anything.
	 */
	async #attachEnv(
		lane: Lane,
		environment: LaneEnvironment,
		record: LaneBackendRecord,
		env: BackendEnv,
		signal: AbortSignal = this.#lifecycle.signal
	): Promise<void> {
		if (!this.#isMetroRunning(lane)) {
			record.metro = 'needs-restart';
			record.note = `Metro for this lane is not running. Run ${LANE_UP} to start it with the backend.`;
			return;
		}
		if (
			record.env !== undefined &&
			envFingerprint(record.env) === envFingerprint(env)
		) {
			record.metro = 'unchanged';
			return;
		}
		try {
			await this.#respawnMetro(lane, environment, env, signal);
			record.env = env;
			record.metro = 'restarted';
		} catch (error) {
			this.#assertOperationActive(signal);
			record.metro = 'needs-restart';
			record.note = backendReason(
				`Metro could not be restarted with the backend: ${safeErrorText(error)}`
			);
		}
	}

	/**
	 * Stops a `required` lane's Metro once its backend failed to attach or
	 * yielded to a name the app lists (`cause`, for the stop's diagnostics),
	 * as a lane stop does: SIGTERM, then a proven SIGKILL for one that outlives
	 * it, until it is gone. From the first signal it serves the lane no more,
	 * so nothing reads the lane as ready meanwhile, nor after a stop that
	 * failed. The lane stays listed with the reason, holding its device,
	 * until it is stopped or started again.
	 */
	async #stopMetroWithoutBackend(
		lane: Lane,
		record: LaneBackendRecord,
		cause: string
	): Promise<void> {
		const why = record.summary.reasonText
			? ` ${record.summary.reasonText}`
			: '';
		const pid = lane.metroPid;
		if (pid === undefined || !this.#metro.isProcessRunning(pid)) return;
		this.#unverifyMetro(lane.id, pid);
		let failure: unknown;
		try {
			await this.#recordMetroStop(lane, cause);
			if (!(await this.#trackMetroWork(this.#stopMetroUntilGone(lane, pid)))) {
				failure = new Error('It did not exit after SIGTERM and SIGKILL.');
			}
		} catch (error) {
			failure = error;
		}
		if (failure !== undefined) {
			record.note = backendReason(
				`The lane requires its local backend, but its Metro could not be stopped: ${safeErrorText(failure)}${why}`
			);
			return;
		}
		record.note = backendReason(
			`The lane requires its local backend, so its Metro was stopped.${why}`
		);
		const current = this.#store.get(lane.id);
		if (current?.metroPid === pid) {
			await this.#store.upsert({ ...current, metro: 'stopped' });
		}
	}

	/**
	 * Opens the dev client for a lane on the lane's own account, not the
	 * agent's; a failure is noted on the lane's backend, after what the
	 * backend itself said. Only a launch someone asked for, held back until
	 * now, boots a Simulator that has shut down meanwhile.
	 */
	async #launchInBackground(
		laneId: string,
		record: LaneBackendRecord,
		signal: AbortSignal
	): Promise<void> {
		try {
			await this.launchLane(laneId, undefined, undefined, signal, {
				wake: record.deferredLaunch,
			});
		} catch (error) {
			record.deferredLaunch = false;
			record.deferredRestart = false;
			const why = record.summary.reasonText
				? `${record.summary.reasonText} `
				: '';
			record.note = backendReason(
				`${why}The dev client did not open: ${safeErrorText(error)}`
			);
		}
	}

	/**
	 * `promise`'s value, or undefined once the injected clock reaches
	 * `deadline` first. Rejects when `signal` aborts.
	 */
	async #untilDeadline<T>(
		promise: Promise<T>,
		deadline: number,
		signal: AbortSignal
	): Promise<T | undefined> {
		let settled = false;
		const value = promise.then((result) => {
			settled = true;
			return { result };
		});
		const timeout = (async () => {
			while (!settled && this.#now() < deadline) {
				await sleep(CLOCK_POLL_INTERVAL_MS, signal);
			}
		})();
		try {
			return (await Promise.race([value, timeout]))?.result;
		} finally {
			settled = true;
		}
	}

	async #runSimulatorAction(
		action: SimulatorAction,
		signal: AbortSignal,
		warnings?: string[],
		launchTarget?: Lane
	): Promise<SimulatorJob> {
		// A stop or a Metro replacement may win while the action waits in
		// the Simulator queue. Check the lease again at the actual mutation.
		const receipt = this.#simulator.runAction(
			action,
			launchTarget
				? {
						assertLifecycleOwnership: () => {
							const current = this.#assertLaunchTarget(launchTarget, signal);
							this.#assertRequiredBackendReady(current);
						},
					}
				: undefined
		);
		if (!receipt.accepted || !receipt.jobId) {
			throw new Error(receipt.error ?? 'The Simulator action was rejected.');
		}
		const job = await waitForJob(this.#simulator, receipt.jobId, signal, {
			cancel: true,
			abortError: () => new Error(OPERATION_CANCELLED),
		});
		for (const warning of job.warnings ?? []) warn(warnings, warning);
		if (job.status !== 'complete') throw new SimulatorJobError(job);
		return job;
	}

	#requireLane(laneId: string): Lane {
		if (this.#stoppingLanes.has(laneId)) {
			// The stop keeps the lane stored until Metro is gone. A lane down on
			// it waits for the stop under way and reports how it ended.
			const stopping = this.#store.get(laneId);
			throw new Error(
				`Lane ${laneId} is stopping. Wait for that stop to finish: \`rndevtools lane --operation down --lane-id ${laneId}\` waits for it and says how it ended. Then run ${stopping ? `\`${laneUpCommand(stopping)}\`` : LANE_UP} to start the app's lane again.`
			);
		}
		const lane = this.#store.get(laneId);
		if (!lane) throw new Error(`Lane ${laneId} does not exist.`);
		return lane;
	}

	async #assertDevClientInstalled(
		lane: Lane,
		signal: AbortSignal
	): Promise<void> {
		if (!lane.bundleIdentifier) return;
		try {
			await this.#runSimulatorAction(
				{
					actionId: `lane-apps-${randomUUID()}`,
					kind: 'app.list',
					udid: lane.simulatorUdid,
				},
				signal
			);
		} catch {
			// Listing apps is advisory. If it fails, let url.open report instead.
			return;
		}
		const apps =
			this.#simulator.getState().appsByDevice[lane.simulatorUdid] ??
			this.#simulator.getState().appsByDevice[
				lane.simulatorUdid.toUpperCase()
			] ??
			[];
		const wanted = lane.bundleIdentifier.toLowerCase();
		if (apps.some((app) => app.bundleIdentifier.toLowerCase() === wanted)) {
			return;
		}
		// Only a lane with a bundle identifier is checked, so the launch after
		// the build can restart the app. A lane with no scheme names its dev
		// client's full URL in that launch, as native plan quotes it.
		const url = lane.scheme
			? ''
			: ` --url ${shellWord(laneDevClientLaunchUrl('<scheme>', lane.port))}`;
		throw new Error(
			`${lane.bundleIdentifier} is not installed on this Simulator, so there is no dev client to open. Call \`rndevtools native --operation plan --worktree ${shellWord(laneAppDirectory(lane))} --udid ${lane.simulatorUdid}\` first. Check the development identity in .rndevtools.json. Use a matching cached install when available. Follow the project's build policy if the plan confirms a miss. After installation run \`rndevtools lane --operation launch --lane-id ${lane.id}${url} --restart\`${url ? ', with <scheme> the URL scheme the app registers' : ''}. Metro on port ${lane.port} is still running.`
		);
	}

	/** Checks a requested profile exists in the signed helper's catalog. */
	#slimRequest(profileId: string): string {
		if (!this.#slimming || !this.#mutationCoordinator) {
			throw new Error(
				'Slimming is not available in this build, so --slim cannot be honoured.'
			);
		}
		const state = this.#slimming.getState();
		if (state.helper.status !== 'available') {
			throw new Error(
				state.helper.error ??
					'The SimSlim helper is unavailable, so the lane cannot slim.'
			);
		}
		if (!state.profiles.some((profile) => profile.id === profileId)) {
			const known = state.profiles.map((profile) => profile.id).join(', ');
			throw new Error(
				`Unknown SimSlim profile "${profileId}". Known profiles: ${known || 'none'}.`
			);
		}
		return profileId;
	}

	/**
	 * Runs one `profile.apply` through the SimSlim service under the shared
	 * per-Simulator mutation lease, and folds the job's outcome into the lane.
	 * A rejected or failed job never throws: Metro and the launch still happen,
	 * and the lane carries the reason.
	 */
	async #applySlim(
		udid: string,
		profileId: string,
		requester:
			| { kind: 'claude' | 'codex' | 'other'; sessionId: string }
			| undefined,
		signal: AbortSignal
	): Promise<LaneSlim> {
		const slimming = this.#slimming;
		const coordinator = this.#mutationCoordinator;
		if (!slimming || !coordinator) {
			return {
				profileId,
				status: 'skipped',
				message: 'Slimming is not available in this build.',
				updatedAt: this.#now(),
			};
		}
		try {
			return await coordinator.runExclusive(udid, signal, async (lease) => {
				await slimming.refresh();
				const receipt = slimming.runAction(
					{
						actionId: `lane-slim-${randomUUID()}`,
						kind: 'profile.apply',
						profileId,
						simulatorUdids: [udid],
						confirmation: SLIMMING_CONFIRMATIONS.apply,
						// The lane's agent is the requester, so a device another session
						// holds is refused by the slimming service's ownership check.
						...(requester ? { requester } : {}),
					},
					lease
				);
				if (!receipt.accepted || !receipt.jobId) {
					return {
						profileId,
						status: 'skipped' as const,
						message: receipt.error ?? 'SimSlim rejected the profile.',
						updatedAt: this.#now(),
					};
				}
				const job = await waitForJob(slimming, receipt.jobId, signal, {
					cancel: true,
					abortError: () => new Error(OPERATION_CANCELLED),
				});
				return {
					profileId,
					status:
						job.status === 'complete'
							? ('applied' as const)
							: ('failed' as const),
					message: job.message,
					jobId: receipt.jobId,
					updatedAt: this.#now(),
				};
			});
		} catch (error) {
			if (signal.aborted) throw error;
			return {
				profileId,
				status: 'failed',
				message: safeErrorText(error),
				updatedAt: this.#now(),
			};
		}
	}

	#agentWithTimestamp(
		agent: Pick<LaneAgent, 'kind' | 'sessionId'> | undefined
	): LaneAgent | undefined {
		return agent ? { ...agent, lastSeenAt: this.#now() } : undefined;
	}

	#touch(): void {
		this.#revision += 1;
		this.#updatedAt = this.#now();
		this.#publishedBackendsKey = this.#worktreeBackendsKey();
		const state = this.getState();
		for (const listener of this.#listeners) {
			try {
				listener(state);
			} catch {
				// One failing subscriber must not starve the others.
			}
		}
	}
}
