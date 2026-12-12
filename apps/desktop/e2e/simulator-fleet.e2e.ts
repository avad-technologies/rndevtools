import { expect, test } from '@playwright/test';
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
