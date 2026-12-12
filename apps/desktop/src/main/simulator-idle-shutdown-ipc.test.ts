import type { IpcMainInvokeEvent } from 'electron';
import { describe, expect, it, vi } from 'vitest';
import {
	DEFAULT_IDLE_SIMULATOR_SHUTDOWN_SETTINGS,
	type IdleSimulatorShutdownSettings,
	type IdleSimulatorShutdownState,
} from '../shared/simulator-idle-shutdown-protocol';
import { createSimulatorIdleShutdownIpcHandlers } from './simulator-idle-shutdown-ipc';

const event = { sender: { id: 9 } } as unknown as IpcMainInvokeEvent;

function makeState(
	settings: IdleSimulatorShutdownSettings = DEFAULT_IDLE_SIMULATOR_SHUTDOWN_SETTINGS
): IdleSimulatorShutdownState {
	return {
		revision: 1,
		updatedAt: 1_000,
		settings,
		byDevice: {},
		recentEvents: [],
	};
}

describe('Simulator idle shutdown IPC', () => {
	it('returns validated state and persists validated settings for trusted renderers', async () => {
		let state = makeState();
		const assertTrustedRenderer = vi.fn();
		const setSettings = vi.fn(async (next: IdleSimulatorShutdownSettings) => {
			state = makeState(next);
			return state;
		});
		const ipc = createSimulatorIdleShutdownIpcHandlers({
			assertTrustedRenderer,
			getState: () => state,
			setSettings,
		});

		expect(ipc.getState(event)).toEqual(state);
		expect(assertTrustedRenderer).toHaveBeenCalledWith(event);

		const updated = await ipc.setSettings(event, {
			enabled: false,
			timeoutMinutes: 45,
		});
		expect(setSettings).toHaveBeenCalledWith({
			enabled: false,
			timeoutMinutes: 45,
		});
		expect(updated.settings).toEqual({ enabled: false, timeoutMinutes: 45 });
	});

	it('rejects untrusted senders and invalid settings payloads', async () => {
		const setSettings = vi.fn();
		const untrusted = createSimulatorIdleShutdownIpcHandlers({
			assertTrustedRenderer: () => {
				throw new Error('Rejected IPC from an untrusted renderer.');
			},
			getState: () => makeState(),
			setSettings,
		});

		expect(() => untrusted.getState(event)).toThrow('untrusted renderer');
		await expect(
			untrusted.setSettings(event, { enabled: true, timeoutMinutes: 30 })
		).rejects.toThrow('untrusted renderer');

		const trusted = createSimulatorIdleShutdownIpcHandlers({
			assertTrustedRenderer: vi.fn(),
			getState: () => makeState(),
			setSettings,
		});
		await expect(
			trusted.setSettings(event, { enabled: true, timeoutMinutes: 1 })
		).rejects.toThrow();
		await expect(
			trusted.setSettings(event, { unexpected: true })
		).rejects.toThrow();
		expect(setSettings).not.toHaveBeenCalled();
	});
});
