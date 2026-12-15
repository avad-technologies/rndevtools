import { describe, expect, it } from 'vitest';
import {
	DEFAULT_IDLE_SIMULATOR_SHUTDOWN_MINUTES,
	DEFAULT_IDLE_SIMULATOR_SHUTDOWN_SETTINGS,
	evaluateBootedSimulatorIdle,
	idleProtectionLabel,
	idleSimulatorShutdownSettingsSchema,
	idleSimulatorShutdownStateSchema,
	MAX_IDLE_SIMULATOR_SHUTDOWN_MINUTES,
	MIN_IDLE_SIMULATOR_SHUTDOWN_MINUTES,
	parseIdleShutdownMinutesInput,
	RELEASED_SIMULATOR_SHUTDOWN_DELAY_MS,
} from './simulator-idle-shutdown-protocol';

const UDID = '11111111-2222-3333-4444-555555555555';
const MINUTE = 60_000;
const BASE_INPUT = {
	udid: UDID,
	now: 60 * MINUTE,
	timeoutMs: 30 * MINUTE,
	lastActivityAt: 20 * MINUTE,
	discovery: { claude: 'ok' as const, codex: 'ok' as const },
	hasOnlineSession: false,
	hasActiveSimulatorJob: false,
	hasActiveSlimmingJob: false,
	hasActiveRecipeRun: false,
};

describe('simulator idle shutdown protocol', () => {
	it('defaults to enabled with a 30-minute timeout and validates bounds strictly', () => {
		expect(DEFAULT_IDLE_SIMULATOR_SHUTDOWN_MINUTES).toBe(30);
		expect(DEFAULT_IDLE_SIMULATOR_SHUTDOWN_SETTINGS).toEqual({
			enabled: true,
			timeoutMinutes: 30,
		});
		expect(
			idleSimulatorShutdownSettingsSchema.parse({
				enabled: false,
				timeoutMinutes: MIN_IDLE_SIMULATOR_SHUTDOWN_MINUTES,
			})
		).toEqual({ enabled: false, timeoutMinutes: 5 });
		expect(
			idleSimulatorShutdownSettingsSchema.parse({
				enabled: true,
				timeoutMinutes: MAX_IDLE_SIMULATOR_SHUTDOWN_MINUTES,
			})
		).toEqual({ enabled: true, timeoutMinutes: 1_440 });

		for (const invalid of [
			{ enabled: true, timeoutMinutes: 0 },
			{ enabled: true, timeoutMinutes: 4 },
			{ enabled: true, timeoutMinutes: 1_441 },
			{ enabled: true, timeoutMinutes: 30.5 },
			{ enabled: true, timeoutMinutes: 30, extra: true },
		]) {
			expect(
				idleSimulatorShutdownSettingsSchema.safeParse(invalid).success
			).toBe(false);
		}
	});

	it('marks an unheld booted simulator eligible once idle reaches the configured timeout', () => {
		const notYet = evaluateBootedSimulatorIdle({
			...BASE_INPUT,
			now: 49 * MINUTE,
			lastActivityAt: 20 * MINUTE,
		});
		expect(notYet).toEqual({
			eligible: false,
			status: 'idle',
			keepsActive: false,
			idleMs: 29 * MINUTE,
			idleUntilAt: 50 * MINUTE,
			deadHoldPresent: false,
		});

		const exact = evaluateBootedSimulatorIdle({
			...BASE_INPUT,
			now: 50 * MINUTE,
			lastActivityAt: 20 * MINUTE,
		});
		expect(exact).toEqual({
			eligible: true,
			status: 'idle',
			keepsActive: false,
			idleMs: 30 * MINUTE,
			idleUntilAt: 50 * MINUTE,
			retainedUnconfirmedHold: false,
			expiredConfirmedClaim: false,
			released: false,
			deadHoldPresent: false,
		});
	});

	it('shuts a released simulator down after the release delay unless it is held again', () => {
		const releasedAt = 55 * MINUTE;
		const releaseInput = {
			...BASE_INPUT,
			now: releasedAt + RELEASED_SIMULATOR_SHUTDOWN_DELAY_MS - 1,
			lastActivityAt: 54 * MINUTE,
			releasedAt,
		};
		expect(evaluateBootedSimulatorIdle(releaseInput)).toEqual({
			eligible: false,
			status: 'idle',
			keepsActive: false,
			idleMs: releaseInput.now - 54 * MINUTE,
			idleUntilAt: releasedAt + RELEASED_SIMULATOR_SHUTDOWN_DELAY_MS,
			deadHoldPresent: false,
		});

		const due = releasedAt + RELEASED_SIMULATOR_SHUTDOWN_DELAY_MS;
		expect(
			evaluateBootedSimulatorIdle({ ...releaseInput, now: due })
		).toMatchObject({
			eligible: true,
			released: true,
			idleUntilAt: due,
			retainedUnconfirmedHold: false,
		});

		// Held again: the release no longer counts.
		expect(
			evaluateBootedSimulatorIdle({
				...releaseInput,
				now: due,
				hold: {
					simulatorUdid: UDID,
					via: 'lane',
					holder: { kind: 'claude', sessionId: 'sess-new' },
					holderLive: true,
				},
			})
		).toMatchObject({ eligible: false, protectionReason: 'live-hold' });

		// Work on the device still protects it.
		expect(
			evaluateBootedSimulatorIdle({
				...releaseInput,
				now: due,
				hasActiveSimulatorJob: true,
			})
		).toMatchObject({ eligible: false, protectionReason: 'active-job' });

		// Past the idle timeout it is an ordinary idle shutdown.
		expect(
			evaluateBootedSimulatorIdle({
				...releaseInput,
				now: 90 * MINUTE,
			})
		).toMatchObject({ eligible: true, released: false });
	});

	it('protects simulators with active work and advances their activity window', () => {
		expect(
			evaluateBootedSimulatorIdle({
				...BASE_INPUT,
				hasActiveSimulatorJob: true,
			})
		).toMatchObject({
			eligible: false,
			status: 'protected',
			protectionReason: 'active-job',
			keepsActive: true,
		});
		expect(
			evaluateBootedSimulatorIdle({
				...BASE_INPUT,
				hasActiveSlimmingJob: true,
			})
		).toMatchObject({
			eligible: false,
			status: 'protected',
			protectionReason: 'active-slimming',
			keepsActive: true,
		});
		expect(
			evaluateBootedSimulatorIdle({
				...BASE_INPUT,
				hasActiveRecipeRun: true,
			})
		).toMatchObject({
			eligible: false,
			status: 'protected',
			protectionReason: 'active-recipe',
			keepsActive: true,
		});
		expect(
			evaluateBootedSimulatorIdle({
				...BASE_INPUT,
				lane: { starting: true, metro: 'stopped' },
			})
		).toMatchObject({
			eligible: false,
			status: 'protected',
			protectionReason: 'lane-starting',
			keepsActive: true,
		});
		expect(
			evaluateBootedSimulatorIdle({
				...BASE_INPUT,
				lane: { metro: 'ready' },
			})
		).toMatchObject({
			eligible: false,
			status: 'protected',
			protectionReason: 'lane-metro',
			keepsActive: true,
		});
		expect(
			evaluateBootedSimulatorIdle({
				...BASE_INPUT,
				hasOnlineSession: true,
			})
		).toMatchObject({
			eligible: false,
			status: 'protected',
			protectionReason: 'connected-session',
			keepsActive: true,
		});
	});

	it('protects live holds, abandoned grace periods, and unavailable discovery', () => {
		expect(
			evaluateBootedSimulatorIdle({
				...BASE_INPUT,
				hold: {
					simulatorUdid: UDID,
					via: 'claim',
					holder: { kind: 'claude', sessionId: 'sess-1' },
					holderLive: true,
				},
			})
		).toMatchObject({
			eligible: false,
			status: 'protected',
			protectionReason: 'live-hold',
			keepsActive: false,
		});

		expect(
			evaluateBootedSimulatorIdle({
				...BASE_INPUT,
				now: 60 * MINUTE,
				hold: {
					simulatorUdid: UDID,
					via: 'claim',
					holder: { kind: 'claude', sessionId: 'sess-1' },
					holderLive: false,
					abandonedSince: 55 * MINUTE,
					releaseAt: 65 * MINUTE,
				},
			})
		).toMatchObject({
			eligible: false,
			status: 'protected',
			protectionReason: 'abandoned-hold-grace',
			keepsActive: false,
			deadHoldPresent: true,
		});

		expect(
			evaluateBootedSimulatorIdle({
				...BASE_INPUT,
				discovery: { claude: 'ok', codex: 'unavailable' },
				hold: {
					simulatorUdid: UDID,
					via: 'claim',
					holder: { kind: 'codex', sessionId: 'mcp-codex' },
					holderLive: false,
				},
			})
		).toMatchObject({
			eligible: false,
			status: 'protected',
			protectionReason: 'discovery-unavailable',
			keepsActive: false,
			deadHoldPresent: true,
		});
	});

	it('never treats an idle Codex or other hold as a grace period, but waits out the idle timeout', () => {
		const hold = {
			simulatorUdid: UDID,
			via: 'claim' as const,
			holder: { kind: 'codex' as const, sessionId: 'mcp-codex' },
			holderLive: false,
			unconfirmed: true as const,
			abandonedSince: 40 * MINUTE,
			releaseAt: 40 * MINUTE + 24 * 60 * MINUTE,
		};
		expect(
			evaluateBootedSimulatorIdle({
				...BASE_INPUT,
				now: 49 * MINUTE,
				hold,
				releasedAt: 45 * MINUTE,
			})
		).toMatchObject({ eligible: false, status: 'idle' });
		expect(evaluateBootedSimulatorIdle({ ...BASE_INPUT, hold })).toMatchObject({
			eligible: true,
			released: false,
			retainedUnconfirmedHold: true,
			expiredConfirmedClaim: false,
		});
	});

	it('allows idle shutdown for stale unconfirmed Codex/MCP claims and expired confirmed claims', () => {
		expect(
			evaluateBootedSimulatorIdle({
				...BASE_INPUT,
				hold: {
					simulatorUdid: UDID,
					via: 'claim',
					holder: { kind: 'codex', sessionId: 'mcp-codex' },
					holderLive: false,
				},
			})
		).toMatchObject({
			eligible: true,
			retainedUnconfirmedHold: true,
			expiredConfirmedClaim: false,
			deadHoldPresent: true,
		});

		expect(
			evaluateBootedSimulatorIdle({
				...BASE_INPUT,
				now: 70 * MINUTE,
				hold: {
					simulatorUdid: UDID,
					via: 'claim',
					holder: { kind: 'claude', sessionId: 'sess-dead' },
					holderLive: false,
					abandonedSince: 55 * MINUTE,
					releaseAt: 65 * MINUTE,
				},
			})
		).toMatchObject({
			eligible: true,
			retainedUnconfirmedHold: false,
			expiredConfirmedClaim: true,
			deadHoldPresent: true,
		});
	});

	it('validates custom minutes input and formats protection labels', () => {
		expect(parseIdleShutdownMinutesInput(' 30 ')).toEqual({ minutes: 30 });
		expect(parseIdleShutdownMinutesInput('5')).toEqual({ minutes: 5 });
		expect(parseIdleShutdownMinutesInput('1440')).toEqual({ minutes: 1440 });
		expect(parseIdleShutdownMinutesInput('4').error).toBeDefined();
		expect(parseIdleShutdownMinutesInput('0').error).toBeDefined();
		expect(parseIdleShutdownMinutesInput('1441').error).toBeDefined();
		expect(parseIdleShutdownMinutesInput('abc').error).toBeDefined();
		expect(idleProtectionLabel('lane-metro')).toBe('Active lane Metro');
		expect(idleProtectionLabel('connected-session')).toBe(
			'Connected app session'
		);
	});

	it('validates wire state shape strictly', () => {
		expect(
			idleSimulatorShutdownStateSchema.parse({
				revision: 1,
				updatedAt: 1_000,
				settings: DEFAULT_IDLE_SIMULATOR_SHUTDOWN_SETTINGS,
				byDevice: {
					[UDID]: {
						udid: UDID,
						lastActivityAt: 500,
						status: 'idle',
						idleUntilAt: 500 + 30 * MINUTE,
					},
				},
				recentEvents: [],
			})
		).toMatchObject({ revision: 1 });
	});
});
