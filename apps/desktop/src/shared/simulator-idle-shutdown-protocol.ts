import { z } from 'zod';
import { simulatorJobIdSchema, udidSchema } from './simulator-protocol';

/**
 * Automatic shutdown of idle booted iOS Simulators.
 *
 * A booted Simulator consumes several GiB of RAM/swap even when forgotten.
 * This policy defines when RN Devtools may queue a normal, non-destructive
 * `device.shutdown` job (preserving all Simulator data — never erasing).
 *
 * Guardrails:
 * - Use keeps a Simulator awake, not ownership. A running Metro, a connected
 *   app, a lane or a claim says that someone started something, not that
 *   anyone still uses it, so none of them blocks the idle timeout. All of
 *   them outlast the shutdown: the lane keeps its Metro, port and device, the
 *   claim keeps its holder, and the Simulator boots again on its next use.
 * - Work in progress always protects a Simulator: an in-flight Simulator job
 *   (a recording included), a Slimming job, a Recipe run, or a lane start.
 * - A Simulator the operator keeps awake is never shut down here.
 * - An idle Simulator is warned about first, and shuts down only
 *   {@link IDLE_SHUTDOWN_WARNING_MS} after that warning, so a Mac that slept
 *   through the timeout still warns once it wakes. One that slept through the
 *   warning warns again. Any use in between takes the warning back.
 * - A Simulator whose lane or claim was just released returns to the pool
 *   without waiting out the idle timeout, and without a warning, since its
 *   holder said it was done: once nothing holds it for
 *   {@link RELEASED_SIMULATOR_SHUTDOWN_DELAY_MS} and nothing has used it since,
 *   it shuts down under the guards above. Lanes only pick shut-down devices,
 *   so a released device left booted is lost to them.
 */

export const DEFAULT_IDLE_SIMULATOR_SHUTDOWN_MINUTES = 30;
export const MIN_IDLE_SIMULATOR_SHUTDOWN_MINUTES = 5;
export const MAX_IDLE_SIMULATOR_SHUTDOWN_MINUTES = 1_440;
export const IDLE_SIMULATOR_SHUTDOWN_PRESET_MINUTES = [
	15, 30, 60, 120,
] as const;
export const MAX_IDLE_SHUTDOWN_EVENTS = 20;
/**
 * How long a Simulator stays booted after its last hold is released. A lane
 * that is stopped and started again on the same device takes it back first.
 */
export const RELEASED_SIMULATOR_SHUTDOWN_DELAY_MS = 30_000;
/** How long an idle Simulator stays booted after its shutdown is announced. */
export const IDLE_SHUTDOWN_WARNING_MS = 5 * 60_000;
/**
 * How late an announced shutdown may still happen. A sweep runs every minute,
 * so the Mac slept through one later than this, and it is announced anew.
 */
export const IDLE_SHUTDOWN_OVERDUE_MS = 2 * 60_000;
/** The most Simulators the operator can keep awake at once. */
export const MAX_KEEP_AWAKE_SIMULATORS = 64;

const MAX_SHORT_TEXT = 4 * 1024;
const identifierSchema = z.string().trim().min(1).max(256);
const shortTextSchema = z.string().max(MAX_SHORT_TEXT);
const timestampSchema = z.number().finite().nonnegative();

export const idleSimulatorShutdownSettingsSchema = z.strictObject({
	enabled: z.boolean(),
	timeoutMinutes: z
		.number()
		.int()
		.min(MIN_IDLE_SIMULATOR_SHUTDOWN_MINUTES)
		.max(MAX_IDLE_SIMULATOR_SHUTDOWN_MINUTES),
});
export type IdleSimulatorShutdownSettings = z.infer<
	typeof idleSimulatorShutdownSettingsSchema
>;

export const DEFAULT_IDLE_SIMULATOR_SHUTDOWN_SETTINGS: IdleSimulatorShutdownSettings =
	{
		enabled: true,
		timeoutMinutes: DEFAULT_IDLE_SIMULATOR_SHUTDOWN_MINUTES,
	};

export const keepAwakeSimulatorsSchema = z
	.array(udidSchema)
	.max(MAX_KEEP_AWAKE_SIMULATORS);

export const simulatorKeepAwakeRequestSchema = z
	.strictObject({
		udid: udidSchema,
		keepAwake: z.boolean(),
		/** Omit for permanent Keep awake. */
		durationMinutes: z.literal(60).optional(),
	})
	.refine(
		({ keepAwake, durationMinutes }) =>
			keepAwake || durationMinutes === undefined,
		{
			message: 'A duration requires Keep awake.',
		}
	);
export type SimulatorKeepAwakeRequest = z.infer<
	typeof simulatorKeepAwakeRequestSchema
>;

const idleSimulatorProtectionReasonSchema = z.enum([
	'active-job',
	'active-slimming',
	'active-recipe',
	'lane-starting',
	'kept-awake',
]);
export type IdleSimulatorProtectionReason = z.infer<
	typeof idleSimulatorProtectionReasonSchema
>;

const idleSimulatorDeviceStatusSchema = z.strictObject({
	udid: udidSchema,
	lastActivityAt: timestampSchema,
	status: z.enum(['protected', 'idle', 'warning', 'shutting-down']),
	protectionReason: idleSimulatorProtectionReasonSchema.optional(),
	/** Kept awake for this boot until this time, even during other work. */
	snoozedUntil: timestampSchema.optional(),
	/** When the idle timeout ends and the shutdown is announced. */
	idleUntilAt: timestampSchema.optional(),
	/** When an announced or released Simulator shuts down unless it is used. */
	shutdownAt: timestampSchema.optional(),
	/** What holds the Simulator, and still does once it is shut down. */
	heldVia: z.enum(['lane', 'claim']).optional(),
});
export type IdleSimulatorDeviceStatus = z.infer<
	typeof idleSimulatorDeviceStatusSchema
>;

const idleSimulatorShutdownEventSchema = z.strictObject({
	id: identifierSchema,
	udid: udidSchema,
	deviceName: shortTextSchema,
	triggeredAt: timestampSchema,
	completedAt: timestampSchema.optional(),
	idleMs: z.number().int().nonnegative(),
	timeoutMinutes: z
		.number()
		.int()
		.min(MIN_IDLE_SIMULATOR_SHUTDOWN_MINUTES)
		.max(MAX_IDLE_SIMULATOR_SHUTDOWN_MINUTES),
	jobId: simulatorJobIdSchema.optional(),
	status: z.enum(['queued', 'complete', 'cancelled', 'failed']),
	message: shortTextSchema,
	/** What held the Simulator, and still does. */
	heldVia: z.enum(['lane', 'claim']).optional(),
	/** `released` when the shutdown followed a hold's release, not the idle timeout. */
	trigger: z.enum(['idle', 'released']).optional(),
});
export type IdleSimulatorShutdownEvent = z.infer<
	typeof idleSimulatorShutdownEventSchema
>;

export const idleSimulatorShutdownStateSchema = z.strictObject({
	revision: z.number().int().nonnegative(),
	updatedAt: timestampSchema,
	settings: idleSimulatorShutdownSettingsSchema,
	/** Simulators the operator keeps awake permanently, booted or not. */
	keepAwake: keepAwakeSimulatorsSchema,
	byDevice: z.record(udidSchema, idleSimulatorDeviceStatusSchema),
	recentEvents: z
		.array(idleSimulatorShutdownEventSchema)
		.max(MAX_IDLE_SHUTDOWN_EVENTS),
});
export type IdleSimulatorShutdownState = z.infer<
	typeof idleSimulatorShutdownStateSchema
>;

/** Inventory preserves the spelling returned by CoreSimulator. Lanes may normalize it. */
export function idleStatusForDevice(
	{ byDevice }: Pick<IdleSimulatorShutdownState, 'byDevice'>,
	udid: string
): IdleSimulatorDeviceStatus | undefined {
	const key = udid.toUpperCase();
	return (
		byDevice[udid] ??
		byDevice[key] ??
		Object.values(byDevice).find((device) => device.udid.toUpperCase() === key)
	);
}

export type SimulatorIdleShutdownBridge = {
	getIdleSimulatorShutdownState: () => Promise<IdleSimulatorShutdownState>;
	subscribeIdleSimulatorShutdownState: (
		listener: (state: IdleSimulatorShutdownState) => void
	) => () => void;
	setIdleSimulatorShutdownSettings: (
		settings: IdleSimulatorShutdownSettings
	) => Promise<IdleSimulatorShutdownState>;
	setSimulatorKeepAwake: (
		request: SimulatorKeepAwakeRequest
	) => Promise<IdleSimulatorShutdownState>;
	/** Counts as use of the Simulator: its idle timeout starts over. */
	markSimulatorInUse: (udid: string) => Promise<IdleSimulatorShutdownState>;
};

export type IdleSimulatorEvaluationInput = Readonly<{
	now: number;
	timeoutMs: number;
	lastActivityAt: number;
	hasActiveSimulatorJob: boolean;
	hasActiveSlimmingJob: boolean;
	hasActiveRecipeRun: boolean;
	laneStarting: boolean;
	keptAwake: boolean;
	/** True when an automated idle-shutdown job is already queued or running for this UDID. */
	shutdownPending?: boolean;
	/** When the operator was last warned that this Simulator shuts down. */
	warnedAt?: number | undefined;
	/**
	 * When the Simulator's last lane or claim was released, if nothing has
	 * used or held it since. It shuts down `RELEASED_SIMULATOR_SHUTDOWN_DELAY_MS`
	 * after that.
	 */
	releasedAt?: number | undefined;
}>;

export type IdleSimulatorEvaluation =
	| Readonly<{ eligible: false; status: 'shutting-down' }>
	| Readonly<{
			eligible: false;
			status: 'protected';
			protectionReason: IdleSimulatorProtectionReason;
			/**
			 * Work in progress advances `lastActivityAt`, so a Simulator gets a
			 * full idle window after the work ends. Keeping one awake protects it
			 * without pretending that anyone used it.
			 */
			keepsActive: boolean;
	  }>
	| Readonly<{
			eligible: false;
			status: 'idle';
			idleMs: number;
			/** Absent for a released Simulator, which does not wait out the timeout. */
			idleUntilAt?: number;
			/** Set for a released Simulator only. */
			shutdownAt?: number;
			/** The timeout is over: announce the shutdown before it happens. */
			warningDue: boolean;
	  }>
	| Readonly<{
			eligible: false;
			status: 'warning';
			idleMs: number;
			shutdownAt: number;
	  }>
	| Readonly<{
			eligible: true;
			status: 'idle' | 'warning';
			idleMs: number;
			shutdownAt: number;
			/** Eligible because its hold was released, not because it was idle. */
			released: boolean;
	  }>;

function workInProgress(
	input: IdleSimulatorEvaluationInput
): IdleSimulatorProtectionReason | undefined {
	if (input.hasActiveSimulatorJob) return 'active-job';
	if (input.hasActiveSlimmingJob) return 'active-slimming';
	if (input.hasActiveRecipeRun) return 'active-recipe';
	if (input.laneStarting) return 'lane-starting';
	return undefined;
}

/**
 * Pure policy evaluation for one booted Simulator. Shared by the background
 * sweeper, the pre-execution `assertLifecycleOwnership` guard, and state
 * projections for the UI.
 */
export function evaluateBootedSimulatorIdle(
	input: IdleSimulatorEvaluationInput
): IdleSimulatorEvaluation {
	const { now, timeoutMs, lastActivityAt, releasedAt, warnedAt } = input;
	if (input.shutdownPending) {
		return { eligible: false, status: 'shutting-down' };
	}
	const work = workInProgress(input);
	if (work) {
		return {
			eligible: false,
			status: 'protected',
			protectionReason: work,
			keepsActive: true,
		};
	}
	if (input.keptAwake) {
		return {
			eligible: false,
			status: 'protected',
			protectionReason: 'kept-awake',
			keepsActive: false,
		};
	}

	const idleMs = Math.max(0, Math.round(now - lastActivityAt));
	if (releasedAt !== undefined) {
		const shutdownAt = releasedAt + RELEASED_SIMULATOR_SHUTDOWN_DELAY_MS;
		return now >= shutdownAt
			? { eligible: true, status: 'idle', idleMs, shutdownAt, released: true }
			: {
					eligible: false,
					status: 'idle',
					idleMs,
					shutdownAt,
					warningDue: false,
				};
	}

	const idleUntilAt = lastActivityAt + timeoutMs;
	// A warning from before the last use, or before a longer timeout would have
	// ended, announced a shutdown that did not happen. So did one slept through.
	if (
		warnedAt === undefined ||
		warnedAt < idleUntilAt ||
		now > warnedAt + IDLE_SHUTDOWN_WARNING_MS + IDLE_SHUTDOWN_OVERDUE_MS
	) {
		return {
			eligible: false,
			status: 'idle',
			idleMs,
			idleUntilAt,
			warningDue: now >= idleUntilAt,
		};
	}
	const shutdownAt = warnedAt + IDLE_SHUTDOWN_WARNING_MS;
	return now >= shutdownAt
		? { eligible: true, status: 'warning', idleMs, shutdownAt, released: false }
		: { eligible: false, status: 'warning', idleMs, shutdownAt };
}

/** Validates a renderer minutes field against the shared settings schema. */
export function parseIdleShutdownMinutesInput(
	value: string
):
	| { minutes: number; error?: undefined }
	| { minutes?: undefined; error: string } {
	const trimmed = value.trim();
	if (!/^\d{1,5}$/.test(trimmed)) {
		return {
			error: `Enter a whole number from ${MIN_IDLE_SIMULATOR_SHUTDOWN_MINUTES} to ${MAX_IDLE_SIMULATOR_SHUTDOWN_MINUTES} minutes.`,
		};
	}
	const minutes = Number(trimmed);
	if (
		!Number.isInteger(minutes) ||
		minutes < MIN_IDLE_SIMULATOR_SHUTDOWN_MINUTES ||
		minutes > MAX_IDLE_SIMULATOR_SHUTDOWN_MINUTES
	) {
		return {
			error: `Choose between ${MIN_IDLE_SIMULATOR_SHUTDOWN_MINUTES} and ${MAX_IDLE_SIMULATOR_SHUTDOWN_MINUTES} minutes.`,
		};
	}
	return { minutes };
}

/**
 * Why an idle Simulator is about to shut down, and what outlasts it. It says
 * what was seen, since taps made in another app never reach RN Devtools.
 */
export function idleShutdownReason(
	timeoutMinutes: number,
	heldVia: IdleSimulatorDeviceStatus['heldVia']
): string {
	const kept =
		heldVia === 'lane'
			? 'Its lane and Metro keep running.'
			: heldVia === 'claim'
				? 'Its claim is kept.'
				: 'Its apps and data are kept.';
	return `No use seen for ${timeoutMinutes} min. ${kept}`;
}

/** Human-readable explanation for why a booted Simulator is currently protected. */
export function idleProtectionLabel(
	reason: IdleSimulatorProtectionReason
): string {
	switch (reason) {
		case 'active-job':
			return 'Simulator job running';
		case 'active-slimming':
			return 'Slimming job running';
		case 'active-recipe':
			return 'Recipe run in progress';
		case 'lane-starting':
			return 'Lane starting';
		case 'kept-awake':
			return 'Kept awake';
	}
}
