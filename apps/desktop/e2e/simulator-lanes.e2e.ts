import { expect, test } from '@playwright/test';
import { IPC_CHANNELS } from '../src/shared/ipc';
import type { LaneBridge, LaneOperation } from '../src/shared/lane-protocol';
import type { SimulatorBridge } from '../src/shared/simulator-protocol';
import { DesktopHarness } from './harness';

test('only an explicit Automatic choice lets main pick a free Simulator', async () => {
	const harness = await DesktopHarness.launch();
	const { app, window } = harness;
	try {
		await harness.openPanel('simulator/lanes');
		const [simulators, lanes] = await window.evaluate(() => {
			const host: Window & { rnDevtools?: SimulatorBridge & LaneBridge } =
				globalThis.window;
			if (!host.rnDevtools) throw new Error('Desktop bridge unavailable');
			return Promise.all([
				host.rnDevtools.getSimulatorState(),
				host.rnDevtools.getLaneState(),
			]);
		});
		const manual = '11111111-2222-3333-4444-555555555555';
		const preferred = '22222222-2222-3333-4444-555555555555';
		await app.evaluate(
			(
				{ BrowserWindow, ipcMain },
				{ channels, simulators, lanes, manual, preferred }
			) => {
				const target = BrowserWindow.getAllWindows()[0];
				if (!target) throw new Error('No test window');
				const path = '/Users/example/ExampleApp';
				const devices = [manual, preferred].map((udid, index) => ({
					udid,
					name: `Phone ${index + 1}`,
					state: 'shutdown',
					isAvailable: true,
					runtimeIdentifier: 'com.apple.CoreSimulator.SimRuntime.iOS-26-5',
				}));
				const sendDevices = (remaining: typeof devices) =>
					target.webContents.send(channels.simulatorStateChanged, {
						...simulators,
						revision: Number.MAX_SAFE_INTEGER,
						devices: remaining,
						appsByDevice: {},
					});
				// Capture the payload after preload validation. Never actually start a lane.
				ipcMain.removeHandler(channels.runLaneOperation);
				ipcMain.handle(channels.runLaneOperation, (_, op: LaneOperation) => {
					if (op.kind !== 'lane.start' || op.worktreePath !== path)
						throw new Error('Unexpected lane operation');
					if (op.simulatorUdid === manual) sendDevices(devices.slice(1));
					else
						sendDevices(
							devices.map((device) => ({ ...device, state: 'booted' }))
						);
					return {
						actionId: op.actionId,
						kind: op.kind,
						completed: false,
						error: `Test target ${op.simulatorUdid ?? 'automatic'}`,
					};
				});
				sendDevices(devices);
				target.webContents.send(channels.laneStateChanged, {
					...lanes,
					worktrees: [
						{ path, repositoryRoot: path, branch: 'main', dirty: false },
					],
					pickOrder: [preferred],
				});
			},
			{ channels: IPC_CHANNELS, simulators, lanes, manual, preferred }
		);
		await window
			.getByRole('button', { name: 'Start lane', exact: true })
			.click();
		const choice = window.getByRole('combobox', {
			name: 'Simulator',
			exact: true,
		});
		const start = window.getByRole('button', { name: 'Start and launch' });
		await expect(start).toBeDisabled();
		await expect(choice.locator('option').nth(2)).toHaveAttribute(
			'value',
			preferred
		);
		await choice.selectOption(manual);
		await start.click();
		await expect(window.locator('.lanes-panel')).toContainText(
			`Test target ${manual}`
		);
		// When a chosen device disappears the form must return to the placeholder.
		await expect(choice).toHaveValue('');
		await expect(start).toBeDisabled();
		await choice.selectOption('auto');
		await start.click();
		await expect(window.locator('.lanes-panel')).toContainText(
			'Test target automatic'
		);
		await expect(start).toBeDisabled();
		await expect(choice.locator('option[value="auto"]')).toBeDisabled();
	} finally {
		await harness.close();
	}
});
