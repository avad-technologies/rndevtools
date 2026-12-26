import {
	mkdir,
	mkdtemp,
	readFile,
	rm,
	stat,
	writeFile,
} from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import { DesktopSettingsStore } from './desktop-settings-store';

const roots: string[] = [];

afterEach(async () => {
	await Promise.all(
		roots.splice(0).map((root) => rm(root, { recursive: true }))
	);
});

async function fixture() {
	const root = await mkdtemp(
		path.join(tmpdir(), 'rndevtools-desktop-settings-')
	);
	roots.push(root);
	return { root, store: new DesktopSettingsStore(root) };
}

describe('DesktopSettingsStore', () => {
	const udid = '11111111-2222-3333-4444-555555555555';
	const legacySettings = {
		version: 1,
		xcodeDeveloperDirectory: '/Applications/Xcode.app/Contents/Developer',
		appearance: 'dark',
		idleSimulatorShutdown: { enabled: false, timeoutMinutes: 90 },
	};

	it('keeps 0.3.1 settings readable and picks up changes made during a downgrade', async () => {
		const { root, store } = await fixture();
		const legacy = path.join(root, 'settings-v1.json');
		const simulator = path.join(root, 'simulator-settings-v1.json');
		const original = JSON.stringify(legacySettings);
		await writeFile(legacy, original);
		expect(await store.load()).toEqual(legacySettings);

		await Promise.all([
			store.setKeepAwakeSimulators([udid]),
			store.setSimulatorPickOrder([udid]),
		]);
		// 0.3.1 rejects the entire document if it contains any unknown key.
		expect(await readFile(legacy, 'utf8')).toBe(original);
		expect((await stat(simulator)).mode & 0o777).toBe(0o600);
		const preferences = {
			keepAwakeSimulators: [udid],
			simulatorPickOrder: [udid],
		};
		expect(JSON.parse(await readFile(simulator, 'utf8'))).toEqual({
			version: 1,
			...preferences,
		});

		const downgraded = { ...legacySettings, appearance: 'light' };
		await writeFile(legacy, JSON.stringify(downgraded));
		const upgraded = new DesktopSettingsStore(root);
		expect(await upgraded.load()).toEqual({ ...downgraded, ...preferences });
		await upgraded.setAppearance('system');
		expect(JSON.parse(await readFile(legacy, 'utf8'))).toEqual({
			...legacySettings,
			appearance: 'system',
		});
		expect(
			(await new DesktopSettingsStore(root).load()).simulatorPickOrder
		).toEqual([udid]);
	});

	it('keeps deletion locks in their own private file across restarts and concurrent writes', async () => {
		const { root, store } = await fixture();
		await store.load();
		expect(store.protectedSimulatorUdids).toEqual([]);
		const locks = path.join(root, 'simulator-protection-v1.json');
		// The full inventory exceeds the normal 64 KiB settings read limit.
		const all = Array.from(
			{ length: 2_000 },
			(_, index) => `AAAAAAAA-2222-3333-4444-${String(index).padStart(12, '0')}`
		);
		await Promise.all([
			store.setProtectedSimulatorUdids([udid]),
			store.setAppearance('light'),
			store.setSimulatorPickOrder([udid]),
			store.setProtectedSimulatorUdids(all),
		]);
		expect((await stat(locks)).mode & 0o777).toBe(0o600);
		expect(
			JSON.parse(await readFile(path.join(root, 'settings-v1.json'), 'utf8'))
		).toEqual({ version: 1, appearance: 'light' });
		const simulator = path.join(root, 'simulator-settings-v1.json');
		expect(JSON.parse(await readFile(simulator, 'utf8'))).toEqual({
			version: 1,
			simulatorPickOrder: [udid],
		});
		await writeFile(simulator, '{');
		const restored = new DesktopSettingsStore(root);
		await restored.load();
		expect(restored.protectedSimulatorUdids).toEqual(all);
		await expect(
			restored.setProtectedSimulatorUdids(['invalid'])
		).rejects.toThrow();
		await expect(
			restored.setProtectedSimulatorUdids([...all, udid])
		).rejects.toThrow();
		expect(restored.protectedSimulatorUdids).toEqual(all);
		await restored.setProtectedSimulatorUdids([]);
		expect(await new DesktopSettingsStore(root).load()).toEqual({
			version: 1,
			appearance: 'light',
		});
	});

	it('fails closed on malformed deletion locks without disabling unrelated settings or replacing the file', async () => {
		const { root, store } = await fixture();
		await store.load();
		await store.setKeepAwakeSimulators([udid]);
		const file = path.join(root, 'simulator-protection-v1.json');
		for (const bad of [
			'{',
			'{"version":2}',
			'{"version":1,"protectedSimulatorUdids":["bad"]}',
		]) {
			await writeFile(file, bad);
			await store.load();
			expect(store.keepAwakeSimulators).toEqual([udid]);
			expect(() => store.protectedSimulatorUdids).toThrow(
				'Cannot read Simulator deletion protection'
			);
			await expect(store.setProtectedSimulatorUdids([])).rejects.toThrow(
				'Cannot read Simulator deletion protection'
			);
			await store.setAppearance('dark');
			expect(await readFile(file, 'utf8')).toBe(bad);
		}
		await writeFile(
			file,
			JSON.stringify({ version: 1, protectedSimulatorUdids: [udid] })
		);
		await store.load();
		expect(store.protectedSimulatorUdids).toEqual([udid]);
	});

	it('keeps Xcode, appearance and idle shutdown when the Simulator file is malformed', async () => {
		const { root, store } = await fixture();
		const simulator = path.join(root, 'simulator-settings-v1.json');
		await writeFile(
			path.join(root, 'settings-v1.json'),
			JSON.stringify(legacySettings)
		);
		await store.setKeepAwakeSimulators([udid]);
		for (const bad of ['{', '{"version":1,"simulatorPickOrder":["bad"]}']) {
			await writeFile(simulator, bad);
			expect(await store.load()).toEqual(legacySettings);
			expect(store.keepAwakeSimulators).toEqual([]);
			expect(store.idleSimulatorShutdown.enabled).toBe(false);
			await store.setAppearance('dark');
			expect(await readFile(simulator, 'utf8')).toBe(bad);
		}
	});

	it('still honors Keep awake if the older settings file cannot be read', async () => {
		const { root, store } = await fixture();
		await store.setKeepAwakeSimulators([udid]);
		const legacy = path.join(root, 'settings-v1.json');
		await writeFile(legacy, '{"version":2}');
		const reloaded = new DesktopSettingsStore(root);
		await expect(reloaded.load()).rejects.toThrow();
		expect(reloaded.keepAwakeSimulators).toEqual([udid]);
		await reloaded.setSimulatorPickOrder([udid]);
		expect(await readFile(legacy, 'utf8')).toBe('{"version":2}');
	});

	it('atomically persists the selected developer directory with private permissions', async () => {
		const { root, store } = await fixture();
		await store.load();
		await store.setXcodeDeveloperDirectory(
			'/Applications/Xcode.app/Contents/Developer'
		);
		const file = path.join(root, 'settings-v1.json');
		expect((await stat(file)).mode & 0o777).toBe(0o600);
		expect(JSON.parse(await readFile(file, 'utf8'))).toEqual({
			version: 1,
			xcodeDeveloperDirectory: '/Applications/Xcode.app/Contents/Developer',
		});
		expect(await new DesktopSettingsStore(root).load()).toMatchObject({
			xcodeDeveloperDirectory: '/Applications/Xcode.app/Contents/Developer',
		});
	});

	it('defaults the appearance to system and persists a chosen one', async () => {
		const { root, store } = await fixture();
		await store.load();
		expect(store.appearance).toBe('system');
		await store.setAppearance('light');
		expect(store.appearance).toBe('light');
		const reloaded = new DesktopSettingsStore(root);
		expect(await reloaded.load()).toEqual({ version: 1, appearance: 'light' });
		expect(reloaded.appearance).toBe('light');
	});

	it('defaults idle simulator shutdown to enabled at 30 minutes and persists updates', async () => {
		const { root, store } = await fixture();
		await store.load();
		expect(store.idleSimulatorShutdown).toEqual({
			enabled: true,
			timeoutMinutes: 30,
		});
		await store.setIdleSimulatorShutdown({
			enabled: false,
			timeoutMinutes: 60,
		});
		expect(store.idleSimulatorShutdown).toEqual({
			enabled: false,
			timeoutMinutes: 60,
		});
		const reloaded = new DesktopSettingsStore(root);
		expect(await reloaded.load()).toEqual({
			version: 1,
			idleSimulatorShutdown: { enabled: false, timeoutMinutes: 60 },
		});
		expect(reloaded.idleSimulatorShutdown).toEqual({
			enabled: false,
			timeoutMinutes: 60,
		});
		await expect(
			store.setIdleSimulatorShutdown({ enabled: true, timeoutMinutes: 0 })
		).rejects.toThrow();
	});

	it('keeps no Simulator awake by default and persists the chosen ones', async () => {
		const { root, store } = await fixture();
		await store.load();
		expect(store.keepAwakeSimulators).toEqual([]);
		await store.setKeepAwakeSimulators([udid]);
		expect(store.keepAwakeSimulators).toEqual([udid]);
		const reloaded = new DesktopSettingsStore(root);
		expect(await reloaded.load()).toEqual({
			version: 1,
			keepAwakeSimulators: [udid],
		});
		expect(reloaded.keepAwakeSimulators).toEqual([udid]);
		await expect(
			store.setKeepAwakeSimulators(['not-a-udid'])
		).rejects.toThrow();

		await store.setKeepAwakeSimulators([]);
		expect(await new DesktopSettingsStore(root).load()).toEqual({ version: 1 });
	});

	it('stores the order new lanes pick Simulators in, and forgets an empty one', async () => {
		const order = [
			'BBBBBBBB-2222-3333-4444-555555555555',
			'AAAAAAAA-2222-3333-4444-555555555555',
		];
		const { root, store } = await fixture();
		await store.load();
		expect(store.simulatorPickOrder).toEqual([]);
		await store.setSimulatorPickOrder(order);
		const reloaded = new DesktopSettingsStore(root);
		await reloaded.load();
		expect(reloaded.simulatorPickOrder).toEqual(order);
		await expect(store.setSimulatorPickOrder(['nope'])).rejects.toThrow();
		await store.setSimulatorPickOrder([]);
		expect(await new DesktopSettingsStore(root).load()).toEqual({ version: 1 });
	});

	it('keeps every other field when one changes, even with writes queued together', async () => {
		const { root, store } = await fixture();
		await store.load();
		await Promise.all([
			store.setXcodeDeveloperDirectory(
				'/Applications/Xcode.app/Contents/Developer'
			),
			store.setAppearance('dark'),
		]);
		expect(await new DesktopSettingsStore(root).load()).toEqual({
			version: 1,
			xcodeDeveloperDirectory: '/Applications/Xcode.app/Contents/Developer',
			appearance: 'dark',
		});

		await store.setXcodeDeveloperDirectory(undefined);
		expect(
			JSON.parse(await readFile(path.join(root, 'settings-v1.json'), 'utf8'))
		).toEqual({ version: 1, appearance: 'dark' });
	});

	it('fails closed on malformed state instead of replacing it', async () => {
		const { root, store } = await fixture();
		await writeFile(path.join(root, 'settings-v1.json'), '{"version":2}');
		await expect(store.load()).rejects.toThrow();
	});

	it('recovers its write queue after failure and persists only a successful selection', async () => {
		const { root, store } = await fixture();
		await store.load();
		await rm(root, { recursive: true });
		await writeFile(root, 'blocks directory recreation');

		await expect(
			store.setXcodeDeveloperDirectory(
				'/Applications/Failed.app/Contents/Developer'
			)
		).rejects.toThrow();

		await rm(root);
		await mkdir(root);
		await store.setXcodeDeveloperDirectory(
			'/Applications/Xcode.app/Contents/Developer'
		);
		expect(await new DesktopSettingsStore(root).load()).toEqual({
			version: 1,
			xcodeDeveloperDirectory: '/Applications/Xcode.app/Contents/Developer',
		});
	});
});
