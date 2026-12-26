import { expect, test } from '@playwright/test';
import { IPC_CHANNELS } from '../src/shared/ipc';
import type {
	CleanupSimulator,
	SimulatorDeletionProtectionRequest,
} from '../src/shared/simulator-cleanup-protocol';
import { DesktopHarness } from './harness';

let harness: DesktopHarness;

test.beforeAll(async () => {
	harness = await DesktopHarness.launch();
});

test.afterAll(async () => {
	await harness?.close();
});

test('fleet panel renders its header, metrics, and creation toggle', async () => {
	await harness.openPanel('simulator/fleet');
	expect(await harness.hasErrorBoundary()).toBe(false);
	await expect(
		harness.window.getByRole('heading', { name: 'Simulators', level: 1 })
	).toBeVisible();
	// KPI row is always present, even when metrics are unavailable ("—").
	await expect(harness.window.locator('.sim-metric-grid')).toBeVisible();
	await expect(
		harness.window.getByRole('button', { name: /New simulator|Close creation/ })
	).toBeVisible();
	await harness.screenshot('simulator-fleet');
});

test('fleet creation drawer opens and exposes the create form', async () => {
	await harness.openPanel('simulator/fleet');
	const toggle = harness.window.getByRole('button', {
		name: /New simulator|Close creation/,
	});
	await toggle.click();
	// The create row exposes the Name field regardless of runtime availability.
	await expect(
		harness.window.getByLabel('Simulator name', { exact: true })
	).toBeVisible();
	await toggle.click();
	await expect(
		harness.window.getByLabel('Simulator name', { exact: true })
	).toBeHidden();
});

test('fleet batch selection toggle flips its label', async () => {
	await harness.openPanel('simulator/fleet');
	const batch = harness.window.getByRole('button', {
		name: 'Select multiple',
	});
	// Only present when at least one target is discovered; skip gracefully if not.
	if ((await batch.count()) === 0) {
		test.skip(true, 'No simulator targets discovered on this host.');
		return;
	}
	await batch.click();
	await expect(
		harness.window.getByRole('button', { name: 'Done selecting' })
	).toBeVisible();
	await expect(
		harness.window.getByRole('button', { name: /Show as wall/ })
	).toHaveCount(0);
	await harness.window.getByRole('button', { name: 'Done selecting' }).click();
});

test('the cleanup view lists every Simulator and deletes nothing by itself', async () => {
	const { window } = harness;
	await harness.openPanel('simulator/fleet');
	await window.getByRole('button', { name: /^Clean up/ }).click();
	await expect(
		window.getByRole('heading', { name: 'Clean up Simulators', level: 1 })
	).toBeVisible();
	// Nothing is selected until the user does, and nothing here presses Delete:
	// these are the host's own Simulators.
	await expect(
		window.getByRole('button', { name: /^Delete selected/ })
	).toBeDisabled();
	await window.getByRole('button', { name: 'Back to Simulators' }).click();
	await expect(
		window.getByRole('heading', { name: 'Simulators', level: 1 })
	).toBeVisible();
});

test('Keep awake answers a click on its track', async () => {
	const { window } = harness;
	await harness.openPanel('simulator/fleet');
	const toggle = window.getByRole('switch', { name: 'Keep awake' });
	if ((await toggle.count()) === 0) {
		test.skip(true, 'No simulator targets discovered on this host.');
		return;
	}
	await expect(toggle).not.toBeChecked();
	const track = window.locator('.sim-keep-awake .switch__control');
	await track.click();
	await expect(toggle).toBeChecked();
	await track.click();
	await expect(toggle).not.toBeChecked();
});

test('deletion protection persists across panels and disables both destructive actions', async () => {
	// The harness uses a fresh userData directory. Only its preference changes.
	const { window } = harness;
	await harness.openPanel('simulator/fleet');
	const toggle = window.getByRole('switch', { name: 'Protect from deletion' });
	if ((await toggle.count()) === 0) {
		test.skip(true, 'No simulator targets discovered on this host.');
		return;
	}
	await expect(toggle).toBeEnabled();
	await expect(toggle).not.toBeChecked();
	await window
		.locator('.switch', { has: toggle })
		.locator('.switch__control')
		.click();
	await expect(toggle).toBeChecked();
	await harness.openPanel('simulator/settings');
	await harness.openPanel('simulator/fleet');
	await expect(toggle).toBeChecked();
	for (const name of ['Erase', 'Delete']) {
		await expect(
			window
				.locator('.sim-danger-zone')
				.getByRole('button', { name, exact: true })
		).toBeDisabled();
	}
	await toggle.press('Space');
	await expect(toggle).not.toBeChecked();
});

test('the fleet keeps readable tile bodies and carries the selected device to lane setup', async () => {
	const { window } = harness;
	await harness.openPanel('simulator/fleet');
	const picker = window.getByRole('combobox', {
		name: 'Selected Simulator',
		exact: true,
	});
	if (await picker.isDisabled()) {
		test.skip(true, 'No simulator targets discovered on this host.');
		return;
	}
	await expect(
		window.getByRole('button', { name: 'Show as list' })
	).toHaveAttribute('aria-pressed', 'true');
	const device = await picker.inputValue();
	expect(device).not.toBe('');
	await expect(
		window.getByRole('button', { name: 'Copy Simulator UDID' })
	).toBeVisible();
	await window
		.getByRole('button', { name: 'Show as wall of live screens' })
		.click();
	const wall = window.getByRole('list', { name: 'Simulator wall' });
	await expect(wall).toBeVisible();
	await expect(wall.locator('.device-tile-body').first()).toBeVisible();
	const fits = await wall.locator('.device-tile').evaluateAll((tiles) =>
		tiles.every((tile) => {
			const body = tile.querySelector('.device-tile-body');
			const screen = tile.querySelector('.device-tile-screen');
			return (
				body &&
				body.clientHeight >= 42 &&
				body.getBoundingClientRect().bottom <=
					tile.getBoundingClientRect().bottom + 1 &&
				(!screen || screen.clientHeight >= 150)
			);
		})
	);
	expect(fits).toBe(true);
	await window.getByRole('button', { name: 'Start a lane here' }).click();
	await expect(
		window.getByRole('combobox', { name: 'Simulator', exact: true })
	).toHaveValue(device);
	const launch = window.getByRole('checkbox', { name: 'Launch app' });
	await expect(launch).toBeChecked();
	await launch.uncheck();
	await expect(
		window.getByRole('button', { name: 'Start Metro', exact: true })
	).toBeVisible();
	await expect(
		window.getByText(/Starts Metro without launching the app/)
	).toBeVisible();
	await window.getByRole('button', { name: /^Agents(?: \(\d+\))?$/ }).click();
	await expect(window.locator('.lane-start-form')).toHaveCount(0);
	await expect(window.locator('.sim-metric-grid')).toHaveCount(0);
	await expect(
		window.getByText('Agent setup checks', { exact: true })
	).toBeVisible();
});

const old: CleanupSimulator = {
	udid: '11111111-2222-3333-4444-555555555555',
	name: 'Example Phone',
	runtimeName: 'iOS 26.0',
	family: 'phone',
	lastUsedAt: Date.now() - 48 * 86_400_000,
	sizeBytes: 2 * 1024 ** 3,
	suggestion: 'unused',
};
const large: CleanupSimulator = {
	udid: '22222222-2222-3333-4444-555555555555',
	name: 'Example Tablet',
	runtimeName: 'iOS 26.1',
	family: 'tablet',
	lastUsedAt: Date.now(),
	sizeBytes: 8 * 1024 ** 3,
};
async function supply(devices: CleanupSimulator[]) {
	await harness.app.evaluate(
		({ ipcMain }, { channels, devices }) => {
			ipcMain.removeHandler(channels.deleteSimulators);
			ipcMain.handle(channels.deleteSimulators, () => {
				throw new Error('This test must never delete a Simulator.');
			});
			ipcMain.removeHandler(channels.getSimulatorCleanup);
			ipcMain.handle(channels.getSimulatorCleanup, () => ({
				simulators: devices,
			}));
			ipcMain.removeHandler(channels.setSimulatorDeletionProtection);
			ipcMain.handle(
				channels.setSimulatorDeletionProtection,
				(_event, request: SimulatorDeletionProtectionRequest) => {
					for (const row of devices) {
						if (!request.udids.includes(row.udid)) continue;
						if (request.protectedFromDeletion) {
							row.protectedFromDeletion = true;
							row.inUse = 'protected';
							delete row.suggestion;
						} else {
							delete row.protectedFromDeletion;
							delete row.inUse;
							row.suggestion = 'unused';
						}
					}
					return { simulators: devices };
				}
			);
		},
		{ channels: IPC_CHANNELS, devices }
	);
}

test('cleanup keeps choices through sorting and forgets a newly claimed device', async () => {
	const { window } = harness;
	await harness.openPanel('simulator/settings');
	await window.setViewportSize({ width: 1040, height: 700 });
	await supply([old, large]);
	await harness.openPanel('simulator/fleet');
	await window.getByRole('button', { name: /^Clean up/ }).click();
	const names = window.locator('.sim-cleanup-list strong');
	const select = window.getByRole('button', { name: /^Select suggested/ });
	const remove = window.getByRole('button', { name: /^Delete selected/ });
	const refresh = window.getByRole('button', {
		name: 'Look for Simulators again',
	});
	await expect(names).toHaveText([old.name, large.name]);
	await select.click();
	await expect(remove).toBeEnabled();
	await window.getByRole('button', { name: 'Largest first' }).click();
	await expect(names).toHaveText([large.name, old.name]);
	await expect(
		window.locator('.sim-cleanup-list .is-selected strong')
	).toHaveText(old.name);
	await expect(window.getByText('1 selected · 2.0 GB')).toBeVisible();
	await harness.screenshot('simulator-cleanup-selected-1040x700');
	await supply([{ ...old, inUse: 'claim', suggestion: undefined }, large]);
	await refresh.click();
	await expect(window.getByText('Claimed', { exact: true })).toBeVisible();
	await expect(remove).toBeDisabled();
	await supply([old, large]);
	await refresh.click();
	await expect(select).toBeEnabled();
	await expect(remove).toBeDisabled();
	await expect(window.locator('.sim-cleanup-list .is-selected')).toHaveCount(0);
});

test('search and protection never carry a hidden or unlocked choice into deletion', async () => {
	const { window } = harness;
	await harness.openPanel('simulator/settings');
	await window.setViewportSize({ width: 1040, height: 700 });
	await supply([old, large]);
	await harness.openPanel('simulator/fleet');
	await window.getByRole('button', { name: /^Clean up/ }).click();
	const search = window.getByRole('searchbox', {
		name: 'Search Simulators to clean up',
	});
	const filter = window.getByRole('combobox', { name: 'Filter cleanup list' });
	const names = window.locator('.sim-cleanup-list strong');
	const select = window.getByRole('button', { name: /^Select suggested/ });
	const remove = window.getByRole('button', { name: /^Delete selected/ });
	await select.click();
	await expect(remove).toBeEnabled();
	await search.fill('26.1 TABLET');
	await expect(names).toHaveText([large.name]);
	await search.clear();
	await expect(remove).toBeDisabled();
	await filter.selectOption({ label: 'Unused 60+ days' });
	await expect(window.getByText('No matching Simulators')).toBeVisible();
	await filter.selectOption({ label: 'Unused 30+ days' });
	await expect(names).toHaveText([old.name]);
	await select.click();
	await window.getByRole('button', { name: 'Protect selected' }).click();
	await expect(remove).toBeDisabled();
	await expect(select).toBeDisabled();
	await window.getByRole('button', { name: 'Protected (1)' }).click();
	await expect(names).toHaveText([old.name]);
	await expect(remove).toHaveCount(0);
	await names.first().click();
	const unlock = window.getByRole('button', { name: 'Remove protection' });
	await expect(unlock).toBeEnabled();
	await harness.screenshot('simulator-cleanup-protected-1040x700');
	await unlock.click();
	await expect(
		window.getByText('Removed protection from 1 Simulator.')
	).toBeVisible();
	await filter.selectOption({ label: 'All Simulators' });
	await expect(select).toBeEnabled();
	await expect(remove).toBeDisabled();
});
