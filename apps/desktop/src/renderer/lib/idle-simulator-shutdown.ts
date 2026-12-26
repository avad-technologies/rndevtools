import { useSyncExternalStore } from 'react';
import { formatClock } from '@/lib/format';
import { errorText } from '@/lib/runtime-action';
import { formatHoldDuration } from '../../shared/device-hold';
import {
	DEFAULT_IDLE_SIMULATOR_SHUTDOWN_SETTINGS,
	IDLE_SHUTDOWN_WARNING_MS,
	type IdleSimulatorDeviceStatus,
	type IdleSimulatorShutdownSettings,
	type IdleSimulatorShutdownState,
	idleProtectionLabel,
	idleSimulatorShutdownSettingsSchema,
	idleStatusForDevice,
	type SimulatorIdleShutdownBridge,
} from '../../shared/simulator-idle-shutdown-protocol';

export type IdleSimulatorShutdownSnapshot = {
	state: IdleSimulatorShutdownState;
	available: boolean;
	saving: boolean;
	error: string | null;
};

const EMPTY_STATE: IdleSimulatorShutdownState = {
	revision: 0,
	updatedAt: 0,
	settings: DEFAULT_IDLE_SIMULATOR_SHUTDOWN_SETTINGS,
	keepAwake: [],
	byDevice: {},
	recentEvents: [],
};

function resolveBridge(): SimulatorIdleShutdownBridge | null {
	if (typeof window === 'undefined') return null;
	const candidate = window.rnDevtools as
		| Partial<SimulatorIdleShutdownBridge>
		| undefined;
	if (
		typeof candidate?.getIdleSimulatorShutdownState === 'function' &&
		typeof candidate.subscribeIdleSimulatorShutdownState === 'function' &&
		typeof candidate.setIdleSimulatorShutdownSettings === 'function' &&
		typeof candidate.setSimulatorKeepAwake === 'function' &&
		typeof candidate.markSimulatorInUse === 'function'
	) {
		return candidate as SimulatorIdleShutdownBridge;
	}
	return null;
}

let bridge: SimulatorIdleShutdownBridge | null = null;
let unsubscribe: (() => void) | null = null;
let snapshot: IdleSimulatorShutdownSnapshot = {
	state: EMPTY_STATE,
	available: false,
	saving: false,
	error: null,
};
let latestRequest = 0;
const listeners = new Set<() => void>();

function publish(next: Partial<IdleSimulatorShutdownSnapshot>): void {
	snapshot = { ...snapshot, ...next };
	for (const listener of listeners) {
		try {
			listener();
		} catch {
			// A failing subscriber must not disrupt state propagation.
		}
	}
}

export function startIdleSimulatorShutdown(): void {
	if (unsubscribe) {
		try {
			unsubscribe();
		} catch {
			// Ignore disposer failures on restart.
		}
		unsubscribe = null;
	}
	bridge = resolveBridge();
	publish({ available: bridge !== null, error: null });
	if (!bridge) return;
	try {
		unsubscribe = bridge.subscribeIdleSimulatorShutdownState((nextState) => {
			if (nextState.revision >= snapshot.state.revision) {
				publish({ state: nextState, error: null });
			}
		});
	} catch (error) {
		publish({ error: errorText(error) });
	}
	void bridge.getIdleSimulatorShutdownState().then(
		(nextState) => {
			if (nextState.revision >= snapshot.state.revision) {
				publish({ state: nextState, error: null });
			}
		},
		(error: unknown) => {
			publish({ error: errorText(error) });
		}
	);
}

export async function updateIdleSimulatorShutdownSettings(
	nextSettings: IdleSimulatorShutdownSettings
): Promise<boolean> {
	if (!bridge) return false;
	const parsed = idleSimulatorShutdownSettingsSchema.parse(nextSettings);
	const request = ++latestRequest;
	const previousState = snapshot.state;
	publish({
		saving: true,
		error: null,
		state: { ...snapshot.state, settings: parsed },
	});
	try {
		const saved = await bridge.setIdleSimulatorShutdownSettings(parsed);
		if (request === latestRequest) {
			publish({
				saving: false,
				error: null,
				state:
					saved.revision >= snapshot.state.revision
						? saved
						: { ...snapshot.state, settings: saved.settings },
			});
		}
		return true;
	} catch (error) {
		if (request === latestRequest) {
			publish({
				saving: false,
				state: previousState,
				error: errorText(error),
			});
		}
		return false;
	}
}

/** Applies a change main answers with its new state; false when it failed. */
async function applyChange(
	change: (
		target: SimulatorIdleShutdownBridge
	) => Promise<IdleSimulatorShutdownState>
): Promise<boolean> {
	if (!bridge) return false;
	try {
		const next = await change(bridge);
		publish(
			next.revision >= snapshot.state.revision
				? { state: next, error: null }
				: { error: null }
		);
		return true;
	} catch (error) {
		publish({ error: errorText(error) });
		return false;
	}
}

export function setSimulatorKeepAwake(
	udid: string,
	keepAwake: boolean,
	durationMinutes?: 60
): Promise<boolean> {
	return applyChange((target) =>
		target.setSimulatorKeepAwake({
			udid,
			keepAwake,
			...(durationMinutes !== undefined ? { durationMinutes } : {}),
		})
	);
}

/** Someone still uses this Simulator: its idle timeout starts over. */
export function markSimulatorInUse(udid: string): Promise<boolean> {
	return applyChange((target) => target.markSimulatorInUse(udid));
}

function subscribe(listener: () => void): () => void {
	listeners.add(listener);
	return () => {
		listeners.delete(listener);
	};
}

export function useIdleSimulatorShutdown(): IdleSimulatorShutdownSnapshot {
	const read = () => snapshot;
	return useSyncExternalStore(subscribe, read, read);
}

export function isSimulatorKeptAwake(
	{ keepAwake }: Pick<IdleSimulatorShutdownState, 'keepAwake'>,
	udid: string
): boolean {
	return keepAwake.includes(udid.toUpperCase());
}

/** The Simulators about to shut down for inactivity, the next one first. */
export function warnedSimulators({
	byDevice,
}: Pick<IdleSimulatorShutdownState, 'byDevice'>): (IdleSimulatorDeviceStatus & {
	shutdownAt: number;
})[] {
	return Object.values(byDevice)
		.flatMap((device) =>
			device.status === 'warning' && device.shutdownAt !== undefined
				? [{ ...device, shutdownAt: device.shutdownAt }]
				: []
		)
		.sort((left, right) => left.shutdownAt - right.shutdownAt);
}

/** `in 4 min`, or `now` once the time has come. */
export function shutdownCountdown(shutdownAt: number, now: number): string {
	return shutdownAt > now
		? `in ${formatHoldDuration(shutdownAt - now)}`
		: 'now';
}

/** Human-readable idle auto-shutdown status for one Simulator in Fleet TargetDetail. */
export function idleShutdownDeviceSummary(
	state: Pick<
		IdleSimulatorShutdownState,
		'settings' | 'keepAwake' | 'byDevice'
	>,
	udid: string,
	now: number
): string {
	const { settings } = state;
	const device = idleStatusForDevice(state, udid);
	if (device?.snoozedUntil !== undefined) {
		return `Kept awake until ${formatClock(device.snoozedUntil)}`;
	}
	if (!settings.enabled) return 'Off';
	if (!device) {
		return isSimulatorKeptAwake(state, udid)
			? 'Never · kept awake'
			: `After ${settings.timeoutMinutes} min without use`;
	}
	if (device.status === 'shutting-down') return 'Shutting down…';
	if (device.status === 'protected') {
		return device.protectionReason === 'kept-awake'
			? 'Never · kept awake'
			: `Not now · ${device.protectionReason ? idleProtectionLabel(device.protectionReason) : 'In use'}`;
	}
	// The warning before a shutdown is still ahead, even once the timeout is over.
	const shutdownAt =
		device.shutdownAt ??
		(device.idleUntilAt === undefined
			? undefined
			: Math.max(device.idleUntilAt, now) + IDLE_SHUTDOWN_WARNING_MS);
	return shutdownAt === undefined
		? `After ${settings.timeoutMinutes} min without use`
		: `Shuts down ${shutdownCountdown(shutdownAt, now)} unless used`;
}

/** Compact header pill text for the Settings surface. */
export function idleShutdownStatusPill(
	settings: IdleSimulatorShutdownSettings
): { label: string; tone: 'success' | 'default' } {
	return settings.enabled
		? { label: `On · ${settings.timeoutMinutes} min`, tone: 'success' }
		: { label: 'Off', tone: 'default' };
}
