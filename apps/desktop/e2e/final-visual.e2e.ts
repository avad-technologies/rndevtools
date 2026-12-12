import { expect, test } from '@playwright/test';
import { allPanelIds, DesktopHarness, panelHeadings } from './harness';

let harness: DesktopHarness;

test.beforeAll(async () => {
	harness = await DesktopHarness.launch();
});

test.afterAll(async () => {
	await harness?.close();
});

for (const layout of [
	{ width: 1040, height: 700, theme: 'light' },
	{ width: 1440, height: 900, theme: 'dark' },
] as const) {
	test(`every panel at ${layout.width}×${layout.height} in ${layout.theme} mode`, async () => {
		const page = harness.window;
		await page.setViewportSize({ width: layout.width, height: layout.height });
		if (
			(await page.locator('html').getAttribute('data-theme')) !== layout.theme
		) {
			await page
				.getByRole('button', { name: `Switch to ${layout.theme} appearance` })
				.click();
		}
		await expect(page.locator('html')).toHaveAttribute(
			'data-theme',
			layout.theme
		);
		for (const id of allPanelIds) {
			await harness.openPanel(id);
			expect(await harness.hasErrorBoundary(), `${id} crashed`).toBe(false);
			expect(await harness.panelHeading(panelHeadings[id])).toBe(
				panelHeadings[id]
			);
			await expect(
				page.locator('.tool-nav-item[aria-current="page"]')
			).toBeInViewport();
			const overflow = await page.evaluate(() =>
				[
					document.documentElement,
					...document.querySelectorAll(
						'.desktop-main, .desktop-grid .table__content, .panel-toolbar'
					),
				]
					.filter((node) => node.scrollWidth > node.clientWidth + 1)
					.map((node) => node.className || node.tagName)
			);
			expect(overflow, `${id} overflows at ${layout.width}px`).toEqual([]);
			for (const role of [
				'button',
				'textbox',
				'combobox',
				'switch',
				'tab',
				'searchbox',
				'checkbox',
				'radio',
			] as const) {
				const unnamed = page
					.locator('.desktop-main')
					.getByRole(role, { name: '', exact: true });
				expect
					.soft(await unnamed.count(), `${id} has unnamed ${role} controls`)
					.toBe(0);
			}
			await harness.screenshot(
				(layout.theme === 'dark' ? 'dark-' : '') + id.replace('/', '-')
			);
		}
	});
}
