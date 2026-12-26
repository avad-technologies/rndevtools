import { expect, test } from '@playwright/test';
import { IPC_CHANNELS } from '../src/shared/ipc';
import type { SimulatorBridge } from '../src/shared/simulator-protocol';
import { DesktopHarness } from './harness';

let harness: DesktopHarness;

test.beforeAll(async () => {
	harness = await DesktopHarness.launch();
});

test.afterAll(async () => {
	await harness?.close();
});

test('captures panel renders capture and record controls', async () => {
	await harness.openPanel('simulator/captures');
	expect(await harness.hasErrorBoundary()).toBe(false);
	await expect(
		harness.window.getByRole('heading', { name: 'Captures', level: 1 })
	).toBeVisible();
	await expect(
		harness.window.getByRole('button', { name: 'Screenshot' })
	).toBeVisible();
	await harness.screenshot('simulator-captures');
});

test('capture inspector actions are gated until a capture is available', async () => {
	await harness.openPanel('simulator/captures');
	await expect(harness.window.getByText('No captures yet')).toBeVisible();
	for (const name of ['Export', 'Show file', 'Delete']) {
		await expect(
			harness.window.getByRole('button', { name, exact: true })
		).toHaveCount(0);
	}
});

test('storage and cleanup disclosure reveals the retention controls', async () => {
	await harness.openPanel('simulator/captures');
	await harness.window
		.locator('summary', { hasText: 'Storage & cleanup' })
		.click();
	await expect(
		harness.window.getByRole('heading', { name: 'Retention' })
	).toBeVisible();
	await expect(
		harness.window.getByLabel('Maximum capture age in days')
	).toBeVisible();
});

test('the screenshot editor opens from the track and toggles metadata', async () => {
	const { app, window } = harness;
	await harness.openPanel('simulator/captures');
	const current = await window.evaluate(() => {
		const host: Window & { rnDevtools?: SimulatorBridge } = globalThis.window;
		if (!host.rnDevtools) throw new Error('Simulator bridge unavailable');
		return host.rnDevtools.getSimulatorState();
	});
	// Supply a screenshot directly. No device, file read or native render is needed.
	await app.evaluate(
		({ BrowserWindow, ipcMain }, { channels, current }) => {
			const target = BrowserWindow.getAllWindows()[0];
			if (!target) throw new Error('No test window');
			const id = 'capture-11111111-2222-4333-8444-555555555555';
			ipcMain.removeHandler(channels.getSimulatorCaptureAccess);
			ipcMain.handle(channels.getSimulatorCaptureAccess, () => ({
				captureId: id,
				available: false,
			}));
			target.webContents.send(channels.simulatorStateChanged, {
				...current,
				revision: Number.MAX_SAFE_INTEGER,
				native: { ...current.native, imageComposition: true },
				captures: [
					{
						id,
						deviceUdid: '11111111-2222-3333-4444-555555555555',
						name: 'Example screenshot',
						kind: 'screenshot',
						status: 'complete',
						mimeType: 'image/png',
						bytes: 1024,
						createdAt: Date.now(),
					},
				],
			});
		},
		{ channels: IPC_CHANNELS, current }
	);
	const edit = window.getByRole('switch', { name: 'Enable editing' });
	await window
		.locator('.switch', { has: edit })
		.locator('.switch__control')
		.click();
	await expect(edit).toBeChecked();
	const metadata = window.getByRole('switch', { name: 'Metadata' });
	await window
		.locator('.switch', { has: metadata })
		.locator('.switch__control')
		.click();
	await expect(window.getByLabel('Metadata text')).toBeVisible();
	await metadata.press('Space');
	await expect(window.getByLabel('Metadata text')).toHaveCount(0);
	await edit.press('Space');
	await expect(metadata).toHaveCount(0);
});
