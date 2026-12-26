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

test('app actions panel lists actions and shows a workbench', async () => {
	await harness.openPanel('simulator/actions');
	expect(await harness.hasErrorBoundary()).toBe(false);
	await expect(
		harness.window.getByRole('heading', { name: 'App Actions', level: 1 })
	).toBeVisible();
	// The default selected action renders a workbench with a run footer button.
	await expect(harness.window.locator('.sim-workbench')).toBeVisible();
	await harness.screenshot('simulator-app-actions');
});

test('category filter narrows the action list to Environment', async () => {
	await harness.openPanel('simulator/actions');
	await harness.window
		.getByLabel('Filter action category')
		.selectOption('Environment');
	// "Set location" is an Environment action and should remain visible.
	await expect(
		harness.window.getByText('Set location', { exact: true }).first()
	).toBeVisible();
	// An App-only action such as "Push notification" should be filtered out.
	await expect(
		harness.window.getByText('Push notification', { exact: true })
	).toHaveCount(0);
});

test('search narrows the action list and the workbench shows a run footer', async () => {
	await harness.openPanel('simulator/actions');
	// Reset the category filter so a prior test's selection does not hide the
	// App-category action this test searches for.
	await harness.window.getByLabel('Filter action category').selectOption('All');
	await harness.window
		.getByRole('searchbox', { name: 'Search Simulator actions' })
		.fill('deep link');
	// The matching action is visible and non-matching ones are filtered out.
	await expect(
		harness.window.getByText('Open deep link', { exact: true }).first()
	).toBeVisible();
	await expect(
		harness.window.getByText('Push notification', { exact: true })
	).toHaveCount(0);
	// The run footer always states readiness (either "ready" or a blocking
	// reason), and its primary button is present.
	const runFooter = harness.window.locator('.sim-run-footer');
	await expect(runFooter).toBeVisible();
	await expect(runFooter.getByRole('button')).toBeVisible();
});

test('all 31 actions fit in a narrow window and search cannot retain a hidden command', async () => {
	const { app, window } = harness;
	await harness.openPanel('simulator/actions');
	await app.evaluate(({ BrowserWindow }) =>
		BrowserWindow.getAllWindows()[0]?.setSize(1040, 700)
	);
	const search = window.getByRole('searchbox', {
		name: 'Search Simulator actions',
	});
	const panel = window.locator('.sim-workbench');
	await search.fill('no such action');
	await expect(panel).toHaveCount(0);
	await window.getByRole('button', { name: 'Clear filters' }).click();
	await expect(
		panel.getByRole('button', { name: 'Choose .app…' })
	).toBeVisible();
	await expect(panel).toContainText('built for the iOS Simulator');
	await expect(panel).not.toContainText('safe default');
	const list = window.locator('.sim-list-pane');
	// Visit every virtualized row using the same arrow-key selection as an operator.
	await list.locator('.sim-list-item').first().click();
	const names = new Set<string>();
	for (let i = 0; i < 31; i++) {
		if (i) await window.keyboard.press('ArrowDown');
		const selected = list.locator('.is-selected strong');
		await expect(selected).toBeVisible();
		const title = await selected.textContent();
		expect(title).toBeTruthy();
		await expect(panel.getByRole('heading')).toHaveText(title ?? '');
		expect(
			await selected.evaluate((el) => el.scrollWidth <= el.clientWidth),
			title ?? ''
		).toBe(true);
		expect(
			await panel.evaluate((el) => el.scrollWidth <= el.clientWidth),
			title ?? ''
		).toBe(true);
		names.add(title ?? '');
	}
	expect(names.size).toBe(31);
	await search.fill('deep link');
	await expect(panel.getByRole('heading')).toHaveText('Open deep link');
	await panel.getByLabel('Action URL').fill('javascript:alert(1)');
	await expect(panel.getByRole('alert')).toBeVisible();
	await expect(
		panel.getByRole('button', { name: 'Open deep link' })
	).toBeDisabled();
	await search.fill('Open universal link');
	await expect(panel.getByLabel('Action URL')).toHaveAttribute(
		'placeholder',
		/^https:\/\//
	);
	await search.fill('Set location');
	await panel.getByLabel('Location preset').selectOption('custom');
	await panel.getByLabel('Custom latitude').fill('91');
	await expect(panel.getByRole('alert')).toBeVisible();
	await panel.getByLabel('Custom latitude').fill('37.5');
	await panel.getByLabel('Custom longitude').fill('-122');
	await expect(panel.getByRole('alert')).toHaveCount(0);
});

test('app selection, refresh and validation use only the current target', async () => {
	const { app, window } = harness;
	await harness.openPanel('simulator/actions');
	const current = await window.evaluate(() => {
		const host: Window & { rnDevtools?: SimulatorBridge } = globalThis.window;
		if (!host.rnDevtools) throw new Error('Simulator bridge unavailable');
		return host.rnDevtools.getSimulatorState();
	});
	const first = '11111111-2222-3333-4444-555555555555';
	const second = '22222222-2222-3333-4444-555555555555';
	const unavailable = '33333333-2222-3333-4444-555555555555';
	await app.evaluate(
		(
			{ BrowserWindow, ipcMain },
			{ channels, current, first, second, unavailable }
		) => {
			const target = BrowserWindow.getAllWindows()[0];
			if (!target) throw new Error('No test window');
			const state = {
				...current,
				revision: Number.MAX_SAFE_INTEGER,
				capability: {
					...current.capability,
					features: { ...current.capability.features, apps: true, push: true },
				},
				devices: [first, second, unavailable].map((udid, i) => ({
					udid,
					name: `Test ${i}`,
					state: 'booted',
					isAvailable: udid !== unavailable,
					runtimeIdentifier: 'com.apple.CoreSimulator.SimRuntime.iOS-26-5',
				})),
				appsByDevice: {},
			};
			const send = () =>
				target.webContents.send(channels.simulatorStateChanged, state);
			const apps = [
				{
					bundleIdentifier: 'com.example.app',
					displayName: 'ExampleApp',
					isSystem: false,
				},
			];
			// Replace the action handler before exposing the test devices. Never submit to a real Simulator.
			ipcMain.removeHandler(channels.runSimulatorAction);
			ipcMain.handle(channels.runSimulatorAction, (_event, action) => {
				if (action.kind !== 'app.list' || action.udid !== first)
					throw new Error('Unexpected action');
				state.appsByDevice = { [first]: apps, [second]: apps };
				send();
				return { actionId: action.actionId, accepted: true };
			});
			send();
		},
		{ channels: IPC_CHANNELS, current, first, second, unavailable }
	);
	const search = window.getByRole('searchbox', {
		name: 'Search Simulator actions',
	});
	await search.fill('Launch app');
	const panel = window.locator('.sim-workbench');
	const launch = panel.getByRole('button', { name: 'Launch app' });
	await expect(launch).toBeDisabled();
	await panel.getByRole('button', { name: 'Load apps' }).click();
	const picker = panel.getByLabel('Select installed application');
	await expect(picker).toBeEnabled();
	await expect(launch).toBeDisabled();
	await picker.selectOption('com.example.app');
	await expect(launch).toBeEnabled();
	await panel.getByLabel('App language overrides').fill('bad-language-tag-x');
	await expect(launch).toBeDisabled();
	await expect(panel.getByRole('alert')).toContainText('language tags');
	await panel.getByLabel('App language overrides').fill('fr-CA,en');
	await expect(launch).toBeEnabled();
	const slow = panel.getByRole('switch', { name: 'Slow app animations' });
	await panel.locator('.switch__control').click();
	await expect(slow).toBeChecked();
	await slow.press('Space');
	await expect(slow).not.toBeChecked();
	await panel.getByText('Slow app animations').click();
	await expect(panel.getByRole('switch')).toBeChecked();
	await window
		.getByLabel('Simulator target', { exact: true })
		.selectOption(second);
	await expect(picker).toHaveValue('');
	await expect(launch).toBeDisabled();
	await expect(panel.getByRole('switch')).not.toBeChecked();
	await picker.selectOption('com.example.app');
	await search.fill('Push notification');
	await panel.getByLabel('APNs payload').fill('{"value":"missing aps"}');
	await expect(panel.getByRole('alert')).toContainText('4,096 bytes');
	await panel.getByLabel('APNs payload').fill('{"aps":{"alert":"Ready"}}');
	await expect(
		panel.getByRole('button', { name: 'Push notification' })
	).toBeEnabled();
	await window
		.getByLabel('Simulator target', { exact: true })
		.selectOption(unavailable);
	await search.fill('Install .app bundle');
	await expect(
		panel.getByRole('button', { name: 'Choose .app…' })
	).toBeDisabled();
});
