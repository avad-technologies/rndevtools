import type { Notification, NotificationConstructorOptions } from 'electron';
import {
	type IdleSimulatorDeviceStatus,
	type IdleSimulatorShutdownState,
	idleShutdownReason,
} from '../shared/simulator-idle-shutdown-protocol';

const NOTIFICATION_GROUP = 'simulator-idle-shutdown';

type NativeNotification = Pick<Notification, 'on' | 'show' | 'close'>;

type IdleShutdownNotifierDependencies = {
	isSupported: () => boolean;
	createNotification: (
		options: NotificationConstructorOptions
	) => NativeNotification;
	deviceName: (udid: string) => string | undefined;
	/** Takes the warning back: the idle timeout starts over. */
	recordActivity: (udid: string) => void;
	keepAwake: (udid: string, durationMinutes?: 60) => Promise<unknown>;
	showWindow: () => void;
	onLog: (level: 'info' | 'warn', message: string) => void;
	formatTime?: (at: number) => string;
};

function formatClockTime(at: number): string {
	return new Date(at).toLocaleTimeString(undefined, {
		hour: 'numeric',
		minute: '2-digit',
	});
}

/**
 * Announces an idle Simulator's shutdown as a macOS notification, since the
 * one who uses it may be looking at the device, not at RN Devtools. There is
 * one per Simulator, for as long as its warning lasts.
 */
export class IdleShutdownNotifier {
	readonly #dependencies: IdleShutdownNotifierDependencies;
	/** Also keeps each notification alive: macOS drops a collected one. */
	readonly #shown = new Map<
		string,
		{
			shutdownAt: number;
			notification: NativeNotification;
			withdrawn?: boolean;
		}
	>();
	#failureLogged = false;

	constructor(dependencies: IdleShutdownNotifierDependencies) {
		this.#dependencies = dependencies;
	}

	observe({ settings, byDevice }: IdleSimulatorShutdownState): void {
		for (const [udid, warning] of this.#shown) {
			const device = byDevice[udid];
			if (
				!warning.withdrawn &&
				device?.status === 'warning' &&
				device.shutdownAt === warning.shutdownAt
			) {
				continue;
			}
			if (!warning.withdrawn) {
				warning.withdrawn = true;
				warning.notification.close();
			}
			// SimulatorService publishes the queued job before the idle service
			// marks it as shutting down. Honor a click in flight through both
			// states while the job may still be waiting for the device lock.
			if (
				device?.status !== 'shutting-down' &&
				device?.protectionReason !== 'active-job'
			) {
				this.#shown.delete(udid);
			}
		}
		for (const device of Object.values(byDevice)) {
			if (device.status !== 'warning' || device.shutdownAt === undefined) {
				continue;
			}
			if (!this.#shown.has(device.udid)) {
				this.#announce(device, device.shutdownAt, settings.timeoutMinutes);
			}
		}
	}

	/** Takes back what is still announced: nothing shuts down after a quit. */
	stop(): void {
		for (const { notification, withdrawn } of this.#shown.values()) {
			if (!withdrawn) notification.close();
		}
		this.#shown.clear();
	}

	#announce(
		{ udid, heldVia }: IdleSimulatorDeviceStatus,
		shutdownAt: number,
		timeoutMinutes: number
	): void {
		const {
			isSupported,
			createNotification,
			deviceName,
			recordActivity,
			keepAwake,
			showWindow,
			onLog,
			formatTime = formatClockTime,
		} = this.#dependencies;
		if (!isSupported()) return;
		const name = deviceName(udid) ?? 'A Simulator';
		const failed = () =>
			onLog('warn', `Could not keep ${name} (${udid}) awake.`);
		const actions = [
			{ text: 'Still using it', run: () => recordActivity(udid) },
			{
				text: 'Keep awake for 1 hour',
				run: () => void keepAwake(udid, 60).catch(failed),
			},
			{
				text: 'Always keep awake',
				run: () => void keepAwake(udid).catch(failed),
			},
		];
		const notification = createNotification({
			title: `${name} shuts down at ${formatTime(shutdownAt)}`,
			body: idleShutdownReason(timeoutMinutes, heldVia),
			groupId: NOTIFICATION_GROUP,
			silent: true,
			actions: actions.map(({ text }) => ({ type: 'button', text })),
		});
		notification.on('action', ({ actionIndex }) => {
			if (this.#shown.get(udid)?.notification === notification) {
				actions[actionIndex]?.run();
			}
		});
		notification.on('click', showWindow);
		notification.on('failed', (_event, error) => {
			if (this.#failureLogged) return;
			this.#failureLogged = true;
			onLog('info', `macOS showed no idle Simulator warning: ${error}`);
		});
		this.#shown.set(udid, { shutdownAt, notification });
		notification.show();
	}
}
