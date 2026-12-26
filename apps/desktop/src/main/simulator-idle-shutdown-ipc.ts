import type { IpcMainInvokeEvent } from 'electron';
import {
	type IdleSimulatorShutdownSettings,
	type IdleSimulatorShutdownState,
	idleSimulatorShutdownSettingsSchema,
	idleSimulatorShutdownStateSchema,
	type SimulatorKeepAwakeRequest,
	simulatorKeepAwakeRequestSchema,
} from '../shared/simulator-idle-shutdown-protocol';
import { udidSchema } from '../shared/simulator-protocol';

type SimulatorIdleShutdownIpcDependencies = {
	assertTrustedRenderer: (event: IpcMainInvokeEvent) => void;
	getState: () => IdleSimulatorShutdownState;
	setSettings: (
		settings: IdleSimulatorShutdownSettings
	) => Promise<IdleSimulatorShutdownState>;
	setKeepAwake: (
		request: SimulatorKeepAwakeRequest
	) => Promise<IdleSimulatorShutdownState>;
	recordActivity: (udid: string) => void;
};

export function createSimulatorIdleShutdownIpcHandlers({
	assertTrustedRenderer,
	getState,
	setSettings,
	setKeepAwake,
	recordActivity,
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
		setKeepAwake: async (
			event: IpcMainInvokeEvent,
			value: unknown
		): Promise<IdleSimulatorShutdownState> => {
			assertTrustedRenderer(event);
			const parsed = simulatorKeepAwakeRequestSchema.parse(value);
			return idleSimulatorShutdownStateSchema.parse(await setKeepAwake(parsed));
		},
		markInUse: (
			event: IpcMainInvokeEvent,
			value: unknown
		): IdleSimulatorShutdownState => {
			assertTrustedRenderer(event);
			recordActivity(udidSchema.parse(value));
			return idleSimulatorShutdownStateSchema.parse(getState());
		},
	};
}
