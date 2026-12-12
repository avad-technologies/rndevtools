import { expect, test } from '@playwright/test';
import { IPC_CHANNELS } from '../src/shared/ipc';
import { DesktopHarness } from './harness';

test('an update is actionable in either sidebar and follows the install across workspaces', async () => {
	const harness = await DesktopHarness.launch();
	const { app, window } = harness;
	const button = window.locator('footer .desktop-update');
	try {
		await window.emulateMedia({ colorScheme: 'light' });
		await harness.openPanel('simulator/fleet');
		await expect(button).toHaveCount(0);
		// Inject the offer in this test process only. Never install a real update.
		await app.evaluate(({ BrowserWindow, ipcMain }, channels) => {
			const target = BrowserWindow.getAllWindows()[0];
			if (!target) throw new Error('No test window');
			target.setSize(1040, 700);

			const version = '0.2.2';
			let current: object = { status: 'available', version };
			const send = (next: object) => {
				current = next;
				target.webContents.send(channels.updateStateChanged, current);
				return current;
			};
			ipcMain.removeHandler(channels.getUpdateState);
			ipcMain.handle(channels.getUpdateState, () => current);
			ipcMain.removeHandler(channels.installUpdate);
			let attempts = 0;
			ipcMain.handle(channels.installUpdate, () => {
				attempts += 1;
				if (attempts === 1)
					return send({ status: 'downloading', version, percent: 43 });
				return send({ status: 'installing', version });
			});
			send(current);
		}, IPC_CHANNELS);
		await expect(button).toHaveAccessibleName(
			'Update available · RN Devtools 0.2.2'
		);
		await expect(button).toBeInViewport();
		await expect(
			window
				.getByRole('navigation', { name: 'Simulator tools' })
				.getByRole('button', { name: 'Settings' })
		).toBeInViewport({ ratio: 1 });
		await harness.screenshot('update-available');
		await window
			.getByRole('button', { name: 'Switch to dark appearance' })
			.click();
		await expect(window.locator('html')).toHaveAttribute('data-theme', 'dark');
		await window.mouse.move(420, 320);
		await harness.screenshot('update-available-dark');
		await button.click();
		await expect(button).toBeDisabled();
		await expect(button).toContainText('43%');
		await harness.openPanel('network');
		await expect(button).toContainText('43%');
		await expect(button).toBeInViewport();
		await app.evaluate(({ BrowserWindow }, channel) => {
			BrowserWindow.getAllWindows()[0]?.webContents.send(channel, {
				status: 'failed',
				version: '0.2.2',
				step: 'download',
			});
		}, IPC_CHANNELS.updateStateChanged);
		await expect(button).toContainText('Retry update');
		await expect(button).toBeEnabled();
		await button.focus();
		await button.press('Enter');
		await expect(button).toContainText('Installing');
		await expect(button).toBeDisabled();
		await app.evaluate(({ BrowserWindow }, channel) => {
			BrowserWindow.getAllWindows()[0]?.webContents.send(channel, {
				status: 'idle',
			});
		}, IPC_CHANNELS.updateStateChanged);
		await expect(button).toHaveCount(0);
	} finally {
		await harness.close();
	}
});
