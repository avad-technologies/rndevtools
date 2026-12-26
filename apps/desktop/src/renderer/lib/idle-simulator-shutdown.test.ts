import { afterEach, describe, expect, it, vi } from 'vitest';
import {
	DEFAULT_IDLE_SIMULATOR_SHUTDOWN_SETTINGS,
	type IdleSimulatorDeviceStatus,
	type IdleSimulatorShutdownState,
	type SimulatorIdleShutdownBridge,
} from '../../shared/simulator-idle-shutdown-protocol';
import { formatClock } from './format';
import {
	idleShutdownDeviceSummary,
	idleShutdownStatusPill,
	isSimulatorKeptAwake,
	markSimulatorInUse,
	setSimulatorKeepAwake,
	shutdownCountdown,
	startIdleSimulatorShutdown,
	warnedSimulators,
} from './idle-simulator-shutdown';

const UDID = 'AAAAAAAA-2222-3333-4444-555555555555';
const OTHER_UDID = 'BBBBBBBB-2222-3333-4444-555555555555';
const MINUTE = 60_000;

function makeState(
	device?: Partial<IdleSimulatorDeviceStatus>,
	overrides: Partial<IdleSimulatorShutdownState> = {}
): IdleSimulatorShutdownState {
	return {
		revision: 1,
		updatedAt: 0,
		settings: DEFAULT_IDLE_SIMULATOR_SHUTDOWN_SETTINGS,
		keepAwake: [],
		byDevice: device
			? {
					[UDID]: { udid: UDID, lastActivityAt: 0, status: 'idle', ...device },
				}
			: {},
		recentEvents: [],
		...overrides,
	};
}

describe('idle simulator shutdown presentation helpers', () => {
	it('formats the Settings status pill for enabled and disabled states', () => {
		expect(
			idleShutdownStatusPill({ enabled: true, timeoutMinutes: 30 })
		).toEqual({ label: 'On · 30 min', tone: 'success' });
		expect(
			idleShutdownStatusPill({ enabled: false, timeoutMinutes: 45 })
		).toEqual({ label: 'Off', tone: 'default' });
	});

	it('matches wake deadlines even when a lane normalizes the inventory ID', () => {
		const mixed = UDID.replace('AA', 'Aa');
		const state = makeState(undefined, {
			byDevice: {
				[mixed]: {
					udid: mixed,
					lastActivityAt: 0,
					status: 'protected',
					snoozedUntil: 60 * MINUTE,
				},
			},
		});
		expect(idleShutdownDeviceSummary(state, UDID, 0)).toBe(
			`Kept awake until ${formatClock(60 * MINUTE)}`
		);
	});

	it('describes when each Simulator shuts down, and why it does not', () => {
		const summary = (state: IdleSimulatorShutdownState, minutes: number) =>
			idleShutdownDeviceSummary(state, UDID, minutes * MINUTE);
		expect(
			summary(
				makeState(undefined, {
					settings: { enabled: false, timeoutMinutes: 30 },
				}),
				10
			)
		).toBe('Off');
		expect(summary(makeState(), 10)).toBe('After 30 min without use');
		expect(summary(makeState(undefined, { keepAwake: [UDID] }), 10)).toBe(
			'Never · kept awake'
		);
		expect(
			summary(
				makeState({ status: 'protected', protectionReason: 'kept-awake' }),
				10
			)
		).toBe('Never · kept awake');
		expect(
			summary(
				makeState({ status: 'protected', protectionReason: 'active-job' }),
				10
			)
		).toBe('Not now · Simulator job running');
		// The warning comes at 30 min, the shutdown 5 min later.
		expect(summary(makeState({ idleUntilAt: 30 * MINUTE }), 12)).toBe(
			'Shuts down in 23 min unless used'
		);
		// Not announced yet, though its timeout is over.
		expect(summary(makeState({ idleUntilAt: 30 * MINUTE }), 40)).toBe(
			'Shuts down in 5 min unless used'
		);
		expect(
			summary(makeState({ status: 'warning', shutdownAt: 35 * MINUTE }), 31)
		).toBe('Shuts down in 4 min unless used');
		expect(
			summary(makeState({ status: 'warning', shutdownAt: 35 * MINUTE }), 40)
		).toBe('Shuts down now unless used');
		expect(summary(makeState({ status: 'shutting-down' }), 31)).toBe(
			'Shutting down…'
		);
	});

	it('lists only announced shutdowns, the next one first', () => {
		const state = makeState({ status: 'warning', shutdownAt: 9 * MINUTE }, {});
		state.byDevice[OTHER_UDID] = {
			udid: OTHER_UDID,
			lastActivityAt: 0,
			status: 'warning',
			shutdownAt: 4 * MINUTE,
			heldVia: 'lane',
		};
		expect(warnedSimulators(state).map(({ udid }) => udid)).toEqual([
			OTHER_UDID,
			UDID,
		]);
		expect(
			warnedSimulators(makeState({ status: 'idle', shutdownAt: MINUTE }))
		).toEqual([]);
		expect(shutdownCountdown(MINUTE, 0)).toBe('in 1 min');
		expect(shutdownCountdown(MINUTE, MINUTE)).toBe('now');
	});

	it('matches kept-awake Simulators whatever the case of their identifier', () => {
		const state = makeState(undefined, { keepAwake: [UDID] });
		expect(isSimulatorKeptAwake(state, UDID.toLowerCase())).toBe(true);
		expect(isSimulatorKeptAwake(state, OTHER_UDID)).toBe(false);
	});

	it('distinguishes the temporary deadline from a permanent exception even with other work in progress', () => {
		const snoozedUntil = 60 * MINUTE;
		const state = makeState({
			status: 'protected',
			protectionReason: 'active-job',
			snoozedUntil,
		});
		expect(idleShutdownDeviceSummary(state, UDID, 0)).toBe(
			`Kept awake until ${formatClock(snoozedUntil)}`
		);
		expect(isSimulatorKeptAwake(state, UDID)).toBe(false);
	});
});

describe('idle simulator shutdown requests', () => {
	afterEach(() => vi.unstubAllGlobals());

	function connect() {
		const bridge = {
			getIdleSimulatorShutdownState: vi.fn(async () => makeState()),
			subscribeIdleSimulatorShutdownState: vi.fn(() => () => undefined),
			setIdleSimulatorShutdownSettings: vi.fn(async () => makeState()),
			setSimulatorKeepAwake: vi.fn(async () =>
				makeState(undefined, { keepAwake: [UDID] })
			),
			markSimulatorInUse: vi.fn(async () => makeState()),
		} satisfies SimulatorIdleShutdownBridge;
		vi.stubGlobal('window', { rnDevtools: bridge });
		startIdleSimulatorShutdown();
		return bridge;
	}

	it('sends keep-awake and in-use requests, and reports a refused one', async () => {
		const bridge = connect();
		await expect(setSimulatorKeepAwake(UDID, true)).resolves.toBe(true);
		expect(bridge.setSimulatorKeepAwake).toHaveBeenCalledWith({
			udid: UDID,
			keepAwake: true,
		});
		await expect(setSimulatorKeepAwake(UDID, true, 60)).resolves.toBe(true);
		expect(bridge.setSimulatorKeepAwake).toHaveBeenLastCalledWith({
			udid: UDID,
			keepAwake: true,
			durationMinutes: 60,
		});
		await expect(markSimulatorInUse(UDID)).resolves.toBe(true);
		expect(bridge.markSimulatorInUse).toHaveBeenCalledWith(UDID);

		bridge.setSimulatorKeepAwake.mockRejectedValueOnce(new Error('Disk full'));
		await expect(setSimulatorKeepAwake(UDID, false)).resolves.toBe(false);
	});

	it('sends nothing without the desktop bridge', async () => {
		vi.stubGlobal('window', {});
		startIdleSimulatorShutdown();
		await expect(setSimulatorKeepAwake(UDID, true)).resolves.toBe(false);
		await expect(markSimulatorInUse(UDID)).resolves.toBe(false);
	});
});
