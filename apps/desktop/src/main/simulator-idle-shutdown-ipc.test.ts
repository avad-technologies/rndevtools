import type { IpcMainInvokeEvent } from 'electron';
import { describe, expect, it, vi } from 'vitest';
import {
	DEFAULT_IDLE_SIMULATOR_SHUTDOWN_SETTINGS,
	type IdleSimulatorShutdownSettings,
	type IdleSimulatorShutdownState,
	type SimulatorKeepAwakeRequest,
} from '../shared/simulator-idle-shutdown-protocol';
import { createSimulatorIdleShutdownIpcHandlers } from './simulator-idle-shutdown-ipc';

const UDID = '11111111-2222-3333-4444-555555555555';
const event = { sender: { id: 9 } } as unknown as IpcMainInvokeEvent;

function makeState(
	overrides: Partial<IdleSimulatorShutdownState> = {}
): IdleSimulatorShutdownState {
	return {
		revision: 1,
		updatedAt: 1_000,
		settings: DEFAULT_IDLE_SIMULATOR_SHUTDOWN_SETTINGS,
		keepAwake: [],
		byDevice: {},
		recentEvents: [],
		...overrides,
	};
}

function setup(assertTrustedRenderer: () => void = () => undefined) {
	let state = makeState();
	const setSettings = vi.fn(async (settings: IdleSimulatorShutdownSettings) => {
		state = makeState({ settings });
		return state;
	});
	const setKeepAwake = vi.fn(
		async ({ udid, keepAwake }: SimulatorKeepAwakeRequest) => {
			state = makeState({ keepAwake: keepAwake ? [udid] : [] });
			return state;
		}
	);
	const recordActivity = vi.fn();
	return {
		getState: () => state,
		setSettings,
		setKeepAwake,
		recordActivity,
		ipc: createSimulatorIdleShutdownIpcHandlers({
			assertTrustedRenderer,
			getState: () => state,
			setSettings,
			setKeepAwake,
			recordActivity,
		}),
	};
}

describe('Simulator idle shutdown IPC', () => {
	it('returns validated state and applies validated requests for trusted renderers', async () => {
		const assertTrustedRenderer = vi.fn();
		const h = setup(assertTrustedRenderer);

		expect(h.ipc.getState(event)).toEqual(h.getState());
		expect(assertTrustedRenderer).toHaveBeenCalledWith(event);

		const updated = await h.ipc.setSettings(event, {
			enabled: false,
			timeoutMinutes: 45,
		});
		expect(h.setSettings).toHaveBeenCalledWith({
			enabled: false,
			timeoutMinutes: 45,
		});
		expect(updated.settings).toEqual({ enabled: false, timeoutMinutes: 45 });

		const kept = await h.ipc.setKeepAwake(event, {
			udid: UDID,
			keepAwake: true,
		});
		expect(h.setKeepAwake).toHaveBeenCalledWith({
			udid: UDID,
			keepAwake: true,
		});
		expect(kept.keepAwake).toEqual([UDID]);

		const request = { udid: UDID, keepAwake: true, durationMinutes: 60 };
		await h.ipc.setKeepAwake(event, request);
		expect(h.setKeepAwake).toHaveBeenLastCalledWith(request);

		expect(h.ipc.markInUse(event, UDID)).toEqual(h.getState());
		expect(h.recordActivity).toHaveBeenCalledWith(UDID);
	});

	it('rejects untrusted senders and invalid payloads', async () => {
		const untrusted = setup(() => {
			throw new Error('Rejected IPC from an untrusted renderer.');
		});
		expect(() => untrusted.ipc.getState(event)).toThrow('untrusted renderer');
		await expect(
			untrusted.ipc.setSettings(event, { enabled: true, timeoutMinutes: 30 })
		).rejects.toThrow('untrusted renderer');
		await expect(
			untrusted.ipc.setKeepAwake(event, { udid: UDID, keepAwake: true })
		).rejects.toThrow('untrusted renderer');
		expect(() => untrusted.ipc.markInUse(event, UDID)).toThrow(
			'untrusted renderer'
		);

		const trusted = setup();
		for (const invalid of [
			{ enabled: true, timeoutMinutes: 1 },
			{ unexpected: true },
		]) {
			await expect(trusted.ipc.setSettings(event, invalid)).rejects.toThrow();
		}
		for (const invalid of [
			{ udid: '../device', keepAwake: true },
			{ udid: UDID },
			{ udid: UDID, keepAwake: true, extra: 1 },
			{ udid: UDID, keepAwake: true, durationMinutes: 61 },
			{ udid: UDID, keepAwake: false, durationMinutes: 60 },
		]) {
			await expect(trusted.ipc.setKeepAwake(event, invalid)).rejects.toThrow();
		}
		expect(() => trusted.ipc.markInUse(event, 'booted')).toThrow();

		for (const h of [untrusted, trusted]) {
			expect(h.setSettings).not.toHaveBeenCalled();
			expect(h.setKeepAwake).not.toHaveBeenCalled();
			expect(h.recordActivity).not.toHaveBeenCalled();
		}
	});
});
