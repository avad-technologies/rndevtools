import { EventEmitter } from 'node:events';
import type { Notification, NotificationConstructorOptions } from 'electron';
import { describe, expect, it, vi } from 'vitest';
import {
	DEFAULT_IDLE_SIMULATOR_SHUTDOWN_SETTINGS,
	type IdleSimulatorDeviceStatus,
	type IdleSimulatorShutdownState,
} from '../shared/simulator-idle-shutdown-protocol';
import { IdleShutdownNotifier } from './idle-shutdown-notifier';

const UDID_A = '11111111-2222-3333-4444-555555555555';
const UDID_B = '22222222-3333-4444-5555-666666666666';

class FakeNotification extends EventEmitter {
	readonly show = vi.fn();
	readonly close = vi.fn();
	constructor(readonly options: NotificationConstructorOptions) {
		super();
	}
}

function warning(
	udid: string,
	shutdownAt: number,
	heldVia?: IdleSimulatorDeviceStatus['heldVia']
): IdleSimulatorDeviceStatus {
	return {
		udid,
		lastActivityAt: 0,
		status: 'warning',
		shutdownAt,
		...(heldVia ? { heldVia } : {}),
	};
}

function makeState(
	...devices: IdleSimulatorDeviceStatus[]
): IdleSimulatorShutdownState {
	return {
		revision: 1,
		updatedAt: 0,
		settings: DEFAULT_IDLE_SIMULATOR_SHUTDOWN_SETTINGS,
		keepAwake: [],
		byDevice: Object.fromEntries(
			devices.map((device) => [device.udid, device])
		),
		recentEvents: [],
	};
}

function setup({ isSupported = true } = {}) {
	const notifications: FakeNotification[] = [];
	const ports = {
		recordActivity: vi.fn(),
		keepAwake: vi.fn(async () => undefined),
		showWindow: vi.fn(),
		onLog: vi.fn(),
	};
	const notifier = new IdleShutdownNotifier({
		isSupported: () => isSupported,
		createNotification: (options) => {
			const notification = new FakeNotification(options);
			notifications.push(notification);
			return notification as unknown as Notification;
		},
		deviceName: (udid) => (udid === UDID_A ? 'Test Phone' : undefined),
		formatTime: (at) => `time ${at}`,
		...ports,
	});
	return { notifier, notifications, ...ports };
}

describe('IdleShutdownNotifier', () => {
	it('announces each warned Simulator once, with what outlasts the shutdown', () => {
		const h = setup();
		h.notifier.observe(
			makeState({ udid: UDID_A, lastActivityAt: 0, status: 'idle' })
		);
		expect(h.notifications).toEqual([]);

		const state = makeState(warning(UDID_A, 500, 'lane'), warning(UDID_B, 900));
		h.notifier.observe(state);
		h.notifier.observe({ ...state, revision: 2 });
		expect(h.notifications.map(({ options }) => options)).toMatchObject([
			{
				title: 'Test Phone shuts down at time 500',
				body: 'No use seen for 30 min. Its lane and Metro keep running.',
				actions: [
					{ type: 'button', text: 'Still using it' },
					{ type: 'button', text: 'Keep awake for 1 hour' },
					{ type: 'button', text: 'Always keep awake' },
				],
			},
			{
				title: 'A Simulator shuts down at time 900',
				body: 'No use seen for 30 min. Its apps and data are kept.',
			},
		]);
		for (const notification of h.notifications) {
			expect(notification.show).toHaveBeenCalledTimes(1);
			expect(notification.close).not.toHaveBeenCalled();
		}
	});

	it('takes the notification back when the Simulator is used, kept awake or shut down', () => {
		const h = setup();
		const outcomes: IdleSimulatorDeviceStatus[][] = [
			[{ udid: UDID_A, lastActivityAt: 400, status: 'idle' }],
			[
				{
					udid: UDID_A,
					lastActivityAt: 0,
					status: 'protected',
					protectionReason: 'kept-awake',
				},
			],
			[{ udid: UDID_A, lastActivityAt: 0, status: 'shutting-down' }],
			[],
		];
		for (const [index, devices] of outcomes.entries()) {
			h.notifier.observe(makeState(warning(UDID_A, 500)));
			expect(h.notifications).toHaveLength(index + 1);
			h.notifier.observe(makeState(...devices));
			expect(h.notifications.at(-1)?.close).toHaveBeenCalledTimes(1);
		}
	});

	it('announces again when a later warning replaces one it still shows', () => {
		const h = setup();
		h.notifier.observe(makeState(warning(UDID_A, 500)));
		h.notifier.observe(makeState(warning(UDID_A, 9_000)));
		expect(h.notifications).toHaveLength(2);
		expect(h.notifications[0]?.close).toHaveBeenCalledTimes(1);
		expect(h.notifications[1]?.close).not.toHaveBeenCalled();
		h.notifications[0]?.emit('action', { actionIndex: 1 });
		expect(h.keepAwake).not.toHaveBeenCalled();
	});

	it('honors a click in flight while the shutdown queues, then drops it after the Simulator shuts down', () => {
		const h = setup();
		const device = { udid: UDID_A, lastActivityAt: 0 };
		h.notifier.observe(makeState(warning(UDID_A, 500)));
		const [notification] = h.notifications;
		h.notifier.observe(
			makeState({
				...device,
				status: 'protected',
				protectionReason: 'active-job',
			})
		);
		h.notifier.observe(makeState({ ...device, status: 'shutting-down' }));
		expect(notification?.close).toHaveBeenCalledTimes(1);
		notification?.emit('action', { actionIndex: 1 });
		expect(h.keepAwake).toHaveBeenCalledWith(UDID_A, 60);

		h.notifier.observe(makeState());
		notification?.emit('action', { actionIndex: 1 });
		expect(h.keepAwake).toHaveBeenCalledTimes(1);
	});

	it('acts on its buttons, and opens the window when clicked', async () => {
		const h = setup();
		h.notifier.observe(makeState(warning(UDID_A, 500)));
		const [notification] = h.notifications;

		notification?.emit('action', { actionIndex: 0 });
		expect(h.recordActivity).toHaveBeenCalledWith(UDID_A);
		expect(h.keepAwake).not.toHaveBeenCalled();

		notification?.emit('action', { actionIndex: 1 });
		expect(h.keepAwake).toHaveBeenCalledWith(UDID_A, 60);

		h.keepAwake.mockRejectedValueOnce(new Error('Disk full'));
		notification?.emit('action', { actionIndex: 2 });
		expect(h.keepAwake).toHaveBeenCalledWith(UDID_A);
		await vi.waitFor(() =>
			expect(h.onLog).toHaveBeenCalledWith(
				'warn',
				`Could not keep Test Phone (${UDID_A}) awake.`
			)
		);

		expect(h.showWindow).not.toHaveBeenCalled();
		notification?.emit('click', {});
		expect(h.showWindow).toHaveBeenCalledTimes(1);
	});

	it('logs only the first notification macOS refuses, and tries it once', () => {
		const h = setup();
		const state = makeState(warning(UDID_A, 500), warning(UDID_B, 900));
		h.notifier.observe(state);
		for (const notification of h.notifications) {
			notification.emit('failed', {}, 'not signed');
		}
		h.notifier.observe(state);
		expect(h.notifications).toHaveLength(2);
		expect(h.onLog.mock.calls).toEqual([
			['info', 'macOS showed no idle Simulator warning: not signed'],
		]);
	});

	it('shows nothing where notifications are unsupported, and takes all back on quit', () => {
		const unsupported = setup({ isSupported: false });
		unsupported.notifier.observe(makeState(warning(UDID_A, 500)));
		expect(unsupported.notifications).toEqual([]);

		const h = setup();
		h.notifier.observe(makeState(warning(UDID_A, 500), warning(UDID_B, 900)));
		h.notifier.stop();
		for (const notification of h.notifications) {
			expect(notification.close).toHaveBeenCalledTimes(1);
		}
	});
});
