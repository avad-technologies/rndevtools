import { describe, expect, it } from 'vitest';
import {
	DEFAULT_IDLE_SIMULATOR_SHUTDOWN_MINUTES,
	DEFAULT_IDLE_SIMULATOR_SHUTDOWN_SETTINGS,
	evaluateBootedSimulatorIdle,
	IDLE_SHUTDOWN_OVERDUE_MS,
	IDLE_SHUTDOWN_WARNING_MS,
	idleProtectionLabel,
	idleSimulatorShutdownSettingsSchema,
	idleSimulatorShutdownStateSchema,
	keepAwakeSimulatorsSchema,
	MAX_IDLE_SIMULATOR_SHUTDOWN_MINUTES,
	MAX_KEEP_AWAKE_SIMULATORS,
	MIN_IDLE_SIMULATOR_SHUTDOWN_MINUTES,
	parseIdleShutdownMinutesInput,
	RELEASED_SIMULATOR_SHUTDOWN_DELAY_MS,
	simulatorKeepAwakeRequestSchema,
} from './simulator-idle-shutdown-protocol';

const UDID = '11111111-2222-3333-4444-555555555555';
const MINUTE = 60_000;
const BASE_INPUT = {
	now: 60 * MINUTE,
	timeoutMs: 30 * MINUTE,
	lastActivityAt: 20 * MINUTE,
	hasActiveSimulatorJob: false,
	hasActiveSlimmingJob: false,
	hasActiveRecipeRun: false,
	laneStarting: false,
	keptAwake: false,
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

	it('announces an idle simulator first and makes it eligible after the warning', () => {
		expect(
			evaluateBootedSimulatorIdle({ ...BASE_INPUT, now: 49 * MINUTE })
		).toEqual({
			eligible: false,
			status: 'idle',
			idleMs: 29 * MINUTE,
			idleUntilAt: 50 * MINUTE,
			warningDue: false,
		});
		expect(
			evaluateBootedSimulatorIdle({ ...BASE_INPUT, now: 50 * MINUTE })
		).toEqual({
			eligible: false,
			status: 'idle',
			idleMs: 30 * MINUTE,
			idleUntilAt: 50 * MINUTE,
			warningDue: true,
		});

		const warned = { ...BASE_INPUT, warnedAt: 50 * MINUTE };
		const shutdownAt = 50 * MINUTE + IDLE_SHUTDOWN_WARNING_MS;
		expect(
			evaluateBootedSimulatorIdle({ ...warned, now: shutdownAt - 1 })
		).toEqual({
			eligible: false,
			status: 'warning',
			idleMs: shutdownAt - 1 - 20 * MINUTE,
			shutdownAt,
		});
		expect(evaluateBootedSimulatorIdle({ ...warned, now: shutdownAt })).toEqual(
			{
				eligible: true,
				status: 'warning',
				idleMs: 35 * MINUTE,
				shutdownAt,
				released: false,
			}
		);
	});

	it('counts the warning time from the warning, so a late one still gives notice', () => {
		// The Mac slept through the timeout and warned once it was awake again.
		expect(
			evaluateBootedSimulatorIdle({
				...BASE_INPUT,
				now: 500 * MINUTE,
				warnedAt: 499 * MINUTE,
			})
		).toMatchObject({
			eligible: false,
			status: 'warning',
			shutdownAt: 499 * MINUTE + IDLE_SHUTDOWN_WARNING_MS,
		});
	});

	it('announces a long overdue shutdown anew, since the Mac slept through the warning', () => {
		const warned = { ...BASE_INPUT, warnedAt: 50 * MINUTE };
		const latest =
			50 * MINUTE + IDLE_SHUTDOWN_WARNING_MS + IDLE_SHUTDOWN_OVERDUE_MS;
		expect(
			evaluateBootedSimulatorIdle({ ...warned, now: latest })
		).toMatchObject({ eligible: true, status: 'warning' });
		expect(
			evaluateBootedSimulatorIdle({ ...warned, now: latest + 1 })
		).toMatchObject({
			eligible: false,
			status: 'idle',
			idleUntilAt: 50 * MINUTE,
			warningDue: true,
		});
	});

	it('takes a warning back once something uses the simulator or the timeout grows', () => {
		const warned = {
			...BASE_INPUT,
			now: 60 * MINUTE,
			warnedAt: 50 * MINUTE,
		};
		expect(
			evaluateBootedSimulatorIdle({ ...warned, lastActivityAt: 52 * MINUTE })
		).toMatchObject({
			eligible: false,
			status: 'idle',
			idleUntilAt: 82 * MINUTE,
			warningDue: false,
		});
		expect(
			evaluateBootedSimulatorIdle({ ...warned, timeoutMs: 60 * MINUTE })
		).toMatchObject({
			eligible: false,
			status: 'idle',
			idleUntilAt: 80 * MINUTE,
			warningDue: false,
		});
		// Idle all over again: the old warning does not count for the new one.
		expect(
			evaluateBootedSimulatorIdle({
				...warned,
				now: 82 * MINUTE,
				lastActivityAt: 52 * MINUTE,
			})
		).toMatchObject({ eligible: false, status: 'idle', warningDue: true });
	});

	it('shuts a released simulator down after the release delay, without a warning', () => {
		const releasedAt = 55 * MINUTE;
		const due = releasedAt + RELEASED_SIMULATOR_SHUTDOWN_DELAY_MS;
		const released = { ...BASE_INPUT, lastActivityAt: 54 * MINUTE, releasedAt };
		expect(evaluateBootedSimulatorIdle({ ...released, now: due - 1 })).toEqual({
			eligible: false,
			status: 'idle',
			idleMs: due - 1 - 54 * MINUTE,
			shutdownAt: due,
			warningDue: false,
		});
		expect(evaluateBootedSimulatorIdle({ ...released, now: due })).toEqual({
			eligible: true,
			status: 'idle',
			idleMs: due - 54 * MINUTE,
			shutdownAt: due,
			released: true,
		});
		// It said it was done, so an older warning changes nothing.
		expect(
			evaluateBootedSimulatorIdle({
				...released,
				now: due,
				lastActivityAt: 10 * MINUTE,
				warnedAt: 54 * MINUTE,
			})
		).toMatchObject({ eligible: true, released: true });
	});

	it.each([
		['hasActiveSimulatorJob', 'active-job'],
		['hasActiveSlimmingJob', 'active-slimming'],
		['hasActiveRecipeRun', 'active-recipe'],
		['laneStarting', 'lane-starting'],
	] as const)(
		'protects a simulator while %s, and counts it as use',
		(field, reason) => {
			for (const state of [
				{},
				{ warnedAt: 50 * MINUTE },
				{ releasedAt: 50 * MINUTE },
			]) {
				expect(
					evaluateBootedSimulatorIdle({
						...BASE_INPUT,
						...state,
						[field]: true,
					})
				).toEqual({
					eligible: false,
					status: 'protected',
					protectionReason: reason,
					keepsActive: true,
				});
			}
		}
	);

	it('protects a simulator the operator keeps awake without calling it used', () => {
		for (const state of [
			{},
			{ warnedAt: 50 * MINUTE },
			{ releasedAt: 50 * MINUTE },
		]) {
			expect(
				evaluateBootedSimulatorIdle({
					...BASE_INPUT,
					...state,
					keptAwake: true,
				})
			).toEqual({
				eligible: false,
				status: 'protected',
				protectionReason: 'kept-awake',
				keepsActive: false,
			});
		}
		// Work in progress is the better reason while there is some.
		expect(
			evaluateBootedSimulatorIdle({
				...BASE_INPUT,
				keptAwake: true,
				hasActiveSimulatorJob: true,
			})
		).toMatchObject({ protectionReason: 'active-job', keepsActive: true });
	});

	it('reports a queued automatic shutdown before anything else', () => {
		expect(
			evaluateBootedSimulatorIdle({
				...BASE_INPUT,
				shutdownPending: true,
				hasActiveSimulatorJob: true,
			})
		).toEqual({ eligible: false, status: 'shutting-down' });
	});

	it('validates custom minutes input and formats protection labels', () => {
		expect(parseIdleShutdownMinutesInput(' 30 ')).toEqual({ minutes: 30 });
		expect(parseIdleShutdownMinutesInput('5')).toEqual({ minutes: 5 });
		expect(parseIdleShutdownMinutesInput('1440')).toEqual({ minutes: 1440 });
		expect(parseIdleShutdownMinutesInput('4').error).toBeDefined();
		expect(parseIdleShutdownMinutesInput('0').error).toBeDefined();
		expect(parseIdleShutdownMinutesInput('1441').error).toBeDefined();
		expect(parseIdleShutdownMinutesInput('abc').error).toBeDefined();
		expect(idleProtectionLabel('lane-starting')).toBe('Lane starting');
		expect(idleProtectionLabel('kept-awake')).toBe('Kept awake');
	});

	it('validates wire state shape strictly', () => {
		expect(
			idleSimulatorShutdownStateSchema.parse({
				revision: 1,
				updatedAt: 1_000,
				settings: DEFAULT_IDLE_SIMULATOR_SHUTDOWN_SETTINGS,
				keepAwake: [UDID],
				byDevice: {
					[UDID]: {
						udid: UDID,
						lastActivityAt: 500,
						status: 'warning',
						shutdownAt: 500 + 35 * MINUTE,
						heldVia: 'lane',
					},
				},
				recentEvents: [],
			})
		).toMatchObject({ revision: 1, keepAwake: [UDID] });
		expect(
			simulatorKeepAwakeRequestSchema.safeParse({
				udid: 'not-a-udid',
				keepAwake: true,
			}).success
		).toBe(false);
		expect(
			keepAwakeSimulatorsSchema.safeParse(
				Array.from({ length: MAX_KEEP_AWAKE_SIMULATORS + 1 }, () => UDID)
			).success
		).toBe(false);
	});
});
