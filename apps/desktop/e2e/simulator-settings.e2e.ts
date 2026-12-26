import { expect, test } from '@playwright/test';
import { DesktopHarness } from './harness';

let harness: DesktopHarness;

test.beforeAll(async () => {
	harness = await DesktopHarness.launch();
});

test.afterAll(async () => {
	await harness?.close();
});

test('settings panel lists required capabilities with status pills', async () => {
	await harness.openPanel('simulator/settings');
	expect(await harness.hasErrorBoundary()).toBe(false);
	await expect(
		harness.window.getByRole('heading', { name: 'Settings', level: 1 })
	).toBeVisible();
	// The two required capabilities are always rendered.
	await expect(
		harness.window.getByText('Xcode toolchain', { exact: true })
	).toBeVisible();
	await expect(
		harness.window.getByText('Simulator control', { exact: true })
	).toBeVisible();
	await harness.screenshot('simulator-settings');
});

test('optional features disclosure reveals more capabilities', async () => {
	await harness.openPanel('simulator/settings');
	await harness.window
		.locator('summary', { hasText: 'Optional features & permissions' })
		.click();
	await expect(
		harness.window.getByText('Screen Recording', { exact: true })
	).toBeVisible();
});

test('advanced tools disclosure exposes the verified CLI action', async () => {
	await harness.openPanel('simulator/settings');
	await harness.window
		.locator('summary', { hasText: 'Advanced tools & permissions' })
		.click();
	await expect(
		harness.window.getByRole('button', { name: 'Reveal verified CLI' })
	).toBeVisible();
});

test('the auto-shutdown switch answers its track and the keyboard', async () => {
	await harness.openPanel('simulator/settings');
	const toggle = harness.window.getByRole('switch', {
		name: 'Auto-shutdown inactive simulators',
	});
	await expect(toggle).toBeChecked();
	await harness.window
		.locator('.switch', { has: toggle })
		.locator('.switch__control')
		.click();
	await expect(toggle).not.toBeChecked();
	await toggle.press('Space');
	await expect(toggle).toBeChecked();
});

test('the Simulator order for new lanes moves by keyboard and resets', async () => {
	const { window } = harness;
	await harness.openPanel('simulator/settings');
	const names = window.locator('.sim-pick-order strong');
	const reset = window.getByRole('button', { name: 'Use default order' });
	// Needs two Simulators to have an order.
	if ((await names.count()) < 2) {
		test.skip(true, 'Fewer than two Simulators on this host.');
		return;
	}
	await expect(reset).toHaveCount(0);
	const initial = await names.allTextContents();
	const down = window.getByRole('button', {
		name: `Move ${initial[0]} down`,
		exact: true,
	});
	await down.press('Enter');
	await expect(names.nth(1)).toHaveText(initial[0] ?? '');
	// The row keeps its focus, so pressing again would carry it further.
	await expect(
		window.locator('.sim-pick-order li').nth(1).locator('button:focus')
	).toHaveCount(1);
	await reset.click();
	await expect(names).toHaveText(initial);
	await expect(reset).toHaveCount(0);
});
