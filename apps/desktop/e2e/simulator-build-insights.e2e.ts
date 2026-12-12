import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { expect, test } from '@playwright/test';
import { BuildInsightsStore } from '../src/main/build-insights-store';
import { DesktopHarness } from './harness';

test('empty build history offers import and refresh without empty statistics', async () => {
	const harness = await DesktopHarness.launch();
	try {
		await harness.openPanel('simulator/builds');
		expect(await harness.hasErrorBoundary()).toBe(false);
		const page = harness.window;
		await expect(
			page.getByRole('heading', { name: 'Build Insights', level: 1 })
		).toBeVisible();
		await expect(page.getByText('Review your Xcode builds')).toBeVisible();
		for (const name of [
			'Import result',
			'Add build folder',
			'Refresh local build results',
		]) {
			await expect(page.getByRole('button', { name })).toBeEnabled();
		}
		await page
			.getByRole('button', { name: 'Refresh local build results' })
			.click();
		await expect(page.getByText('Build history refreshed.')).toBeVisible();
		await expect(page.locator('.sim-metric-grid')).toHaveCount(0);
		await expect(
			page.getByRole('button', { name: /Export (CSV|JSON)/ })
		).toHaveCount(0);
		await harness.screenshot('simulator-build-insights');
	} finally {
		await harness.close();
	}
});

test('a stored result enables metrics, history and export controls', async () => {
	const userDataDir = await mkdtemp(join(tmpdir(), 'rndevtools-build-e2e-'));
	const store = new BuildInsightsStore(join(userDataDir, 'build-insights'));
	try {
		await store.start();
		const source = store.upsertSource({
			sourcePath: join(userDataDir, 'DerivedData'),
			label: 'ExampleApp',
			kind: 'derived-data-root',
		});
		const now = Date.now();
		store.insertBuild(source, {
			artifactPath: join(userDataDir, 'one.xcresult'),
			name: 'Build ExampleApp',
			destination: 'iOS Simulator',
			createdAt: now,
			startedAt: now - 12000,
			endedAt: now,
			durationMs: 12000,
			status: 'succeeded',
			classification: 'unknown',
			classificationConfidence: 'unknown',
			warnings: 2,
			errors: 0,
			analyzerWarnings: 1,
		});
	} finally {
		store.stop();
	}
	const harness = await DesktopHarness.launch({ userDataDir });
	try {
		await harness.openPanel('simulator/builds');
		const page = harness.window;
		await expect(page.locator('.sim-metric-grid')).toBeVisible();
		await expect(page.locator('.sim-build-detail')).toContainText(
			'Build ExampleApp'
		);
		for (const name of ['Export JSON', 'Export CSV']) {
			await expect(page.getByRole('button', { name })).toBeEnabled();
		}
		await harness.screenshot('build-history');
	} finally {
		await harness.close();
		await rm(userDataDir, { recursive: true, force: true });
	}
});
