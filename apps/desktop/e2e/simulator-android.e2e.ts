import { expect, test } from '@playwright/test';
import type {
	AndroidOperation,
	AndroidState,
} from '../src/shared/android-protocol';
import { IPC_CHANNELS } from '../src/shared/ipc';
import { DesktopHarness } from './harness';

const avd = 'Pixel_9_API_36';
const serial = 'emulator-6010';
const transportId = '14';
const worktree = '/Users/example/ExampleApp';
const running = { avd, serial, transportId, state: 'running' as const };
const lane = {
	avd,
	serial,
	transportId,
	worktree,
	metro: 'ready' as const,
	port: 8401,
	packageName: 'com.example.app',
	scheme: 'example',
};

// Exercise the shipped preload validation without touching an SDK, adb, or a host emulator.
async function fixture(harness: DesktopHarness, state: AndroidState) {
	await harness.app.evaluate(
		(
			{ ipcMain, nativeImage, BrowserWindow },
			{ state, channels, lane, running }
		) => {
			BrowserWindow.getAllWindows()[0]?.setSize(1040, 700);
			for (const channel of [
				channels.androidState,
				channels.androidOperation,
				channels.androidSelectProject,
				channels.androidSelectApk,
			])
				ipcMain.removeHandler(channel);
			ipcMain.handle(channels.androidState, () => state);
			ipcMain.handle(channels.androidSelectProject, () => {
				state.projects = [lane.worktree];
				return state;
			});
			const check = (target: { serial?: string; transportId?: string }) => {
				if (
					target.serial !== running.serial ||
					target.transportId !== running.transportId
				)
					throw new Error('Wrong transport');
			};
			ipcMain.handle(channels.androidSelectApk, (_, target) => {
				check(target);
				return { state, message: 'APK installed' };
			});
			ipcMain.handle(channels.androidOperation, (_, op: AndroidOperation) => {
				if (op.operation === 'boot') {
					if (op.avd !== running.avd) throw new Error('Wrong AVD');
					state.devices = [running];
					return { state };
				}
				// Stop must carry the lane's original transport, even after a new
				// emulator has taken over the serial or the emulator has exited.
				check(op);
				switch (op.operation) {
					case 'up':
						if (op.launch !== false || op.worktree !== lane.worktree)
							throw new Error('Wrong app directory or automatic launch');
						state.lanes = [lane];
						return { state };
					case 'launch':
						return {
							state,
							message: op.restart ? 'App restarted' : 'App launched',
						};
					case 'input':
						if (op.kind === 'tap')
							return {
								state,
								message: `Tapped ${op.x.toFixed(1)} × ${op.y.toFixed(1)}`,
							};
						if (op.kind === 'swipe')
							return {
								state,
								message: `Swiped ${op.fromY.toFixed(1)} to ${op.toY.toFixed(1)}`,
							};
						return { state, message: `Pressed ${op.kind}` };
					case 'capture': {
						const image = nativeImage
							.createFromBitmap(Buffer.alloc(220 * 480 * 4, 255), {
								width: 220,
								height: 480,
							})
							.toDataURL();
						return { state, image };
					}
					case 'down':
						state.lanes = [];
						return { state };
					case 'shutdown':
						state.devices = [{ avd: running.avd, state: 'stopped' }];
						return { state };
				}
			});
		},
		{ state, channels: IPC_CHANNELS, lane, running }
	);
}

test('boot, install, control the exact Android transport and run a worktree lane', async () => {
	const harness = await DesktopHarness.launch();
	const { window } = harness;
	const panel = window.locator('.android-panel');
	const button = (name: string) =>
		panel.getByRole('button', { name, exact: true });
	try {
		await fixture(harness, {
			devices: [{ avd, state: 'stopped' }],
			lanes: [],
			projects: [],
		});
		await harness.openPanel('simulator/android');
		await button('Boot emulator').click();
		await button('Install APK').click();
		await expect(panel.getByText('APK installed')).toBeVisible();
		await button('Choose app directory').click();
		await expect(panel.getByLabel('Android app directory')).toHaveValue(
			worktree
		);
		await harness.screenshot('android-start');
		await button('Start lane').click();
		await expect(panel.getByText(':8401')).toBeVisible();
		await expect(button('Shut down')).toBeDisabled();
		await button('Launch app').click();
		await expect(panel.getByText('App launched')).toBeVisible();
		await button('Restart app').click();
		await window
			.getByRole('alertdialog')
			.getByRole('button', { name: 'Restart app' })
			.click();
		await expect(panel.getByText('App restarted')).toBeVisible();
		await button('View screen').click();
		const screen = panel.getByRole('img', { name: `${serial} screen` });
		await expect(screen).toBeVisible();
		const rect = await screen.boundingBox();
		if (!rect) throw new Error('No screen bounds');
		const x = rect.x + rect.width / 2;
		await window.mouse.click(x, rect.y + rect.height / 2);
		await expect(panel.getByText('Tapped 0.5 × 0.5')).toBeVisible();
		await window.mouse.move(x, rect.y + rect.height * 0.8);
		await window.mouse.down();
		await window.mouse.move(x, rect.y + rect.height * 0.2);
		await window.mouse.up();
		await expect(panel.getByText('Swiped 0.8 to 0.2')).toBeVisible();
		for (const key of ['Back', 'Home']) {
			await button(key).click();
			await expect(
				panel.getByText(`Pressed ${key.toLowerCase()}`)
			).toBeVisible();
		}
		await harness.screenshot('android-lane');
		await button('Hide screen').click();
		await expect(screen).toHaveCount(0);
		await button('Stop lane').click();
		await window
			.getByRole('alertdialog')
			.getByRole('button', { name: 'Cancel' })
			.click();
		await expect(button('Shut down')).toBeDisabled();
		await button('Stop lane').click();
		await window
			.getByRole('alertdialog')
			.getByRole('button', { name: 'Stop lane' })
			.click();
		await button('Shut down').click();
		await expect(button('Boot emulator')).toBeEnabled();
	} finally {
		await harness.close();
	}
});

test('Android handles unavailable SDK, agent ownership, serial reuse and stranded lanes', async () => {
	const harness = await DesktopHarness.launch();
	const { window } = harness;
	const panel = window.locator('.android-panel');
	const button = (name: string) =>
		panel.getByRole('button', { name, exact: true });
	try {
		await fixture(harness, {
			devices: [],
			lanes: [],
			projects: [],
			error: 'Platform-Tools missing',
		});
		await harness.openPanel('simulator/android');
		await expect(panel.getByText('Platform-Tools missing')).toBeVisible();
		await fixture(harness, {
			devices: [running, { avd: 'Pixel_Tablet', state: 'stopped' }],
			lanes: [{ ...lane, owner: 'example-agent' }],
			projects: [worktree],
		});
		await button('Refresh').click();
		await expect(
			panel.getByText(/example-agent controls this lane/)
		).toBeVisible();
		await expect(button('Install APK')).toBeDisabled();
		await expect(button('Shut down')).toBeDisabled();
		await expect(button('Home')).toHaveCount(0);
		await expect(button('Launch app')).toHaveCount(0);
		await expect(button('Back')).toHaveCount(0);
		await button('View screen').click();
		await expect(
			panel.getByRole('img', { name: `${serial} screen` })
		).toHaveAttribute('data-interactive', 'false');
		await panel.getByRole('img', { name: `${serial} screen` }).click();
		await expect(panel.getByText(/Tapped/)).toHaveCount(0);
		await expect(button('Stop lane')).toBeEnabled();
		await harness.screenshot('android-owned');
		await fixture(harness, {
			devices: [{ ...running, transportId: '15' }],
			lanes: [lane],
			projects: [],
		});
		await button('Refresh').click();
		await expect(panel.getByText('Select an emulator')).toBeVisible();
		await expect(button('Home')).toHaveCount(0);
		await panel
			.getByRole('button', { name: /Pixel_9_API_36.*running/i })
			.click();
		await expect(panel.getByText(/Stop the disconnected lane/)).toBeVisible();
		await expect(button('View screen')).toHaveCount(0);
		await expect(button('Install APK')).toHaveCount(0);
		await expect(button('Launch app')).toHaveCount(0);
		await expect(button('Stop lane')).toHaveCount(0);
		await panel
			.getByRole('button', { name: /Pixel_9_API_36.*disconnected/i })
			.click();
		await expect(button('Home')).toHaveCount(0);
		await button('Stop lane').click();
		await window
			.getByRole('alertdialog')
			.getByRole('button', { name: 'Stop lane' })
			.click();
		await expect(panel.getByText('Select an emulator')).toBeVisible();
		await expect(
			panel.getByRole('button', { name: /Pixel_9_API_36.*running/i })
		).toBeVisible();
		await fixture(harness, {
			devices: [],
			lanes: [lane],
			projects: [worktree],
		});
		await button('Refresh').click();
		await panel
			.getByRole('button', { name: /Pixel_9_API_36.*disconnected/i })
			.click();
		await expect(button('Launch app')).toHaveCount(0);
		await button('Stop lane').click();
		await window
			.getByRole('alertdialog')
			.getByRole('button', { name: 'Stop lane' })
			.click();
		await expect(panel.getByText('Set up an Android emulator')).toBeVisible();
		await window.emulateMedia({ colorScheme: 'dark' });
		const path = `/Users/example/repositories/ExampleApp/${'example'.repeat(18)}`;
		await fixture(harness, {
			devices: [
				running,
				{ avd: 'Pixel_Tablet', state: 'offline' },
				{ avd: 'Pixel_10', state: 'booting' },
			],
			lanes: [{ ...lane, worktree: path }],
			projects: [path],
		});
		await button('Refresh').click();
		await panel
			.getByRole('button', { name: /Pixel_9_API_36.*running/i })
			.click();
		await expect(button('Launch app')).toBeEnabled();
		await expect(
			panel
				.locator('.android-details')
				.evaluate((element) => element.scrollWidth <= element.clientWidth)
		).resolves.toBe(true);
		await harness.screenshot('android-long-path');
		await panel.getByRole('button', { name: /Pixel_Tablet.*offline/i }).click();
		await expect(button('Install APK')).toHaveCount(0);
		await panel.getByRole('button', { name: /Pixel_10.*booting/i }).click();
		await expect(panel.getByText(/Waiting for Android/)).toBeVisible();
		await expect(button('Boot emulator')).toHaveCount(0);
	} finally {
		await harness.close();
	}
});
