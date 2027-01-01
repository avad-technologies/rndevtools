import { once } from 'node:events';
import { expect, test } from '@playwright/test';
import { WebSocket } from 'ws';
import {
	createEmptyDeviceTools,
	DESKTOP_PROTOCOL_VERSION,
} from '../src/shared/protocol';
import { DesktopHarness } from './harness';

let desktop: DesktopHarness;
const sockets: WebSocket[] = [];
test.beforeEach(async () => {
	desktop = await DesktopHarness.launch({ agentSetupDoctor: false });
	await desktop.app.evaluate(({ BrowserWindow }) =>
		BrowserWindow.getAllWindows()[0]?.setSize(1040, 700)
	);
});
test.afterEach(async () => {
	for (const socket of sockets.splice(0)) socket.terminate();
	await desktop?.close();
});
test('trace, safe copy, saved search, comparison and tool palette at minimum size', async () => {
	const p = desktop.window;
	await desktop.openPanel('network');
	const width = p.getByRole('slider', { name: 'Inspector width' });
	await width.press('ArrowLeft');
	await expect(width).toHaveValue('43');
	await p.getByRole('button', { name: 'Compare', exact: true }).click();
	await expect(p.getByText('Compare requests')).toBeVisible();
	await p.getByRole('button', { name: 'End comparison' }).click();
	await p.getByLabel('Search network requests').fill('GET');
	await p.getByRole('button', { name: 'Saved filters' }).click();
	await p.getByRole('button', { name: 'Save search' }).click();
	await p.keyboard.press('Escape');
	await p.getByRole('button', { name: 'Open trace' }).click();
	await expect(p.getByRole('heading', { name: 'Session trace' })).toBeVisible();
	await expect(p.locator('.trace-detail')).toContainText('Request');
	await desktop.screenshot('trace-min');
	await p.getByRole('button', { name: 'Handoff' }).click();
	await p.getByLabel('Log levels').check();
	const preview = (await p.locator('dialog pre').textContent()) ?? '';
	expect(preview).not.toMatch(/https?:|authorization|cookie|Bearer/i);
	await p.evaluate(() => {
		Object.defineProperty(navigator, 'clipboard', {
			value: {
				writeText: async (text: string) => {
					document.body.dataset.copied = text;
				},
			},
		});
	});
	await p.getByRole('button', { name: 'Copy handoff' }).click();
	await expect(p.locator('body')).toHaveAttribute('data-copied', preview);
	await desktop.screenshot('handoff-min');
	await p.keyboard.press('Escape');
	await p.keyboard.press('Control+k');
	await p.getByLabel('Search sessions, tools and actions').fill('network');
	await p.keyboard.press('Enter');
	await p.getByRole('button', { name: 'Saved filters' }).click();
	await p.locator('.trace-link').filter({ hasText: 'GET' }).click();
	await expect(p.getByLabel('Search network requests')).toHaveValue('GET');
});
test('component assertions and draft survive navigation, detect external changes and keep teardown', async () => {
	const p = desktop.window;
	await desktop.openPanel('components');
	await p.getByRole('button', { name: 'New assertion recipe' }).click();
	const name = p.getByLabel('Recipe name');
	await expect(name).toHaveValue('Component check');
	await name.fill('Retry check');
	await desktop.openPanel('simulator/lanes');
	await desktop.openPanel('simulator/automation');
	await expect(name).toHaveValue('Retry check');
	await p.getByRole('button', { name: 'Save', exact: true }).click();
	await expect(
		p.getByRole('button', { name: 'Save', exact: true })
	).toBeDisabled();
	await desktop.openPanel('components');
	await p.getByRole('button', { name: 'Add assertion to Retry check' }).click();
	await expect(p.getByRole('button', { name: /Run · 2/ })).toBeVisible();
	await p.evaluate(async () => {
		const bridge = window.rnDevtools;
		const id = (await bridge?.getRecipeState())?.recipes[0]?.id;
		if (!bridge || !id) throw Error('Recipe not saved');
		const recipe = await bridge.getRecipe(id);
		if (recipe?.steps[0]?.kind !== 'assert')
			throw Error('Expected saved assertion');
		await bridge.saveRecipe({
			...recipe,
			revision: recipe.revision + 1,
			name: 'Shared change',
			updatedAt: Date.now(),
		});
	});
	await expect(p.getByText('Saved revision changed')).toBeVisible();
	await expect(
		p.getByRole('button', { name: 'Save', exact: true })
	).toBeDisabled();
	await desktop.screenshot('conflict-min');
	await p.getByRole('button', { name: 'Review changes' }).click();
	await expect(p.locator('dialog')).toContainText('Added');
	await p.keyboard.press('Escape');
	await p.getByRole('button', { name: 'Visual check' }).click();
	await expect(p.getByRole('button', { name: /Cleanup · 2/ })).toBeVisible();
});
test('real loopback clients with duplicate names cannot redirect confirmations or profile drafts', async () => {
	const p = desktop.window;
	await desktop.openPanel('network');
	const port = await p.evaluate(
		async () => (await window.rnDevtools?.getBootstrap())?.state.broker.port
	);
	const received: string[] = [];
	async function connect(id: string) {
		const socket = new WebSocket(`ws://127.0.0.1:${port}/device`);
		sockets.push(socket);
		await once(socket, 'open');
		socket.on('message', (raw) => {
			const envelope = JSON.parse(raw.toString());
			if (envelope.type === 'action')
				received.push(`${id}/${envelope.action.command}`);
		});
		socket.send(
			JSON.stringify({
				type: 'hello',
				protocolVersion: DESKTOP_PROTOCOL_VERSION,
				device: {
					id,
					name: 'Same phone',
					platform: 'ios',
					capabilities: ['network.clear', 'network.setProfile'],
				},
			})
		);
		return socket;
	}
	const device = p.getByLabel('Selected development device');
	const profile = p.getByLabel('Instrumented fetch network profile');
	const alpha = await connect('alpha');
	await expect(device).toHaveValue('alpha');
	await p.keyboard.press('Control+k');
	await p.getByRole('button', { name: 'Customize selected app label' }).click();
	await p.getByLabel('Short name').fill('My local app');
	await p.getByLabel('Environment label').fill('Test');
	await p.getByRole('button', { name: 'Save label' }).click();
	await expect(p.locator('.session-search')).toContainText('My local app');
	await profile.selectOption('offline');
	const clear = p.getByRole('button', { name: 'Clear', exact: true });
	await clear.click();
	const confirm = p.getByRole('button', {
		name: 'Clear requests',
		exact: true,
	});
	await expect(confirm).toBeVisible();
	const bravo = await connect('bravo');
	bravo.send(
		JSON.stringify({
			type: 'snapshot',
			sequence: 1,
			sentAt: Date.now(),
			tools: createEmptyDeviceTools(),
		})
	);
	await expect(device.locator('option[value="bravo"]')).toHaveCount(1);
	await expect(device).toHaveValue('alpha');
	const response = once(alpha, 'message');
	await confirm.click();
	await expect.poll(() => received).toEqual(['alpha/clear']);
	const [raw] = await response;
	await device.selectOption('bravo');
	await expect(p.locator('.session-search')).not.toContainText('My local app');
	alpha.send(
		JSON.stringify({
			type: 'action-result',
			ok: true,
			actionId: JSON.parse(raw.toString()).action.actionId,
		})
	);
	await expect(p.getByText(/alpha · Network buffer cleared/)).toBeVisible();
	await expect(profile).toHaveValue('lte');
	await device.selectOption('alpha');
	await expect(profile).toHaveValue('lte');
	await profile.selectOption('offline');
	await clear.click();
	await expect(confirm).toBeVisible();
	const oldGeneration = await p.evaluate(
		async () =>
			(await window.rnDevtools?.getBootstrap())?.state.devices.find(
				(d) => d.info.id === 'alpha'
			)?.connectedAt
	);
	if (!oldGeneration) throw Error('Missing connected session');
	await connect('alpha');
	await expect(confirm).toHaveCount(0);
	const stale = await p.evaluate(
		async (generation) =>
			window.rnDevtools?.runAction(
				{
					actionId: 'stale',
					deviceId: 'alpha',
					tool: 'network',
					command: 'clear',
					payload: {},
				},
				generation
			),
		oldGeneration
	);
	expect(stale?.ok).toBe(false);
	await expect(p.locator('.session-search')).not.toContainText('My local app');
	await expect(profile).toHaveValue('lte');
	expect(received).toEqual(['alpha/clear']);
});

test('keeping drafts on Quit leaves the broker running', async () => {
	const p = desktop.window;
	await desktop.openPanel('simulator/automation');
	await p.getByRole('button', { name: 'New recipe' }).click();
	await p.getByLabel('Recipe name').fill('Retain this draft');
	const prompted = await desktop.app.evaluate(({ dialog, app }) => {
		const show = dialog.showMessageBoxSync;
		let asked = false;
		dialog.showMessageBoxSync = () => {
			asked = true;
			return 0;
		};
		try {
			app.quit();
			return asked;
		} finally {
			dialog.showMessageBoxSync = show;
		}
	});
	expect(prompted).toBe(true);
	await expect(p.getByLabel('Recipe name')).toHaveValue('Retain this draft');
	expect(
		await p.evaluate(
			async () => (await window.rnDevtools?.getBootstrap())?.state.broker.status
		)
	).toBe('listening');
});

test('compares two saved checkpoints and remembers only source exclusions', async () => {
	const p = desktop.window;
	await desktop.openPanel('restore');
	await p.getByRole('button', { name: 'Capture current state' }).click();
	const compare = p.getByLabel('Compare saved previews against');
	await expect(compare.locator('option')).toHaveCount(2);
	await compare.selectOption({ index: 1 });
	await expect(
		p.getByText('Comparison checkpoint', { exact: true })
	).toBeVisible();
	await p
		.getByRole('button', { name: 'Included', exact: true })
		.first()
		.click();
	await p.getByRole('button', { name: 'Remember exclusions' }).click();
	await desktop.openPanel('console');
	await desktop.openPanel('restore');
	await expect(
		p.getByRole('button', { name: 'Include', exact: true }).first()
	).toBeVisible();
});
