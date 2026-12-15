import { useSyncExternalStore } from 'react';
import { errorText } from '@/lib/runtime-action';
import { formatHoldDuration } from '../../shared/device-hold';
import {
	DEFAULT_IDLE_SIMULATOR_SHUTDOWN_SETTINGS,
	type IdleSimulatorDeviceStatus,
	type IdleSimulatorShutdownSettings,
	type IdleSimulatorShutdownState,
	idleProtectionLabel,
	idleSimulatorShutdownSettingsSchema,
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
		typeof candidate.setIdleSimulatorShutdownSettings === 'function'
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

/** Human-readable idle auto-shutdown status for one Simulator in Fleet TargetDetail. */
export function idleShutdownDeviceSummary(
	settings: IdleSimulatorShutdownSettings,
	deviceStatus: IdleSimulatorDeviceStatus | undefined,
	isBooted: boolean,
	now: number
): string {
	if (!settings.enabled) return 'Off';
	if (!isBooted) return `After ${settings.timeoutMinutes} min when booted`;
	if (!deviceStatus) return `Monitoring (${settings.timeoutMinutes} min)`;
	if (deviceStatus.status === 'shutting-down') {
		return 'Shutting down for inactivity…';
	}
	if (deviceStatus.status === 'protected') {
		const reason = deviceStatus.protectionReason
			? idleProtectionLabel(deviceStatus.protectionReason)
			: 'Active';
		return `Protected · ${reason}`;
	}
	const remainingMs =
		deviceStatus.idleUntilAt === undefined
			? undefined
			: Math.max(0, deviceStatus.idleUntilAt - now);
	const base =
		remainingMs === undefined
			? `Idle (${settings.timeoutMinutes} min limit)`
			: remainingMs === 0
				? 'Eligible on next sweep'
				: `Shuts down in ${formatHoldDuration(remainingMs)} if idle`;
	return deviceStatus.deadHoldPresent ? `${base} · stale hold` : base;
}

/** Compact header pill text for the Settings surface. */
export function idleShutdownStatusPill(
	settings: IdleSimulatorShutdownSettings
): { label: string; tone: 'success' | 'default' } {
	return settings.enabled
		? { label: `On · ${settings.timeoutMinutes} min`, tone: 'success' }
		: { label: 'Off', tone: 'default' };
}
