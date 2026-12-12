import {
	mkdir,
	mkdtemp,
	readFile,
	realpath,
	rm,
	stat,
	symlink,
	writeFile,
} from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import {
	androidCommandSchema,
	androidOperationSchema,
	androidStateSchema,
} from '../shared/android-protocol';
import type { AndroidEmulatorPort } from './android-emulator';
import { AndroidService } from './android-service';
import { type MetroSupervisorPort, NotLaneMetroError } from './lane-metro';

const codex = { kind: 'codex', sessionId: 'thread-one' } as const;
const claude = { kind: 'claude', sessionId: 'thread-two' } as const;
const serial = 'emulator-5556';
const target = { serial, transportId: '7' };
const emulator = { avd: 'Example_1', state: 'running', ...target } as const;
const other = {
	avd: 'Example_2',
	state: 'running',
	serial: 'emulator-5558',
	transportId: '8',
} as const;
let tmp: string;
let app: string;
let app2: string;
let directory: string;
async function writeProject(location: string) {
	await mkdir(location);
	await writeFile(
		path.join(location, 'app.json'),
		JSON.stringify({
			expo: {
				scheme: 'example',
				android: { package: 'com.example.app' },
				ios: { bundleIdentifier: 'com.example.ios' },
			},
		})
	);
}
beforeEach(async () => {
	tmp = await realpath(await mkdtemp(path.join(os.tmpdir(), 'android-test-')));
	directory = path.join(tmp, 'data');
	app = path.join(tmp, 'ExampleApp');
	app2 = path.join(tmp, 'Other');
	await Promise.all([writeProject(app), writeProject(app2)]);
});
afterEach(async () => rm(tmp, { recursive: true, force: true }));
function deferred() {
	let resolve: () => void = () => undefined;
	const promise = new Promise<void>((settle) => {
		resolve = settle;
	});
	return { promise, resolve };
}
function fixture() {
	const adb = {
		list: vi.fn<AndroidEmulatorPort['list']>(async () => [emulator, other]),
		boot: vi.fn<AndroidEmulatorPort['boot']>(async (avd) =>
			avd === emulator.avd ? emulator : other
		),
		installed: vi.fn(async () => true),
		install: vi.fn(async () => {}),
		launch: vi.fn(async () => {}),
		shutdown: vi.fn(async () => {}),
		input: vi.fn(async () => {}),
		screenshot: vi.fn(async () => Buffer.from('png')),
	} satisfies AndroidEmulatorPort;
	const running = new Set<number>();
	const metro = {
		checkStart: vi.fn(async () => {}),
		isPortFree: vi.fn(async () => true),
		start: vi.fn<MetroSupervisorPort['start']>(async ({ port }) => {
			running.add(port + 1);
			return port + 1;
		}),
		stop: vi.fn<MetroSupervisorPort['stop']>(async (pid) => {
			running.delete(pid);
		}),
		isProcessRunning: vi.fn((pid: number) => running.has(pid)),
		isHealthy: vi.fn(async () => true),
		verifyOwnership: vi.fn(async () => true),
		appendLogNote: vi.fn(async () => {}),
		readLogTail: vi.fn(async () => ''),
	} satisfies MetroSupervisorPort;
	const restart = () => new AndroidService(directory, adb, metro);
	const service = restart();
	const up = (
		worktreePath = app,
		owner: typeof codex | typeof claude = codex,
		id = serial
	) =>
		service.runAgent(
			{ kind: 'android', operation: 'up', serial: id, worktreePath },
			owner
		);
	return { adb, metro, service, restart, up };
}
describe('Android lane ownership', () => {
	it('starts distinct Metros in parallel, reuses only its own lane and restores both after a desktop restart', async () => {
		const { up, service, metro, restart, adb } = fixture();
		const results = await Promise.all([up(), up(app2, claude, other.serial)]);
		expect(results[0]).toMatchObject({
			lane: {
				serial,
				owner: 'Codex',
				metro: 'ready',
				packageName: 'com.example.app',
			},
		});
		expect(results[1]).toMatchObject({
			lane: { serial: other.serial, owner: 'Claude' },
		});
		const state = androidStateSchema.parse(await restart().state());
		expect(state.lanes.map((item) => item.port).sort()).toEqual([8400, 8401]);
		expect(JSON.stringify(state)).not.toMatch(/thread-|sessionId|pid/);
		expect(adb.launch).toHaveBeenCalledWith(
			emulator,
			'com.example.app',
			expect.stringContaining('10.0.2.2%3A84'),
			true
		);
		expect(metro.start).toHaveBeenCalledWith(
			expect.objectContaining({ worktreePath: app, androidEmulator: true })
		);
		await up();
		expect(metro.start).toHaveBeenCalledTimes(2);
		await service.runAgent(
			{ kind: 'android', operation: 'down', worktreePath: app },
			codex
		);
		expect((await restart().state()).lanes.map((l) => l.serial)).toEqual([
			other.serial,
		]);
		expect(adb.shutdown).not.toHaveBeenCalled();
	});
	it('reserves an AVD and a worktree before asynchronous launch', async () => {
		const { up, metro } = fixture();
		const results = await Promise.allSettled([
			up(),
			up(app2, claude),
			up(app, claude, other.serial),
		]);
		expect(
			results.filter((r) => r.status === 'fulfilled').length
		).toBeGreaterThan(0);
		expect(metro.start.mock.calls.length).toBeLessThanOrEqual(2);
		const starts = metro.start.mock.calls.map(([call]) => call.worktreePath);
		expect(new Set(starts).size).toBe(starts.length);
	});
	it('never takes a running device by default and excludes an AVD already leased', async () => {
		const { service, adb } = fixture();
		const command = {
			kind: 'android',
			operation: 'up',
			worktreePath: app,
		} as const;
		await expect(service.runAgent(command, codex)).rejects.toThrow(
			'stopped emulator'
		);
		adb.list.mockResolvedValue([
			emulator,
			{ avd: other.avd, state: 'stopped' },
		]);
		await service.runAgent(command, codex);
		expect(adb.boot).toHaveBeenCalledWith(other.avd);
		await expect(
			service.runAgent({ ...command, worktreePath: app2 }, claude)
		).rejects.toThrow('stopped emulator');
	});
	it('refuses another session’s controls, including another thread of the same agent', async () => {
		const { service, up, adb, metro } = fixture();
		await up();
		await expect(up(app, claude)).rejects.toThrow('Another session');
		await expect(up(app2, claude)).rejects.toThrow('assigned');
		for (const owner of [
			claude,
			undefined,
			{ ...codex, sessionId: 'second' },
		]) {
			for (const operation of [
				'capture',
				'launch',
				'down',
				'shutdown',
			] as const) {
				await expect(
					service.runAgent({ kind: 'android', operation, serial }, owner)
				).rejects.toThrow('Another session');
			}
		}
		await expect(
			service.runAgent(
				{ kind: 'android', operation: 'input', serial, inputKind: 'back' },
				claude
			)
		).rejects.toThrow('Another session');
		await expect(
			service.runAgent(
				{ kind: 'android', operation: 'install', serial, apkPath: '/test.apk' },
				claude
			)
		).rejects.toThrow('Another session');
		expect(adb.input).not.toHaveBeenCalled();
		expect(adb.install).not.toHaveBeenCalled();
		expect(metro.stop).not.toHaveBeenCalled();
	});
	it('pins the original transport even on restart and permits cleanup when the emulator is missing', async () => {
		const { up, adb, restart, metro } = fixture();
		await up();
		adb.list.mockResolvedValue([{ ...emulator, transportId: '12' }]);
		await expect(
			restart().runAgent(
				{ kind: 'android', operation: 'input', serial, inputKind: 'home' },
				codex
			)
		).rejects.toThrow('identity changed');
		adb.list.mockRejectedValue(new Error('Missing Android SDK'));
		expect(await restart().state()).toMatchObject({
			error: 'Missing Android SDK',
			lanes: [{ serial }],
		});
		await restart().runAgent(
			{ kind: 'android', operation: 'down', serial },
			codex
		);
		expect(metro.stop).toHaveBeenCalledTimes(1);
	});
	it('reports transport replacement even if Metro is healthy and rejects stale stop', async () => {
		const { up, service, adb, metro } = fixture();
		await up();
		adb.list.mockResolvedValue([{ ...emulator, transportId: '22' }]);
		await expect(
			service.runAgent({ kind: 'android', operation: 'status', serial })
		).resolves.toMatchObject({
			lane: { transportId: '7', metro: 'ready' },
			connected: false,
		});
		const confirm = vi.fn(async () => true);
		const stale = await service.runDesktop(
			{ operation: 'down', serial, transportId: '22' },
			confirm
		);
		expect(stale.error).toMatch(/changed/);
		expect(confirm).not.toHaveBeenCalled();
		expect(metro.stop).not.toHaveBeenCalled();
	});
	it('releases only the requesting session and leaves the device running', async () => {
		const { up, service, adb } = fixture();
		await up();
		await up(app2, claude, other.serial);
		await expect(service.release(codex)).resolves.toEqual({
			stopped: [serial],
			errors: [],
		});
		expect((await service.state()).lanes.map((lane) => lane.serial)).toEqual([
			other.serial,
		]);
		expect(adb.shutdown).not.toHaveBeenCalled();
	});
	it('cancels a cold boot before Metro starts and lets other sessions proceed', async () => {
		const { service, adb, metro, up } = fixture();
		const boot = deferred();
		const resume = deferred();
		adb.list.mockResolvedValueOnce([{ avd: emulator.avd, state: 'stopped' }]);
		adb.boot.mockImplementationOnce(async () => {
			boot.resolve();
			await resume.promise;
			return emulator;
		});
		const pending = service.runAgent(
			{ kind: 'android', operation: 'up', worktreePath: app },
			codex
		);
		await boot.promise;
		const release = service.release(codex);
		await expect(up()).rejects.toThrow('being released');
		await up(app2, claude, other.serial);
		resume.resolve();
		await expect(pending).rejects.toThrow('being released');
		await expect(release).resolves.toEqual({ stopped: [], errors: [] });
		expect(metro.start).toHaveBeenCalledOnce();
		expect((await service.state()).lanes.map((lane) => lane.serial)).toEqual([
			other.serial,
		]);
		expect(adb.shutdown).not.toHaveBeenCalled();
	});
	it.each(['spawn', 'launch'] as const)(
		'drains a pending %s and releases its exact Metro once',
		async (stage) => {
			const { service, adb, metro, up, restart } = fixture();
			const entered = deferred();
			const resume = deferred();
			if (stage === 'spawn') {
				const start = metro.start.getMockImplementation();
				if (!start) throw new Error('Missing fixture Metro');
				metro.start.mockImplementationOnce(async (request) => {
					entered.resolve();
					await resume.promise;
					return start(request);
				});
			} else {
				adb.installed.mockImplementationOnce(async () => {
					entered.resolve();
					await resume.promise;
					return true;
				});
			}
			const pending = up();
			await entered.promise;
			const release = service.release(codex);
			const duplicate = service.release(codex);
			resume.resolve();
			await expect(pending).rejects.toThrow('being released');
			for (const cleanup of [release, duplicate])
				await expect(cleanup).resolves.toEqual({
					stopped: [serial],
					errors: [],
				});
			expect(metro.stop).toHaveBeenCalledOnce();
			expect(adb.launch).not.toHaveBeenCalled();
			expect((await restart().state()).lanes).toEqual([]);
			await expect(up()).resolves.toMatchObject({ lane: { serial } });
		}
	);
	it('keeps device inventory and other lanes visible when one ownership probe fails', async () => {
		const { up, service, metro } = fixture();
		await up();
		await up(app2, claude, other.serial);
		metro.verifyOwnership.mockRejectedValueOnce(new Error('Check Metro'));
		const state = await service.state();
		expect(state.lanes).toHaveLength(2);
		expect(state.devices).toHaveLength(2);
		expect(state.error).toMatch(/Check Metro/);
	});
	it('never signals a reused PID or loses a lane on indeterminate ownership', async () => {
		const { up, service, metro } = fixture();
		await up();
		const stop = () =>
			service.runAgent({ kind: 'android', operation: 'down', serial }, codex);
		metro.verifyOwnership.mockRejectedValueOnce(new Error('Try again'));
		await expect(stop()).rejects.toThrow('Try again');
		expect((await service.state()).lanes).toHaveLength(1);
		metro.verifyOwnership.mockRejectedValueOnce(
			new NotLaneMetroError('PID reused')
		);
		await stop();
		expect(metro.stop).not.toHaveBeenCalled();
	});
	it('keeps a recoverable lane after an unsuccessful launch and validates the development identity', async () => {
		const { up, service, adb } = fixture();
		await writeFile(
			path.join(app, '.rndevtools.json'),
			JSON.stringify({
				lane: {
					android: { scheme: 'example-dev', package: 'com.example.dev' },
				},
			})
		);
		adb.installed.mockResolvedValueOnce(false);
		await expect(up()).resolves.toMatchObject({
			installed: false,
			lane: { packageName: 'com.example.dev', scheme: 'example-dev' },
		});
		adb.launch.mockRejectedValueOnce(new Error('Missing activity'));
		await expect(up()).rejects.toThrow('Missing activity');
		await expect(
			service.runAgent({
				kind: 'android',
				operation: 'status',
				worktreePath: app,
			})
		).resolves.toMatchObject({ lane: { serial } });
		await expect(
			service.runAgent(
				{ kind: 'android', operation: 'shutdown', serial },
				codex
			)
		).rejects.toThrow('Stop the Android lane');
	});
	it('does not launch before validation or after cancellation', async () => {
		const { up, service, metro, adb } = fixture();
		await writeFile(
			path.join(app, '.rndevtools.json'),
			JSON.stringify({
				lane: { android: { scheme: 'example', package: 'not a package' } },
			})
		);
		await expect(up()).rejects.toThrow('lane.android');
		await expect(
			service.runAgent(
				{ kind: 'android', operation: 'up', worktreePath: app2 },
				codex,
				AbortSignal.abort()
			)
		).rejects.toThrow();
		expect(metro.start).not.toHaveBeenCalled();
		expect(adb.boot).not.toHaveBeenCalled();
	});
	it.each([
		{ scheme: 'example', package: 'com.example.dev' },
		{ scheme: 'example-dev', package: 'com.example.app' },
	])(
		'never restarts the previous Android variant after a change to $scheme / $package',
		async (android) => {
			const { up, service, adb, metro } = fixture();
			await up();
			adb.launch.mockClear();
			await writeFile(
				path.join(app, '.rndevtools.json'),
				JSON.stringify({ lane: { android } })
			);
			for (const operation of ['up', 'launch'] as const) {
				await expect(
					service.runAgent(
						{ kind: 'android', operation, worktreePath: app, restart: true },
						codex
					)
				).rejects.toThrow('Android app identity changed');
			}
			expect(adb.launch).not.toHaveBeenCalled();
			expect(metro.start).toHaveBeenCalledOnce();
			await service.runAgent(
				{ kind: 'android', operation: 'down', serial },
				codex
			);
			await expect(up()).resolves.toMatchObject({
				lane: { packageName: android.package, scheme: android.scheme },
			});
		}
	);
	it('fails closed on corrupt records', async () => {
		const { service, adb } = fixture();
		await mkdir(directory);
		await writeFile(path.join(directory, 'lanes.json'), '{');
		expect((await service.state()).error).toMatch(/restore/);
		await expect(
			service.runAgent({ kind: 'android', operation: 'shutdown', serial })
		).rejects.toThrow('restore');
		expect(adb.shutdown).not.toHaveBeenCalled();
	});
	it('stops the new Metro on a failed durable write', async () => {
		const { service, metro, up } = fixture();
		await service.state();
		await mkdir(path.join(directory, 'lanes.json'));
		await expect(up()).rejects.toThrow();
		expect(metro.stop).toHaveBeenCalledTimes(1);
		expect((await service.state()).lanes).toEqual([]);
	});
});
describe('Android IPC and CLI', () => {
	it('only accepts picked canonical app directories and live transports', async () => {
		const { service, metro, adb } = fixture();
		const confirm = vi.fn(async () => true);
		const action = { operation: 'up', worktree: app, ...target } as const;
		expect((await service.runDesktop(action, confirm)).error).toMatch(/picker/);
		await service.addProject(app);
		await rm(app, { recursive: true });
		await symlink(app2, app);
		expect((await service.runDesktop(action, confirm)).error).toMatch(/moved/);
		expect(metro.start).not.toHaveBeenCalled();
		expect(
			(
				await service.runDesktop(
					{ operation: 'input', serial, transportId: '10', kind: 'back' },
					confirm
				)
			).error
		).toMatch(/connection changed/);
		expect(adb.input).not.toHaveBeenCalled();
	});
	it('supports a passive viewer while protecting the agent’s lane and requiring native confirmation', async () => {
		const { service, up, metro } = fixture();
		await up();
		const confirm = vi.fn(async () => false);
		expect(
			(await service.runDesktop({ operation: 'capture', ...target }, confirm))
				.image
		).toMatch(/^data:image\/png;base64,/);
		expect(
			(
				await service.runDesktop(
					{ operation: 'input', kind: 'home', ...target },
					confirm
				)
			).error
		).toMatch(/Another session/);
		await service.runDesktop({ operation: 'down', ...target }, confirm);
		expect(confirm).toHaveBeenCalledOnce();
		expect(metro.stop).not.toHaveBeenCalled();
		await service.runDesktop(
			{ operation: 'down', ...target },
			async () => true
		);
		expect(metro.stop).toHaveBeenCalledOnce();
	});
	it('validates flat input, saves a private file for MCP and keeps images off the agent socket', async () => {
		const { service, adb } = fixture();
		const input = {
			kind: 'android',
			operation: 'input',
			serial,
			inputKind: 'swipe',
			fromX: 0,
			fromY: 0,
			toX: 1,
			toY: 1,
		} as const;
		await service.runAgent(input);
		expect(adb.input).toHaveBeenCalledWith(emulator, {
			kind: 'swipe',
			fromX: 0,
			fromY: 0,
			toX: 1,
			toY: 1,
			durationMs: 300,
		});
		expect(
			androidCommandSchema.safeParse({ ...input, fromX: 1.01 }).success
		).toBe(false);
		expect(
			androidCommandSchema.safeParse({ ...input, serial: 'phone' }).success
		).toBe(false);
		expect(
			androidOperationSchema.safeParse({
				serial,
				operation: 'install',
				apkPath: '/tmp/example.apk',
			}).success
		).toBe(false);
		const result = (await service.runAgent({
			kind: 'android',
			operation: 'capture',
			serial,
		})) as { path: string };
		expect(result).toEqual({
			serial,
			capture: { mimeType: 'image/png', bytes: 3 },
			path: expect.any(String),
		});
		expect((await stat(result.path)).mode & 0o777).toBe(0o600);
		expect(await readFile(result.path, 'utf8')).toBe('png');
	});
});
