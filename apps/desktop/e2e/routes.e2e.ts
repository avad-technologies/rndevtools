import { expect, test } from '@playwright/test';
import { DesktopHarness } from './harness';

let harness: DesktopHarness;

test.beforeAll(async () => {
	harness = await DesktopHarness.launch();
});

test.afterAll(async () => {
	await harness?.close();
});

test('routes panel lists the sitemap and marks the current route', async () => {
	await harness.openPanel('routes');
	expect(await harness.hasErrorBoundary()).toBe(false);

	const current = harness.window.getByRole('button', {
		name: 'Active project',
	});
	await expect(current.getByText('Current', { exact: true })).toBeVisible();
	await expect(current.getByText('/project/active')).toBeVisible();
	await harness.screenshot('routes-list');
});

test('routes search filters the list and Navigate reflects selection', async () => {
	await harness.openPanel('routes');

	const search = harness.window.getByRole('searchbox', {
		name: 'Search routes',
	});
	const current = harness.window.getByRole('button', {
		name: 'Active project',
	});
	const settings = harness.window.getByRole('button', { name: 'Settings' });
	await search.fill('settings');
	await expect(current).toHaveCount(0);
	await expect(settings).toBeVisible();
	await settings.click();

	// A static, non-current route is navigable on device.
	await expect(
		harness.window.getByRole('button', { name: 'Navigate on device' })
	).toBeEnabled();
	await harness.screenshot('routes-navigable');

	// Clearing the filter keeps Settings selected until we pick the current route.
	await search.clear();
	await expect(settings).toHaveAttribute('aria-pressed', 'true');
	await current.click();
	await expect(
		harness.window.getByRole('button', { name: 'Currently visible' })
	).toBeDisabled();
});
