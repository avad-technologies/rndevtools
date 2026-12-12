import { execFileSync } from 'node:child_process';
import { mkdir, mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { expect, test } from '@playwright/test';
import { IPC_CHANNELS } from '../src/shared/ipc';
import type { SimulatorBridge } from '../src/shared/simulator-protocol';
import { DesktopHarness } from './harness';

let harness: DesktopHarness;

test.beforeEach(async () => {
	harness = await DesktopHarness.launch({
		onboarding: true,
		agentSetupDoctor: false,
	});
	await harness.app.evaluate(({ BrowserWindow }) => {
		BrowserWindow.getAllWindows()[0]?.setSize(1040, 700);
	});
	await expect(
		harness.window.getByRole('dialog', { name: 'Welcome to RN Devtools' })
	).toBeVisible();
});
test.afterEach(async () => {
	await harness?.close();
});

async function pick(path?: string) {
	await harness.app.evaluate(({ dialog }, selected) => {
		dialog.showOpenDialog = async () => ({
			canceled: !selected,
			filePaths: selected ? [selected] : [],
		});
	}, path);
}

test('first run supports keyboard navigation, Mac checks, repository retry and resume after reload', async () => {
	const { window } = harness;
	const setup = window.locator('.setup-dialog');
	const steps = setup.getByRole('navigation', { name: 'Setup steps' });
	const choose = setup.getByRole('button', { name: 'Choose a repository…' });
	const error = setup.getByRole('alert');
	const temp = await mkdtemp(join(tmpdir(), 'rndt-onboarding-'));
	try {
		await expect(
			setup.getByRole('button', { name: 'Get started' })
		).toBeFocused();
		await window.keyboard.press('Enter');
		await expect(
			steps.getByRole('button', { name: 'Mac check' })
		).toHaveAttribute('aria-current', 'step');
		await window.keyboard.press('Control+[');
		await expect(setup.getByText('Example workspace')).toBeVisible();
		await steps.getByRole('button', { name: 'Mac check' }).click();
		await pick(temp);
		await setup.getByRole('button', { name: 'Select Xcode…' }).click();
		await expect(error).toHaveText('Select an Xcode application bundle.');
		await setup.getByRole('button', { name: 'Check again' }).click();
		await expect(error).toHaveCount(0);
		await setup.getByRole('button', { name: 'Continue' }).click();
		await choose.click();
		await expect(error).toBeVisible();
		await pick();
		await choose.click();
		await expect(error).toHaveCount(0);
		await expect(choose).toBeEnabled();

		const repo = join(temp, 'ExampleApp');
		await mkdir(repo);
		execFileSync('git', ['init', '-q', '-b', 'main', repo]);
		execFileSync('git', [
			'-C',
			repo,
			'-c',
			'user.name=Example',
			'-c',
			'user.email=dev@example.com',
			'-c',
			'core.hooksPath=/dev/null',
			'commit',
			'--no-gpg-sign',
			'--allow-empty',
			'-qm',
			'Fixture',
		]);
		await pick(repo);
		await choose.click();
		await expect(setup.getByText('1 worktree')).toBeVisible();
		await expect(setup.getByText('main', { exact: true })).toBeVisible();
		await expect(setup.getByText('No lane')).toBeVisible();
		await setup
			.getByRole('button', { name: 'Add another repository…' })
			.click();
		await expect(setup.locator('.setup-repository')).toHaveCount(1);
		await window.reload();
		await expect(setup.getByText('1 worktree')).toBeVisible();
		await setup.getByRole('button', { name: 'Back' }).click();
		await expect(
			setup.getByRole('heading', { name: 'Check your Mac' })
		).toBeVisible();
		await window.keyboard.press('Escape');
		await expect(setup).toBeHidden();
		await window.reload();
		const card = window.getByRole('button', { name: /^Get started,/ });
		await expect(card).toBeVisible();
		await expect(setup).toBeHidden();
		await card.click();
		await window.getByRole('button', { name: 'Resume setup' }).click();
		await expect(
			setup.getByRole('heading', { name: 'Check your Mac' })
		).toBeVisible();
	} finally {
		await rm(temp, { recursive: true, force: true });
	}
});

test('install instructions, interactive summary and checklist can be revisited in either theme', async () => {
	const { window } = harness;
	const setup = window.locator('.setup-dialog');
	const steps = setup.getByRole('navigation', { name: 'Setup steps' });
	await steps.getByRole('button', { name: 'App connection' }).click();
	// The harness supplies a simulated device. That is not a connected app.
	await expect(setup.getByRole('status')).toContainText('Waiting for your app');
	await expect(setup.locator('pre').first()).toContainText(
		'pnpm add -D ./rndt-core.tgz ./rndt-rn.tgz'
	);
	await setup.getByLabel('Package source').selectOption('registry');
	for (const manager of ['npm', 'yarn', 'bun', 'pnpm']) {
		await setup.getByLabel('Package manager').selectOption(manager);
		await expect(setup.locator('pre').first()).toHaveText(
			manager +
				(manager === 'npm' ? ' install' : ' add') +
				' -D @rndevtools/core @rndevtools/react-native'
		);
	}
	// Exercise Copy without touching the system clipboard.
	await window.evaluate(() => {
		navigator.clipboard.writeText = async (value) => {
			document.body.dataset.copied = value;
		};
	});
	await setup.getByRole('button', { name: 'Copy' }).click();
	await expect(setup.getByRole('button', { name: 'Copied' })).toBeVisible();
	await expect(window.locator('body')).toHaveAttribute(
		'data-copied',
		'pnpm add -D @rndevtools/core @rndevtools/react-native'
	);
	await setup.getByText('Connect the development client').click();
	await expect(setup.locator('pre').last()).toContainText('startDesktopClient');
	await setup.getByText('Keep release builds clean').click();
	await expect(setup.getByText('rndevtools-verify-bundle')).toBeVisible();

	await steps.getByRole('button', { name: 'Summary' }).click();
	await expect(setup.locator('.get-started-task')).toHaveCount(4);
	await setup.getByRole('button', { name: /^Add your project/ }).click();
	await expect(
		setup.getByRole('button', { name: 'Choose a repository…' })
	).toBeVisible();
	for (const colorScheme of ['light', 'dark'] as const) {
		await window.emulateMedia({ colorScheme });
		for (const step of [
			'Overview',
			'Mac check',
			'Project',
			'App connection',
			'Extras',
			'Summary',
		]) {
			await steps.getByRole('button', { name: step }).click();
			await expect(setup.locator('.setup-footer')).toBeInViewport({ ratio: 1 });
			const overflow = await setup.locator('.setup-stage').evaluate((el) => ({
				x: el.scrollWidth - el.clientWidth,
				y: el.scrollHeight - el.clientHeight,
			}));
			expect(overflow.x, step).toBe(0);
			// Agent checks can have an arbitrary number of findings.
			if (step !== 'Extras') expect(overflow.y, step).toBe(0);
		}
	}
	await setup.getByRole('button', { name: 'Open RN Devtools' }).click();
	await expect(setup).toBeHidden();
	await expect(window).toHaveURL(/#simulator\/fleet$/);
	const card = window.getByRole('button', { name: /^Get started,/ });
	await card.click();
	const checklist = window.getByRole('dialog', { name: 'Get started' });
	await expect(
		checklist.getByRole('button', { name: 'Run setup again' })
	).toBeVisible();
	await checklist.getByRole('button', { name: 'Hide Get started' }).click();
	await expect(card).toBeHidden();
	await window.reload();
	await harness.openPanel('simulator/settings');
	await window.getByRole('button', { name: 'Show in sidebar' }).click();
	await expect(card).toBeVisible();
	await window.getByRole('button', { name: 'Run setup again' }).click();
	await setup.getByRole('button', { name: 'Skip setup' }).click();
	await expect(setup).toBeHidden();
	await window.reload();
	await expect(card).toBeVisible();
	await expect(setup).toBeHidden();
});

test('local tool shortcuts and checklist tasks open the corresponding panel', async () => {
	const { window } = harness;
	const setup = window.locator('.setup-dialog');
	const card = window.getByRole('button', { name: /^Get started,/ });
	const checklist = window.getByRole('dialog', { name: 'Get started' });
	await setup.getByRole('button', { name: 'Extras' }).click();
	for (const tool of ['SimSlim', 'Supabase']) {
		await setup.getByRole('button', { name: 'Local tools' }).click();
		await setup.getByRole('button', { name: new RegExp(`${tool}$`) }).click();
		await expect(setup).toBeHidden();
		await expect(window).toHaveURL(
			tool === 'SimSlim' ? /#simulator\/slimming$/ : /#simulator\/supabase$/
		);
		await card.click();
		await checklist.getByRole('button', { name: 'Resume setup' }).click();
	}
	await setup.getByRole('button', { name: 'Close setup' }).click();
	for (const [name, panel] of [
		[/^Boot a Simulator/, 'fleet'],
		[/^Start a lane/, 'lanes'],
		[/^Record a capture/, 'captures'],
		[/^Automate with a recipe/, 'automation'],
	] as const) {
		await card.click();
		await checklist.getByRole('button', { name }).click();
		await expect(window).toHaveURL(new RegExp(`#simulator/${panel}$`));
		await expect(checklist).toBeHidden();
		expect(await harness.hasErrorBoundary()).toBe(false);
	}
});

test('boot from the empty fleet opens creation controls without creating a device', async () => {
	const { window, app } = harness;
	await window.getByRole('button', { name: 'Skip setup' }).click();
	await harness.openPanel('simulator/fleet');
	const current = await window.evaluate(() => {
		const host: Window & { rnDevtools?: SimulatorBridge } = globalThis.window;
		if (!host.rnDevtools) throw new Error('Simulator bridge unavailable');
		return host.rnDevtools.getSimulatorState();
	});
	await app.evaluate(
		({ BrowserWindow }, { channel, current }) => {
			BrowserWindow.getAllWindows()[0]?.webContents.send(channel, {
				...current,
				revision: Number.MAX_SAFE_INTEGER,
				capability: { ...current.capability, status: 'available' },
				devices: [],
				appsByDevice: {},
			});
		},
		{ channel: IPC_CHANNELS.simulatorStateChanged, current }
	);
	await window
		.getByRole('region', { name: 'Get started' })
		.getByRole('button', { name: /^Boot a Simulator/ })
		.click();
	await expect(
		window.getByLabel('Number of Simulators to create')
	).toBeVisible();
	await window.getByRole('button', { name: 'Close creation' }).click();
	await expect(
		window.getByLabel('Number of Simulators to create')
	).toBeHidden();
});
