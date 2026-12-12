import { expect, test } from '@playwright/test';
import { DesktopHarness } from './harness';

let harness: DesktopHarness;

test.beforeAll(async () => {
	harness = await DesktopHarness.launch();
});

test.afterAll(async () => {
	await harness?.close();
});

test('slimming panel renders its header, metrics, and enable switch', async () => {
	await harness.openPanel('simulator/slimming');
	expect(await harness.hasErrorBoundary()).toBe(false);
	await expect(
		harness.window.getByRole('heading', { name: 'SimSlim', level: 1 })
	).toBeVisible();
	await expect(harness.window.locator('.sim-metric-grid')).toBeVisible();
	// The Enable SimSlim switch is present; it is disabled when the signed
	// helper is unavailable (the expected unsigned-local-build state).
	await expect(
		harness.window.getByRole('switch', { name: 'Enable SimSlim' })
	).toBeVisible();
	await harness.screenshot('simulator-slimming');
});

test('slimming exposes an explained empty or degraded state', async () => {
	await harness.openPanel('simulator/slimming');
	// Either the "no targets" empty panel or a target workspace renders; both
	// are valid. When the helper errored, a danger notice explains why.
	const hasEmpty =
		(await harness.window.getByText('No Simulator slimming targets').count()) >
		0;
	const hasWorkspace =
		(await harness.window.getByText('Simulator targets').count()) > 0;
	expect(hasEmpty || hasWorkspace).toBe(true);
});

test('SimSlim targets stay explicit across profile changes and clearing a selection', async () => {
	await harness.openPanel('simulator/slimming');
	const page = harness.window;
	const targets = page.locator('.sim-slimming-target-list .sim-list-item');
	test.skip(
		(await page.getByText('Simulator targets').count()) === 0,
		'This host has no available simulator inventory.'
	);

	// Exercise the renderer without starting a simulator, inspecting its
	// services, or writing any managed changes.
	const preview = page.getByRole('button', { name: 'Preview changes' });
	await expect(preview).toBeDisabled();
	await expect(
		page.getByText('Select a test simulator', { exact: true })
	).toBeVisible();
	await targets.first().click();
	await expect(
		page.getByText('1 simulator selected', { exact: true })
	).toBeVisible();
	await expect(page.locator('.sim-target-status-table details')).toHaveCount(1);
	await page.getByLabel('Slimming profile').selectOption('maximum-density');
	await expect(
		page.getByRole('heading', { name: 'Maximum Density' })
	).toBeVisible();
	await expect(page.locator('.sim-target-status-table details')).toHaveCount(1);

	const clear = page.getByRole('button', { name: 'Clear selection' });
	await clear.click();
	await expect(preview).toBeDisabled();
	await expect(page.locator('.sim-target-status-table')).toHaveCount(0);
	const selectBatch = page.getByRole('button', {
		name: /^Select (all available|first 20)$/,
	});
	if (await selectBatch.isEnabled()) {
		await selectBatch.click();
		await expect(clear).toBeVisible();
		const count = await page
			.locator('.sim-target-status-table details')
			.count();
		expect(count).toBeGreaterThan(0);
		expect(count).toBeLessThanOrEqual(20);
		await clear.click();
	}
	await expect(
		page.getByText('Select a test simulator', { exact: true })
	).toBeVisible();
	expect(await harness.hasErrorBoundary()).toBe(false);
});
