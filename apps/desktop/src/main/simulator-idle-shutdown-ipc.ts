import type { IpcMainInvokeEvent } from 'electron';
import {
	type IdleSimulatorShutdownSettings,
	type IdleSimulatorShutdownState,
	idleSimulatorShutdownSettingsSchema,
	idleSimulatorShutdownStateSchema,
} from '../shared/simulator-idle-shutdown-protocol';

type SimulatorIdleShutdownIpcDependencies = {
	assertTrustedRenderer: (event: IpcMainInvokeEvent) => void;
	getState: () => IdleSimulatorShutdownState;
	setSettings: (
		settings: IdleSimulatorShutdownSettings
	) => Promise<IdleSimulatorShutdownState>;
};

export function createSimulatorIdleShutdownIpcHandlers({
	assertTrustedRenderer,
	getState,
	setSettings,
}: SimulatorIdleShutdownIpcDependencies) {
	return {
		getState: (event: IpcMainInvokeEvent): IdleSimulatorShutdownState => {
			assertTrustedRenderer(event);
			return idleSimulatorShutdownStateSchema.parse(getState());
		},
		setSettings: async (
			event: IpcMainInvokeEvent,
			value: unknown
		): Promise<IdleSimulatorShutdownState> => {
			assertTrustedRenderer(event);
			const parsed = idleSimulatorShutdownSettingsSchema.parse(value);
			return idleSimulatorShutdownStateSchema.parse(await setSettings(parsed));
		},
	};
}
