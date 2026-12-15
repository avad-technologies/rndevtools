import { z } from 'zod';
import type { DeviceHold } from './device-hold';
import { simulatorJobIdSchema, udidSchema } from './simulator-protocol';

/**
 * Automatic shutdown of idle booted iOS Simulators.
 *
 * A booted Simulator consumes several GiB of RAM/swap even when forgotten.
 * This policy defines when RN Devtools may queue a normal, non-destructive
 * `device.shutdown` job (preserving all Simulator data — never erasing).
 *
 * Guardrails:
 * - Active work always protects a Simulator: an in-flight Simulator, Slimming,
 *   or Recipe job; a lane whose Metro is starting or ready (or a lane start
 *   reservation); a live connected app session (`online` on the broker); or
 *   any live hold (`holderLive: true`, including operator-started lanes, live
 *   Claude Code sessions, and Codex sessions active in the last 30 minutes).
 * - Confirmed dead holds (`holderLive: false` with a `releaseAt` deadline)
 *   remain protected until `releaseAt` so `DEVICE_HOLD_GRACE_MS` is honored.
 * - Unconfirmed holds (`unconfirmed: true`, or `holderLive: false` with no
 *   `releaseAt`: a Codex session outside its recent-thread window, or an
 *   `other` agent) do NOT block idle shutdown once the Simulator has had no
 *   activity for the configured timeout and no active Metro/session/job, and
 *   discovery for that agent kind is healthy. The hold record itself is
 *   retained while the Simulator is shut down to reclaim RAM, until the
 *   holder releases it or its idle window in `device-hold.ts` ends.
 * - A Simulator whose lane or claim was just released returns to the pool
 *   without waiting out the idle timeout: once nothing holds it for
 *   {@link RELEASED_SIMULATOR_SHUTDOWN_DELAY_MS} and nothing has used it since,
 *   it shuts down under every guard above. Lanes only pick shut-down devices,
 *   so a released device left booted is lost to them. The caller decides what
 *   counts as a connected session then: the app a stopped lane left running
 *   does not.
 * - When discovery for a held Simulator's agent kind is `unavailable`, clocks
 *   fail closed (`discovery-unavailable`) and the Simulator is not shut down.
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

const idleSimulatorProtectionReasonSchema = z.enum([
	'active-job',
	'active-slimming',
	'active-recipe',
	'lane-starting',
	'lane-metro',
	'connected-session',
	'live-hold',
	'abandoned-hold-grace',
	'discovery-unavailable',
]);
export type IdleSimulatorProtectionReason = z.infer<
	typeof idleSimulatorProtectionReasonSchema
>;

const idleSimulatorDeviceStatusSchema = z.strictObject({
	udid: udidSchema,
	lastActivityAt: timestampSchema,
	status: z.enum(['protected', 'idle', 'shutting-down']),
	protectionReason: idleSimulatorProtectionReasonSchema.optional(),
	/** When an unblocked idle Simulator becomes eligible for auto-shutdown. */
	idleUntilAt: timestampSchema.optional(),
	/** Whether an unconfirmed or expired dead hold is still attached to the device. */
	deadHoldPresent: z.boolean().optional(),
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
	retainedUnconfirmedHold: z.boolean().optional(),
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
	byDevice: z.record(udidSchema, idleSimulatorDeviceStatusSchema),
	recentEvents: z
		.array(idleSimulatorShutdownEventSchema)
		.max(MAX_IDLE_SHUTDOWN_EVENTS),
});
export type IdleSimulatorShutdownState = z.infer<
	typeof idleSimulatorShutdownStateSchema
>;

export type SimulatorIdleShutdownBridge = {
	getIdleSimulatorShutdownState: () => Promise<IdleSimulatorShutdownState>;
	subscribeIdleSimulatorShutdownState: (
		listener: (state: IdleSimulatorShutdownState) => void
	) => () => void;
	setIdleSimulatorShutdownSettings: (
		settings: IdleSimulatorShutdownSettings
	) => Promise<IdleSimulatorShutdownState>;
};

export type IdleSimulatorEvaluationInput = Readonly<{
	udid: string;
	now: number;
	timeoutMs: number;
	lastActivityAt: number;
	lane?:
		| Readonly<{
				starting?: boolean | undefined;
				metro: 'starting' | 'ready' | 'stopped';
		  }>
		| undefined;
	hold?: DeviceHold | undefined;
	discovery: Readonly<{
		claude: 'ok' | 'unavailable';
		codex: 'ok' | 'unavailable';
	}>;
	hasOnlineSession: boolean;
	hasActiveSimulatorJob: boolean;
	hasActiveSlimmingJob: boolean;
	hasActiveRecipeRun: boolean;
	/** True when an automated idle-shutdown job is already queued or running for this UDID. */
	shutdownPending?: boolean;
	/**
	 * When the Simulator's last lane or claim was released, if nothing has
	 * used it since. It may then shut down `releaseDelayMs` after that.
	 */
	releasedAt?: number | undefined;
	releaseDelayMs?: number | undefined;
}>;

export type IdleSimulatorEvaluation =
	| Readonly<{
			eligible: false;
			status: 'shutting-down';
			/** Whether the Simulator is actively busy and should keep advancing lastActivityAt. */
			keepsActive: false;
			deadHoldPresent: boolean;
	  }>
	| Readonly<{
			eligible: false;
			status: 'protected';
			protectionReason: IdleSimulatorProtectionReason;
			/**
			 * Active work (running Metro, connected session, active jobs) advances
			 * `lastActivityAt` so a Simulator gets a full idle window after the work
			 * ends. Passive waits (abandoned grace, discovery unavailable, or a live
			 * hold with no running Metro/session) protect without resetting the
			 * device's real last-activity timestamp.
			 */
			keepsActive: boolean;
			deadHoldPresent: boolean;
	  }>
	| Readonly<{
			eligible: false;
			status: 'idle';
			keepsActive: false;
			idleMs: number;
			idleUntilAt: number;
			deadHoldPresent: boolean;
	  }>
	| Readonly<{
			eligible: true;
			status: 'idle';
			keepsActive: false;
			idleMs: number;
			idleUntilAt: number;
			retainedUnconfirmedHold: boolean;
			expiredConfirmedClaim: boolean;
			/** Eligible because its hold was released, before the idle timeout. */
			released: boolean;
			deadHoldPresent: boolean;
	  }>;

/**
 * Pure policy evaluation for one booted Simulator. Shared by the background
 * sweeper, the pre-execution `assertLifecycleOwnership` guard, and state
 * projections for the UI.
 */
export function evaluateBootedSimulatorIdle(
	input: IdleSimulatorEvaluationInput
): IdleSimulatorEvaluation {
	const {
		now,
		timeoutMs,
		lastActivityAt,
		lane,
		hold,
		discovery,
		hasOnlineSession,
		hasActiveSimulatorJob,
		hasActiveSlimmingJob,
		hasActiveRecipeRun,
		shutdownPending = false,
		releasedAt,
		releaseDelayMs = RELEASED_SIMULATOR_SHUTDOWN_DELAY_MS,
	} = input;
	const deadHoldPresent = Boolean(hold && !hold.holderLive);

	if (shutdownPending) {
		return {
			eligible: false,
			status: 'shutting-down',
			keepsActive: false,
			deadHoldPresent,
		};
	}
	if (hasActiveSimulatorJob) {
		return {
			eligible: false,
			status: 'protected',
			protectionReason: 'active-job',
			keepsActive: true,
			deadHoldPresent,
		};
	}
	if (hasActiveSlimmingJob) {
		return {
			eligible: false,
			status: 'protected',
			protectionReason: 'active-slimming',
			keepsActive: true,
			deadHoldPresent,
		};
	}
	if (hasActiveRecipeRun) {
		return {
			eligible: false,
			status: 'protected',
			protectionReason: 'active-recipe',
			keepsActive: true,
			deadHoldPresent,
		};
	}
	if (lane?.starting) {
		return {
			eligible: false,
			status: 'protected',
			protectionReason: 'lane-starting',
			keepsActive: true,
			deadHoldPresent,
		};
	}
	if (lane && (lane.metro === 'starting' || lane.metro === 'ready')) {
		return {
			eligible: false,
			status: 'protected',
			protectionReason: 'lane-metro',
			keepsActive: true,
			deadHoldPresent,
		};
	}
	if (hasOnlineSession) {
		return {
			eligible: false,
			status: 'protected',
			protectionReason: 'connected-session',
			keepsActive: true,
			deadHoldPresent,
		};
	}
	if (hold) {
		if (hold.holderLive) {
			return {
				eligible: false,
				status: 'protected',
				protectionReason: 'live-hold',
				keepsActive: false,
				deadHoldPresent: false,
			};
		}
		if (
			hold.holder &&
			((hold.holder.kind === 'claude' && discovery.claude === 'unavailable') ||
				(hold.holder.kind === 'codex' && discovery.codex === 'unavailable'))
		) {
			return {
				eligible: false,
				status: 'protected',
				protectionReason: 'discovery-unavailable',
				keepsActive: false,
				deadHoldPresent: true,
			};
		}
		if (
			hold.unconfirmed !== true &&
			hold.releaseAt !== undefined &&
			now < hold.releaseAt
		) {
			return {
				eligible: false,
				status: 'protected',
				protectionReason: 'abandoned-hold-grace',
				keepsActive: false,
				deadHoldPresent: true,
			};
		}
	}

	const idleMs = Math.max(0, Math.round(now - lastActivityAt));
	// A released Simulator nothing holds goes back to the pool soon after.
	const releaseUntilAt =
		releasedAt !== undefined && !hold ? releasedAt + releaseDelayMs : undefined;
	const idleUntilAt =
		releaseUntilAt === undefined
			? lastActivityAt + timeoutMs
			: Math.min(lastActivityAt + timeoutMs, releaseUntilAt);
	const released =
		releaseUntilAt !== undefined && now >= releaseUntilAt && idleMs < timeoutMs;
	if (idleMs >= timeoutMs || released) {
		const retainedUnconfirmedHold = Boolean(
			hold &&
				!hold.holderLive &&
				(hold.releaseAt === undefined ||
					(hold.unconfirmed === true && now < hold.releaseAt))
		);
		const expiredConfirmedClaim = Boolean(
			hold &&
				hold.via === 'claim' &&
				!hold.holderLive &&
				hold.releaseAt !== undefined &&
				now >= hold.releaseAt
		);
		return {
			eligible: true,
			status: 'idle',
			keepsActive: false,
			idleMs,
			idleUntilAt,
			retainedUnconfirmedHold,
			expiredConfirmedClaim,
			released,
			deadHoldPresent,
		};
	}

	return {
		eligible: false,
		status: 'idle',
		keepsActive: false,
		idleMs,
		idleUntilAt,
		deadHoldPresent,
	};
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
		case 'lane-metro':
			return 'Active lane Metro';
		case 'connected-session':
			return 'Connected app session';
		case 'live-hold':
			return 'Live hold';
		case 'abandoned-hold-grace':
			return 'Abandoned hold grace period';
		case 'discovery-unavailable':
			return 'Agent discovery unavailable';
	}
}
