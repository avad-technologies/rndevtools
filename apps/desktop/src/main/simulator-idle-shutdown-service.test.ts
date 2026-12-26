import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { afterEach, describe, expect, it, vi } from 'vitest';
import type { AgentState } from '../shared/agent-protocol';
import type { DeviceHold } from '../shared/device-hold';
import type { LaneState, LaneView } from '../shared/lane-protocol';
import {
	createEmptyDeviceTools,
	DESKTOP_PROTOCOL_VERSION,
	type DesktopState,
	type DeviceSession,
} from '../shared/protocol';
import type { RecipeState } from '../shared/recipe-protocol';
import {
	DEFAULT_IDLE_SIMULATOR_SHUTDOWN_SETTINGS,
	IDLE_SHUTDOWN_WARNING_MS,
	type IdleSimulatorShutdownSettings,
	RELEASED_SIMULATOR_SHUTDOWN_DELAY_MS,
} from '../shared/simulator-idle-shutdown-protocol';
import type {
	SimulatorCapability,
	SimulatorDevice,
} from '../shared/simulator-protocol';
import { PASSIVE_CAPTURE_ACTION_PREFIX } from '../shared/simulator-work';
import type { SlimmingState } from '../shared/slimming-protocol';
import {
	IDLE_SHUTDOWN_ACTION_PREFIX,
	SimulatorIdleShutdownService,
} from './simulator-idle-shutdown-service';
import {
	type SimulatorHostProvider,
	SimulatorService,
} from './simulator-service';

const RUNTIME = 'com.apple.CoreSimulator.SimRuntime.iOS-26-0';
const DEVICE_TYPE = 'com.apple.CoreSimulator.SimDeviceType.iPhone-17-Pro';
const UDID_A = '11111111-2222-3333-4444-555555555555';
const UDID_B = '22222222-3333-4444-5555-666666666666';
const MINUTE = 60_000;

const AVAILABLE_CAPABILITY: SimulatorCapability = {
	status: 'available',
	platform: 'darwin',
	xcodeVersion: 'Xcode 26.6',
	xcodeBuild: '17G100',
	licenseStatus: 'accepted',
	hostArchitecture: 'arm64',
	runtimeAvailability: { total: 1, available: 1 },
	features: {
		deviceManagement: true,
		apps: true,
		deepLinks: true,
		location: true,
		push: true,
		privacy: true,
		ui: true,
		statusBar: true,
		keychain: true,
		screenshot: true,
		video: true,
	},
};

const tempDirs: string[] = [];
const activeServices: Array<{ stop: () => Promise<void> }> = [];

afterEach(async () => {
	vi.useRealTimers();
	for (const service of activeServices.splice(0).reverse()) {
		await service.stop();
	}
	await Promise.all(
		tempDirs.splice(0).map((dir) => rm(dir, { recursive: true, force: true }))
	);
});

function makeDevice(
	udid: string,
	name: string,
	state: SimulatorDevice['state'] = 'booted'
): SimulatorDevice {
	return {
		udid,
		name,
		state,
		runtimeIdentifier: RUNTIME,
		deviceTypeIdentifier: DEVICE_TYPE,
		isAvailable: true,
	};
}

function createFakeHost(initialDevices: SimulatorDevice[]) {
	let devices = initialDevices.map((d) => ({ ...d }));
	const shutdownCalls: string[] = [];
	let failShutdown = false;
	let beforeShutdown: (() => void | Promise<void>) | undefined;

	const provider: SimulatorHostProvider = {
		discover: vi.fn(async () => AVAILABLE_CAPABILITY),
		inventory: vi.fn(async () => ({
			runtimes: [
				{
					identifier: RUNTIME,
					name: 'iOS 26.0',
					version: '26.0',
					isAvailable: true,
				},
			],
			deviceTypes: [
				{
					identifier: DEVICE_TYPE,
					name: 'iPhone 17 Pro',
					productFamily: 'iPhone',
				},
			],
			devices: devices.map((d) => ({ ...d })),
		})),
		listApps: vi.fn(async () => []),
		openSimulator: vi.fn(async () => undefined),
		runSimctl: vi.fn(async (args) => {
			if (args[0] === 'shutdown' && args[1]) {
				await beforeShutdown?.();
				if (failShutdown) {
					throw new Error('CoreSimulator shutdown failed');
				}
				shutdownCalls.push(args[1]);
				devices = devices.map((d) =>
					d.udid === args[1] ? { ...d, state: 'shutdown' } : d
				);
			} else if (args[0] === 'boot' && args[1]) {
				devices = devices.map((d) =>
					d.udid === args[1] ? { ...d, state: 'booted' } : d
				);
			}
			return { stdout: '', stderr: '', exitCode: 0 };
		}),
	};

	return {
		provider,
		shutdownCalls,
		setDevices: (next: SimulatorDevice[]) => {
			devices = next.map((d) => ({ ...d }));
		},
		setFailShutdown: (value: boolean) => {
			failShutdown = value;
		},
		setBeforeShutdown: (fn: (() => void | Promise<void>) | undefined) => {
			beforeShutdown = fn;
		},
	};
}

function createObservablePort<T>(initial: T) {
	let current = initial;
	const listeners = new Set<(state: T) => void>();
	return {
		getState: () => current,
		setState: (next: T) => {
			current = next;
			for (const listener of listeners) listener(current);
		},
		subscribe: (listener: (state: T) => void) => {
			listeners.add(listener);
			return () => listeners.delete(listener);
		},
	};
}

function makeBrokerState(devices: DeviceSession[] = []): DesktopState {
	return {
		protocolVersion: DESKTOP_PROTOCOL_VERSION,
		broker: {
			status: 'listening',
			host: '127.0.0.1',
			port: 47931,
			access: 'loopback',
			urls: ['ws://127.0.0.1:47931/device'],
		},
		devices,
		diagnostics: [],
	};
}

function makeLaneState(lanes: LaneView[] = []): LaneState {
	return {
		revision: 1,
		updatedAt: 0,
		environments: [{ id: 'development', portRange: [8100, 8199] }],
		lanes,
		worktrees: [],
		repositories: [],
		deviceRequests: [],
	};
}

function makeAgentState(
	now: number,
	overrides: Partial<AgentState> = {}
): AgentState {
	return {
		revision: 1,
		updatedAt: now,
		sessions: [],
		byDevice: {},
		claims: [],
		holds: {},
		discovery: { claude: 'ok', codex: 'ok' },
		...overrides,
	};
}

function makeSlimmingState(jobs: SlimmingState['jobs'] = []): SlimmingState {
	return {
		revision: 1,
		updatedAt: 0,
		setting: { experimentalMutationsEnabled: false },
		helper: { status: 'available', readOnlyAvailable: true },
		categories: [],
		profiles: [],
		simulators: [],
		statusBySimulator: {},
		previewBySimulator: {},
		doctorBySimulator: {},
		jobs,
		checkpointBySimulator: {},
		operationsBySimulator: {},
	};
}

function makeRecipeState(runs: RecipeState['runs'] = []): RecipeState {
	return {
		revision: 1,
		updatedAt: 0,
		recipes: [],
		runs,
	};
}

async function waitForCondition(
	predicate: () => boolean,
	timeoutMs = 2_000
): Promise<void> {
	const deadline = Date.now() + timeoutMs;
	while (Date.now() < deadline) {
		if (predicate()) return;
		await new Promise((resolve) => setTimeout(resolve, 5));
	}
	throw new Error('Timed out waiting for condition.');
}

function deferredSave() {
	let resolve: () => void = () => undefined;
	const promise = new Promise<void>((settle) => {
		resolve = settle;
	});
	return { promise, resolve };
}

async function createHarness({
	devices = [makeDevice(UDID_A, 'Slim 1 · iPhone 17 Pro')],
	settings = DEFAULT_IDLE_SIMULATOR_SHUTDOWN_SETTINGS,
	keepAwake = [],
	sweepIntervalMs = 60_000,
	failureCooldownMs = 5 * MINUTE,
}: {
	devices?: SimulatorDevice[];
	settings?: IdleSimulatorShutdownSettings;
	keepAwake?: readonly string[];
	sweepIntervalMs?: number;
	failureCooldownMs?: number;
} = {}) {
	let clock = 1_000_000;
	const now = () => clock;
	const advance = (ms: number) => {
		clock += ms;
	};

	const captureDir = await mkdtemp(path.join(tmpdir(), 'rndevtools-idle-'));
	tempDirs.push(captureDir);

	const host = createFakeHost(devices);
	const simulator = new SimulatorService({
		captureDirectory: captureDir,
		provider: host.provider,
		metricsProvider: {
			sample: vi.fn(async () => ({
				status: 'available' as const,
				byDevice: {},
			})),
		},
		pollIntervalMs: 60 * MINUTE,
		now,
	});
	await simulator.start();
	activeServices.push(simulator);

	const broker = createObservablePort(makeBrokerState());
	const lanesPort = createObservablePort(makeLaneState());
	let holdingLanesOverride:
		| Array<{ simulatorUdid: string; starting?: boolean }>
		| undefined;

	const agentsPort = createObservablePort(makeAgentState(clock));
	let holdsMap = new Map<string, DeviceHold>();

	const slimming = createObservablePort(makeSlimmingState());
	const recipes = createObservablePort(makeRecipeState());

	let persistedSettings: IdleSimulatorShutdownSettings = { ...settings };
	const saveSettings = vi.fn(async (next: IdleSimulatorShutdownSettings) => {
		persistedSettings = { ...next };
	});
	let persistedKeepAwake = keepAwake;
	const saveKeepAwake = vi.fn(async (next: readonly string[]) => {
		persistedKeepAwake = [...next];
	});
	const logs: Array<{ level: 'info' | 'warn'; message: string }> = [];

	const idleService = new SimulatorIdleShutdownService({
		simulator,
		broker,
		lanes: {
			...lanesPort,
			holdingLanes: () =>
				holdingLanesOverride ??
				lanesPort
					.getState()
					.lanes.map(({ simulatorUdid }) => ({ simulatorUdid })),
		},
		agents: {
			...agentsPort,
			holds: () => holdsMap,
		},
		slimming,
		recipes,
		readSettings: () => persistedSettings,
		saveSettings,
		readKeepAwake: () => persistedKeepAwake,
		saveKeepAwake,
		onLog: (level, message) => logs.push({ level, message }),
		sweepIntervalMs,
		failureCooldownMs,
		now,
	});
	idleService.start();
	activeServices.push(idleService);

	return {
		now,
		advance,
		host,
		simulator,
		broker,
		lanes: lanesPort,
		setHoldingLanes: (next: typeof holdingLanesOverride) => {
			holdingLanesOverride = next;
		},
		agents: agentsPort,
		setHolds: (entries: DeviceHold[]) => {
			holdsMap = new Map(
				entries.map((hold) => [hold.simulatorUdid.toUpperCase(), hold])
			);
			agentsPort.setState({
				...agentsPort.getState(),
				holds: Object.fromEntries(holdsMap),
			});
		},
		slimming,
		recipes,
		saveSettings,
		saveKeepAwake,
		logs,
		idleService,
		snooze: () =>
			idleService.setKeepAwake({
				udid: UDID_A.toLowerCase(),
				keepAwake: true,
				durationMinutes: 60,
			}),
		/** Waits out the warning an idle Simulator gets, and the shutdown. */
		finishIdleShutdown: async (udid: string) => {
			expect(idleService.getState().byDevice[udid]).toMatchObject({
				status: 'warning',
				shutdownAt: now() + IDLE_SHUTDOWN_WARNING_MS,
			});
			advance(IDLE_SHUTDOWN_WARNING_MS);
			await idleService.sweep();
			await waitForCondition(() => host.shutdownCalls.includes(udid));
			await waitForCondition(
				() => idleService.getState().recentEvents[0]?.status === 'complete'
			);
		},
	};
}

function makeSession(
	connectedAt: number,
	overrides: Partial<DeviceSession> = {}
): DeviceSession {
	return {
		info: {
			id: 'device-1',
			name: 'ExampleApp',
			platform: 'ios',
			simulatorUdid: UDID_A,
			capabilities: [],
		},
		status: 'online',
		connectedAt,
		lastSeenAt: connectedAt,
		sequence: 1,
		latencyMs: 5,
		tools: createEmptyDeviceTools(),
		...overrides,
	};
}

function toolsAtRoute(currentPath: string): DeviceSession['tools'] {
	return {
		...createEmptyDeviceTools(),
		routes: ['/', '/settings'].map((route) => ({
			id: route,
			path: route,
			name: route,
			kind: 'static' as const,
			isCurrent: route === currentPath,
			isVisible: route === currentPath,
			depth: 0,
		})),
	};
}

function makeLane(startedAt: number): LaneView {
	return {
		id: 'lane-11111111-2222-3333-4444-555555555555',
		worktreePath: '/Users/dev/code/example',
		branch: 'feat/test',
		simulatorUdid: UDID_A,
		environment: 'development',
		port: 8100,
		metro: 'ready',
		logPath: '/Users/dev/lane.log',
		startedAt,
	};
}

function makeHold(
	via: DeviceHold['via'],
	udid = UDID_A,
	sessionId = 'sess-1'
): DeviceHold {
	return {
		simulatorUdid: udid,
		via,
		...(via === 'lane' ? { laneId: makeLane(0).id } : {}),
		holder: { kind: 'claude', sessionId },
		holderLive: true,
	};
}

describe('SimulatorIdleShutdownService', () => {
	it('warns after 30 minutes without use and shuts down through a normal job 5 minutes later', async () => {
		const h = await createHarness();
		expect(h.idleService.getState().settings).toEqual({
			enabled: true,
			timeoutMinutes: 30,
		});
		expect(h.idleService.getState().byDevice[UDID_A]).toMatchObject({
			status: 'idle',
			idleUntilAt: h.now() + 30 * MINUTE,
		});

		h.advance(29 * MINUTE);
		await h.idleService.sweep();
		expect(h.idleService.getState().byDevice[UDID_A]?.status).toBe('idle');

		h.advance(1 * MINUTE);
		await h.idleService.sweep();
		expect(h.idleService.getState().byDevice[UDID_A]).toMatchObject({
			status: 'warning',
			shutdownAt: h.now() + IDLE_SHUTDOWN_WARNING_MS,
		});
		expect(h.logs.at(-1)).toEqual({
			level: 'info',
			message: `Slim 1 · iPhone 17 Pro (${UDID_A}) has had no use for 30 min and shuts down in 5 min unless something uses it.`,
		});

		h.advance(IDLE_SHUTDOWN_WARNING_MS - 1_000);
		await h.idleService.sweep();
		expect(h.host.shutdownCalls).toEqual([]);

		h.advance(1_000);
		await h.idleService.sweep();
		await waitForCondition(
			() => h.idleService.getState().recentEvents[0]?.status === 'complete'
		);

		expect(h.host.shutdownCalls).toEqual([UDID_A]);
		const job = h.simulator
			.getState()
			.jobs.find((candidate) =>
				candidate.actionId.startsWith(IDLE_SHUTDOWN_ACTION_PREFIX)
			);
		expect(job).toMatchObject({
			kind: 'device.shutdown',
			deviceUdid: UDID_A,
			status: 'complete',
			message: 'Shut down automatically after 35 min without use.',
		});
		expect(h.idleService.getState().recentEvents[0]).toMatchObject({
			udid: UDID_A,
			deviceName: 'Slim 1 · iPhone 17 Pro',
			status: 'complete',
			timeoutMinutes: 30,
			trigger: 'idle',
		});
		expect(h.idleService.getState().byDevice).toEqual({});
		expect(
			h.logs.some(
				(entry) =>
					entry.level === 'info' &&
					entry.message.includes('Shut down Slim 1 · iPhone 17 Pro')
			)
		).toBe(true);
	});

	it('shuts an unused lane Simulator down with its Metro running and its app connected, and says the lane is kept', async () => {
		const h = await createHarness();
		h.lanes.setState(makeLaneState([makeLane(h.now())]));
		h.setHolds([makeHold('lane')]);
		const session = makeSession(h.now());
		const heartbeat = () =>
			h.broker.setState(makeBrokerState([{ ...session, lastSeenAt: h.now() }]));
		heartbeat();

		h.advance(29 * MINUTE);
		heartbeat();
		await h.idleService.sweep();
		expect(h.idleService.getState().byDevice[UDID_A]).toMatchObject({
			status: 'idle',
			heldVia: 'lane',
		});

		h.advance(1 * MINUTE);
		heartbeat();
		await h.idleService.sweep();
		heartbeat();
		await h.finishIdleShutdown(UDID_A);
		expect(h.idleService.getState().recentEvents[0]).toMatchObject({
			heldVia: 'lane',
			message:
				'Shut down automatically after 35 min without use. Its lane is kept.',
		});
	});

	it('shuts a claimed but unused Simulator down and keeps the claim', async () => {
		const h = await createHarness();
		h.setHolds([makeHold('claim')]);
		h.advance(30 * MINUTE);
		await h.idleService.sweep();
		await h.finishIdleShutdown(UDID_A);
		expect(h.idleService.getState().recentEvents[0]).toMatchObject({
			trigger: 'idle',
			heldVia: 'claim',
			message:
				'Shut down automatically after 35 min without use. Its claim is kept.',
		});
	});

	it('takes the warning back as soon as something uses the Simulator', async () => {
		const h = await createHarness();
		h.advance(30 * MINUTE);
		await h.idleService.sweep();
		expect(h.idleService.getState().byDevice[UDID_A]?.status).toBe('warning');

		const states: (string | undefined)[] = [];
		h.idleService.subscribe((state) =>
			states.push(state.byDevice[UDID_A]?.status)
		);
		h.advance(4 * MINUTE);
		h.idleService.recordActivity(UDID_A);
		expect(states).toEqual(['idle']);
		expect(h.idleService.getState().byDevice[UDID_A]).toMatchObject({
			status: 'idle',
			idleUntilAt: h.now() + 30 * MINUTE,
		});

		h.advance(29 * MINUTE);
		await h.idleService.sweep();
		expect(h.host.shutdownCalls).toEqual([]);
		h.advance(1 * MINUTE);
		await h.idleService.sweep();
		await h.finishIdleShutdown(UDID_A);
	});

	it('still warns first when the timeout passed while the Mac was asleep', async () => {
		const h = await createHarness();
		h.advance(10 * 60 * MINUTE);
		await h.idleService.sweep();
		expect(h.host.shutdownCalls).toEqual([]);
		await h.finishIdleShutdown(UDID_A);
		expect(h.idleService.getState().recentEvents[0]?.message).toContain(
			'after 605 min without use'
		);
	});

	it('warns anew when the Mac slept through the warning', async () => {
		const h = await createHarness();
		h.advance(30 * MINUTE);
		await h.idleService.sweep();
		expect(h.idleService.getState().byDevice[UDID_A]?.status).toBe('warning');

		h.advance(8 * 60 * MINUTE);
		await h.idleService.sweep();
		expect(h.host.shutdownCalls).toEqual([]);
		await h.finishIdleShutdown(UDID_A);
	});

	it.each([
		['the screen it shows', toolsAtRoute('/'), toolsAtRoute('/settings')],
		[
			'a route event',
			createEmptyDeviceTools(),
			{
				...createEmptyDeviceTools(),
				routeEvents: [{ id: 'event-1', at: 1, route: '/settings' }],
			},
		],
	])(
		'counts an app that connects or changes %s as use, but not one that stays connected',
		async (_label, before, after) => {
			const h = await createHarness();
			h.advance(20 * MINUTE);
			const session = makeSession(h.now(), { tools: before });
			h.broker.setState(makeBrokerState([session]));
			expect(h.idleService.getState().byDevice[UDID_A]?.lastActivityAt).toBe(
				h.now()
			);

			h.advance(10 * MINUTE);
			h.broker.setState(makeBrokerState([{ ...session, lastSeenAt: h.now() }]));
			expect(h.idleService.getState().byDevice[UDID_A]?.lastActivityAt).toBe(
				h.now() - 10 * MINUTE
			);

			h.broker.setState(makeBrokerState([{ ...session, tools: after }]));
			expect(h.idleService.getState().byDevice[UDID_A]?.lastActivityAt).toBe(
				h.now()
			);
		}
	);

	it('honors Keep awake at the deadline while the setting is still saving', async () => {
		const h = await createHarness();
		h.advance(30 * MINUTE);
		await h.idleService.sweep();
		h.advance(IDLE_SHUTDOWN_WARNING_MS);
		const save = deferredSave();
		h.saveKeepAwake.mockReturnValueOnce(save.promise);
		const pendingAtBroadcast: boolean[] = [];
		h.idleService.subscribe(() => {
			pendingAtBroadcast.push(h.idleService.isKeepAwakePending(UDID_A));
		});
		const saving = h.idleService.setKeepAwake({
			udid: UDID_A,
			keepAwake: true,
		});
		try {
			expect(pendingAtBroadcast).toEqual([true]);
			expect(h.idleService.isKeepAwakePending(UDID_A)).toBe(true);
			expect(h.idleService.isKeepAwakePending(UDID_B)).toBe(false);
			expect(h.idleService.getState().keepAwake).toEqual([]);
			await vi.waitFor(() => expect(h.saveKeepAwake).toHaveBeenCalled());
			await h.idleService.sweep();
			expect(h.idleService.getState().recentEvents).toEqual([]);
			expect(h.idleService.getState().byDevice[UDID_A]?.status).toBe('idle');
			h.setHolds([makeHold('lane')]);
			h.setHolds([]);
			h.advance(RELEASED_SIMULATOR_SHUTDOWN_DELAY_MS);
			await h.idleService.sweep();
			expect(h.idleService.getState().recentEvents).toEqual([]);
		} finally {
			save.resolve();
			await saving;
		}
		expect(h.host.shutdownCalls).toEqual([]);
		expect(h.idleService.isKeepAwakePending(UDID_A)).toBe(false);
		expect(h.idleService.getState().keepAwake).toEqual([UDID_A]);
	});

	it('protects overlapping requests through a failed save and clears the guard on the last failure', async () => {
		const udid = 'AAAAAAAA-BBBB-CCCC-DDDD-EEEEEEEEEEEE';
		const h = await createHarness({ devices: [makeDevice(udid, 'Phone')] });
		const first = deferredSave();
		const second = deferredSave();
		for (const save of [first, second]) {
			h.saveKeepAwake.mockImplementationOnce(async () => {
				await save.promise;
				throw new Error('Disk full');
			});
		}
		const attempt = (target: string) =>
			expect(
				h.idleService.setKeepAwake({ udid: target, keepAwake: true })
			).rejects.toThrow('Disk full');
		const initial = attempt(udid);
		const retry = attempt(udid.toLowerCase());
		try {
			expect(h.idleService.isKeepAwakePending(udid.toLowerCase())).toBe(true);
			first.resolve();
			await initial;
			expect(h.idleService.isKeepAwakePending(udid)).toBe(true);
			expect(h.idleService.getState().keepAwake).toEqual([]);
		} finally {
			first.resolve();
			second.resolve();
			await retry;
		}
		expect(h.idleService.isKeepAwakePending(udid)).toBe(false);
		expect(h.idleService.getState().keepAwake).toEqual([]);
	});

	it('snoozes once for an hour, ignores releases and gives a fresh warning before shutdown', async () => {
		const h = await createHarness({
			settings: { enabled: true, timeoutMinutes: 120 },
		});
		const lastActivityAt = h.now();
		h.advance(120 * MINUTE);
		await h.idleService.sweep();
		expect(h.idleService.getState().byDevice[UDID_A]?.status).toBe('warning');
		const snoozedUntil = h.now() + 60 * MINUTE;
		const kept = await h.snooze();
		expect(kept.keepAwake).toEqual([]);
		expect(kept.byDevice[UDID_A]).toEqual({
			udid: UDID_A,
			status: 'protected',
			protectionReason: 'kept-awake',
			lastActivityAt,
			snoozedUntil,
		});
		h.setHolds([makeHold('lane')]);
		h.setHolds([]);
		h.advance(59 * MINUTE);
		await h.idleService.sweep();
		expect((await h.snooze()).byDevice[UDID_A]?.snoozedUntil).toBe(
			snoozedUntil
		);
		expect(h.host.shutdownCalls).toEqual([]);
		expect(h.saveKeepAwake).not.toHaveBeenCalled();
		h.advance(MINUTE);
		await h.idleService.sweep();
		expect(
			h.idleService.getState().byDevice[UDID_A]?.snoozedUntil
		).toBeUndefined();
		await h.finishIdleShutdown(UDID_A);
	});

	it('cancels a queued shutdown if the hour is requested while the job waits for the device', async () => {
		const h = await createHarness({
			settings: { enabled: true, timeoutMinutes: 120 },
		});
		h.advance(120 * MINUTE);
		await h.idleService.sweep();
		h.advance(IDLE_SHUTDOWN_WARNING_MS);
		const runAction = h.simulator.runAction.bind(h.simulator);
		vi.spyOn(h.simulator, 'runAction').mockImplementationOnce(
			(action, context) => {
				void h.snooze();
				return runAction(action, context);
			}
		);
		await h.idleService.sweep();
		await waitForCondition(
			() => h.idleService.getState().recentEvents[0]?.status === 'cancelled'
		);
		expect(h.host.shutdownCalls).toEqual([]);
		h.advance(60 * MINUTE);
		await h.idleService.sweep();
		expect(h.idleService.getState().byDevice[UDID_A]).toMatchObject({
			status: 'warning',
			shutdownAt: h.now() + IDLE_SHUTDOWN_WARNING_MS,
		});
	});

	it('keeps a fixed expiry across work, counts real use and lets the operator stop early without a save', async () => {
		const h = await createHarness();
		const snoozedUntil = h.now() + 60 * MINUTE;
		await h.snooze();
		h.advance(55 * MINUTE);
		const receipt = h.simulator.runAction({
			actionId: 'ui-action-snoozed',
			kind: 'statusBar.clear',
			udid: UDID_A,
		});
		expect(h.idleService.getState().byDevice[UDID_A]).toMatchObject({
			status: 'protected',
			protectionReason: 'active-job',
			snoozedUntil,
		});
		await waitForCondition(
			() =>
				h.simulator.getState().jobs.find((job) => job.id === receipt.jobId)
					?.status === 'complete'
		);
		h.advance(5 * MINUTE);
		await h.idleService.sweep();
		expect(h.idleService.getState().byDevice[UDID_A]).toMatchObject({
			status: 'idle',
			idleUntilAt: h.now() + 25 * MINUTE,
		});
		await h.snooze();
		h.advance(MINUTE);
		const cancelled = await h.idleService.setKeepAwake({
			udid: UDID_A,
			keepAwake: false,
		});
		expect(cancelled.byDevice[UDID_A]?.snoozedUntil).toBeUndefined();
		expect(cancelled.byDevice[UDID_A]?.idleUntilAt).toBe(h.now() + 30 * MINUTE);
		expect(h.saveKeepAwake).not.toHaveBeenCalled();
	});

	it('warns at the end of an hour without waiting for the next regular sweep', async () => {
		vi.useFakeTimers();
		const h = await createHarness({ sweepIntervalMs: 120 * MINUTE });
		h.advance(30 * MINUTE);
		await h.idleService.sweep();
		await h.snooze();
		h.advance(60 * MINUTE + 1_050);
		await vi.advanceTimersByTimeAsync(60 * MINUTE + 1_050);
		expect(h.idleService.getState().byDevice[UDID_A]).toMatchObject({
			status: 'warning',
			shutdownAt: h.now() + IDLE_SHUTDOWN_WARNING_MS,
		});
		expect(h.host.shutdownCalls).toEqual([]);
	});

	it('keeps a snooze visible while auto-shutdown is disabled and broadcasts its expiry', async () => {
		vi.useFakeTimers();
		const h = await createHarness();
		const snoozedUntil = h.now() + 60 * MINUTE;
		await h.snooze();
		const off = await h.idleService.setSettings({
			enabled: false,
			timeoutMinutes: 30,
		});
		expect(off.byDevice[UDID_A]?.snoozedUntil).toBe(snoozedUntil);
		const listener = vi.fn();
		h.idleService.subscribe(listener);
		h.advance(60 * MINUTE + 1_050);
		await vi.advanceTimersByTimeAsync(60 * MINUTE + 1_050);
		expect(listener).toHaveBeenCalledWith(
			expect.objectContaining({
				byDevice: { [UDID_A]: expect.objectContaining({ status: 'idle' }) },
			})
		);
		expect(
			h.idleService.getState().byDevice[UDID_A]?.snoozedUntil
		).toBeUndefined();
		expect(h.host.shutdownCalls).toEqual([]);
	});

	it('does not carry an hour across a Simulator reboot or service stop', async () => {
		const h = await createHarness();
		await h.snooze();
		h.host.setDevices([makeDevice(UDID_A, 'Phone', 'shutdown')]);
		await h.simulator.refresh();
		await h.snooze();
		h.host.setDevices([makeDevice(UDID_A, 'Phone')]);
		await h.simulator.refresh();
		expect(
			h.idleService.getState().byDevice[UDID_A]?.snoozedUntil
		).toBeUndefined();
		await h.snooze();
		await h.idleService.stop();
		expect(
			h.idleService.getState().byDevice[UDID_A]?.snoozedUntil
		).toBeUndefined();
		expect(h.saveKeepAwake).not.toHaveBeenCalled();
	});

	it('only replaces an hour with permanent Keep awake after saving, and never downgrades a permanent exception', async () => {
		const h = await createHarness();
		await h.snooze();
		h.saveKeepAwake.mockRejectedValueOnce(new Error('Disk full'));
		const keep = () =>
			h.idleService.setKeepAwake({ udid: UDID_A, keepAwake: true });
		await expect(keep()).rejects.toThrow('Disk full');
		expect(h.idleService.getState().byDevice[UDID_A]?.snoozedUntil).toBe(
			h.now() + 60 * MINUTE
		);
		expect((await keep()).byDevice[UDID_A]?.snoozedUntil).toBeUndefined();
		expect((await h.snooze()).byDevice[UDID_A]?.snoozedUntil).toBeUndefined();
		expect(h.idleService.getState().keepAwake).toEqual([UDID_A]);
		expect(h.saveKeepAwake).toHaveBeenCalledTimes(2);
	});

	it('never shuts down a Simulator that is kept awake, and starts a whole idle window once it no longer is', async () => {
		const h = await createHarness();
		h.advance(30 * MINUTE);
		await h.idleService.sweep();
		expect(h.idleService.getState().byDevice[UDID_A]?.status).toBe('warning');

		const kept = await h.idleService.setKeepAwake({
			udid: UDID_A.toLowerCase(),
			keepAwake: true,
		});
		expect(h.saveKeepAwake).toHaveBeenLastCalledWith([UDID_A]);
		expect(kept.keepAwake).toEqual([UDID_A]);
		expect(kept.byDevice[UDID_A]).toMatchObject({
			status: 'protected',
			protectionReason: 'kept-awake',
		});

		// Neither the timeout nor a released lane shuts it down.
		h.setHolds([makeHold('lane')]);
		h.setHolds([]);
		h.advance(5 * 60 * MINUTE);
		await h.idleService.sweep();
		expect(h.host.shutdownCalls).toEqual([]);

		await h.idleService.setKeepAwake({ udid: UDID_A, keepAwake: false });
		expect(h.saveKeepAwake).toHaveBeenLastCalledWith([]);
		h.advance(29 * MINUTE);
		await h.idleService.sweep();
		expect(h.idleService.getState().byDevice[UDID_A]?.status).toBe('idle');
		h.advance(1 * MINUTE);
		await h.idleService.sweep();
		await h.finishIdleShutdown(UDID_A);
	});

	it('keeps the stored Simulators awake, and forgets deleted ones with the next change', async () => {
		const deleted = '99999999-3333-4444-5555-666666666666';
		const h = await createHarness({
			devices: [
				makeDevice(UDID_A, 'Kept Device'),
				makeDevice(UDID_B, 'Other Device'),
			],
			keepAwake: [UDID_A.toLowerCase(), deleted],
		});
		expect(h.idleService.getState().byDevice[UDID_A]).toMatchObject({
			protectionReason: 'kept-awake',
		});
		// Two changes at once both last.
		await Promise.all([
			h.idleService.setKeepAwake({ udid: UDID_B, keepAwake: true }),
			h.idleService.setKeepAwake({ udid: UDID_A, keepAwake: false }),
		]);
		expect(h.saveKeepAwake).toHaveBeenLastCalledWith([UDID_B]);
		expect(h.idleService.getState().keepAwake).toEqual([UDID_B]);
	});

	it('keeps nothing awake that could not be saved', async () => {
		const h = await createHarness();
		h.saveKeepAwake.mockRejectedValueOnce(new Error('Disk full'));
		await expect(
			h.idleService.setKeepAwake({ udid: UDID_A, keepAwake: true })
		).rejects.toThrow('Disk full');
		expect(h.idleService.getState().keepAwake).toEqual([]);
		await h.idleService.setKeepAwake({ udid: UDID_A, keepAwake: true });
		expect(h.idleService.getState().keepAwake).toEqual([UDID_A]);
	});

	it('shuts a Simulator down shortly after its last lane or claim is released, not 30 minutes later', async () => {
		const h = await createHarness({
			devices: [
				makeDevice(UDID_A, 'Released Device'),
				makeDevice(UDID_B, 'Still Held Device'),
			],
		});
		h.setHolds([makeHold('lane', UDID_A), makeHold('lane', UDID_B)]);

		h.advance(10 * MINUTE);
		h.setHolds([makeHold('lane', UDID_B)]);

		h.advance(RELEASED_SIMULATOR_SHUTDOWN_DELAY_MS - 1_000);
		await h.idleService.sweep();
		expect(h.host.shutdownCalls).toEqual([]);
		expect(h.idleService.getState().byDevice[UDID_A]).toMatchObject({
			status: 'idle',
			shutdownAt: h.now() + 1_000,
		});

		h.advance(1_000);
		await h.idleService.sweep();
		await waitForCondition(
			() => h.idleService.getState().recentEvents[0]?.status === 'complete'
		);
		expect(h.host.shutdownCalls).toEqual([UDID_A]);
		expect(h.idleService.getState().recentEvents[0]).toMatchObject({
			udid: UDID_A,
			status: 'complete',
			trigger: 'released',
			message: 'Shut down automatically after its lane or claim was released.',
		});
		expect(h.idleService.getState().byDevice[UDID_B]).toMatchObject({
			status: 'idle',
			heldVia: 'lane',
		});
	});

	it('shuts a stopped lane Simulator down even while the app the lane left running stays connected', async () => {
		const h = await createHarness();
		const session = makeSession(h.now());
		h.lanes.setState(makeLaneState([makeLane(h.now())]));
		h.setHolds([makeHold('lane')]);
		h.broker.setState(makeBrokerState([session]));

		h.advance(10 * MINUTE);
		await h.idleService.sweep();
		expect(h.host.shutdownCalls).toEqual([]);

		// The lane stops; its app keeps running and stays connected.
		h.lanes.setState(makeLaneState([]));
		h.setHolds([]);
		const heartbeat = () =>
			h.broker.setState(
				makeBrokerState([{ ...session, lastSeenAt: h.now(), sequence: 2 }])
			);
		h.advance(RELEASED_SIMULATOR_SHUTDOWN_DELAY_MS - 1_000);
		heartbeat();
		await h.idleService.sweep();
		expect(h.host.shutdownCalls).toEqual([]);

		h.advance(1_000);
		heartbeat();
		await h.idleService.sweep();
		await waitForCondition(
			() => h.idleService.getState().recentEvents[0]?.status === 'complete'
		);
		expect(h.host.shutdownCalls).toEqual([UDID_A]);
		expect(h.idleService.getState().recentEvents[0]).toMatchObject({
			trigger: 'released',
		});
	});

	it('keeps a released Simulator booted when an app connects to it after the release', async () => {
		const h = await createHarness();
		h.setHolds([makeHold('claim')]);
		h.advance(5 * MINUTE);
		h.setHolds([]);
		h.advance(5_000);
		const connectedAt = h.now();
		h.broker.setState(makeBrokerState([makeSession(connectedAt)]));
		h.advance(RELEASED_SIMULATOR_SHUTDOWN_DELAY_MS);
		await h.idleService.sweep();
		expect(h.host.shutdownCalls).toEqual([]);
		expect(h.idleService.getState().byDevice[UDID_A]).toMatchObject({
			status: 'idle',
			idleUntilAt: connectedAt + 30 * MINUTE,
		});
	});

	it('gives a Simulator whose claim ended the whole idle timeout while an app is connected to it', async () => {
		const h = await createHarness();
		h.broker.setState(makeBrokerState([makeSession(h.now())]));
		h.setHolds([makeHold('claim')]);
		h.advance(5 * MINUTE);
		const releasedAt = h.now();
		h.setHolds([]);
		h.advance(RELEASED_SIMULATOR_SHUTDOWN_DELAY_MS + 1_000);
		await h.idleService.sweep();
		expect(h.host.shutdownCalls).toEqual([]);
		expect(h.idleService.getState().byDevice[UDID_A]).toMatchObject({
			status: 'idle',
			idleUntilAt: releasedAt + 30 * MINUTE,
		});
	});

	it('keeps a released Simulator booted when it is used or held again before the delay ends', async () => {
		const h = await createHarness({
			devices: [
				makeDevice(UDID_A, 'Used Again Device'),
				makeDevice(UDID_B, 'Held Again Device'),
			],
		});
		h.setHolds([
			makeHold('claim', UDID_A, 'first'),
			makeHold('claim', UDID_B, 'first'),
		]);
		h.advance(5 * MINUTE);
		h.setHolds([]);

		h.advance(10_000);
		h.idleService.recordActivity(UDID_A);
		h.setHolds([makeHold('claim', UDID_B, 'second')]);
		h.setHolds([]);
		// B's second release restarts its delay.
		h.advance(RELEASED_SIMULATOR_SHUTDOWN_DELAY_MS - 1_000);
		await h.idleService.sweep();
		expect(h.host.shutdownCalls).toEqual([]);

		h.advance(1_000);
		await h.idleService.sweep();
		await waitForCondition(() => h.host.shutdownCalls.length === 1);
		expect(h.host.shutdownCalls).toEqual([UDID_B]);

		// A, used after its release, waits out the ordinary idle timeout.
		h.advance(29 * MINUTE);
		await h.idleService.sweep();
		expect(h.idleService.getState().byDevice[UDID_A]?.status).toBe('idle');
		h.advance(1 * MINUTE);
		await h.idleService.sweep();
		await h.finishIdleShutdown(UDID_A);
		expect(h.host.shutdownCalls).toEqual([UDID_B, UDID_A]);
		expect(h.idleService.getState().recentEvents[0]).toMatchObject({
			udid: UDID_A,
			trigger: 'idle',
		});
	});

	it('does not count a Simulator held when the desktop started as released', async () => {
		const h = await createHarness();
		h.setHolds([]);
		h.advance(RELEASED_SIMULATOR_SHUTDOWN_DELAY_MS + 1_000);
		await h.idleService.sweep();
		expect(h.host.shutdownCalls).toEqual([]);
	});

	it.each([
		['released while auto-shutdown is off', false],
		['released just before auto-shutdown is turned off', true],
	])(
		'gives a Simulator %s the whole idle timeout once it is on again',
		async (_label, enabledAtRelease) => {
			const h = await createHarness({
				settings: { enabled: enabledAtRelease, timeoutMinutes: 30 },
			});
			h.setHolds([makeHold('lane')]);
			h.advance(5 * MINUTE);
			h.idleService.recordActivity(UDID_A);
			const lastUsedAt = h.now();
			h.advance(5 * MINUTE);
			h.setHolds([]);
			await h.idleService.setSettings({ enabled: false, timeoutMinutes: 30 });
			expect(h.idleService.getState().byDevice[UDID_A]).not.toHaveProperty(
				'shutdownAt'
			);

			h.advance(5 * MINUTE);
			await h.idleService.setSettings({ enabled: true, timeoutMinutes: 30 });
			await h.idleService.sweep();
			expect(h.host.shutdownCalls).toEqual([]);
			expect(h.idleService.getState().byDevice[UDID_A]).toMatchObject({
				status: 'idle',
				idleUntilAt: lastUsedAt + 30 * MINUTE,
			});
		}
	);

	it('keeps the original warning deadline while a client polls the screen resource', async () => {
		const h = await createHarness();
		const deadline = h.now() + 30 * MINUTE;
		const state = h.simulator.getState();
		const getState = vi.spyOn(h.simulator, 'getState');
		for (const status of ['running', 'complete'] as const) {
			h.advance(15 * MINUTE);
			getState.mockReturnValue({
				...state,
				updatedAt: h.now(),
				jobs: [
					{
						id: 'simulator-job-preview',
						actionId: `${PASSIVE_CAPTURE_ACTION_PREFIX}preview`,
						deviceUdid: UDID_A,
						kind: 'capture.screenshot',
						status,
						phase: status,
						message: 'Preview',
						progressSequence: 1,
						createdAt: h.now(),
					},
				],
			});
			await h.idleService.sweep();
		}
		expect(h.idleService.getState().byDevice[UDID_A]).toMatchObject({
			status: 'warning',
			shutdownAt: deadline + IDLE_SHUTDOWN_WARNING_MS,
		});
		getState.mockRestore();
		await h.finishIdleShutdown(UDID_A);
	});

	it('resets the inactivity timer on explicit activity (HID/CLI/UI) and simulator actions', async () => {
		const h = await createHarness();

		h.advance(25 * MINUTE);
		h.idleService.recordActivity(UDID_A);
		expect(h.idleService.getState().byDevice[UDID_A]?.idleUntilAt).toBe(
			h.now() + 30 * MINUTE
		);

		h.advance(20 * MINUTE);
		// Run a normal Simulator action (e.g. screenshot/url/ui) to prove job observation resets activity too.
		const receipt = h.simulator.runAction({
			actionId: 'ui-action-1',
			kind: 'statusBar.clear',
			udid: UDID_A,
		});
		expect(receipt.accepted).toBe(true);
		await waitForCondition(
			() =>
				h.simulator.getState().jobs.find((j) => j.id === receipt.jobId)
					?.status === 'complete'
		);
		expect(h.idleService.getState().byDevice[UDID_A]?.idleUntilAt).toBe(
			h.now() + 30 * MINUTE
		);
	});

	it('counts a lane start, a launch, an agent on it and a claim as use', async () => {
		const h = await createHarness();
		const lastUse = () =>
			h.idleService.getState().byDevice[UDID_A]?.lastActivityAt;
		h.advance(MINUTE);
		const lane = makeLane(h.now());
		h.lanes.setState(makeLaneState([lane]));
		expect(lastUse()).toBe(h.now());

		h.advance(MINUTE);
		h.lanes.setState(makeLaneState([{ ...lane, lastLaunchedAt: h.now() }]));
		expect(lastUse()).toBe(h.now());

		h.advance(MINUTE);
		h.agents.setState(
			makeAgentState(h.now(), {
				byDevice: {
					[UDID_A]: [
						{
							kind: 'claude',
							sessionId: 'sess-1',
							title: 'Session',
							live: true,
							via: 'touch',
							lastSeenAt: h.now(),
						},
					],
				},
			})
		);
		expect(lastUse()).toBe(h.now());

		h.advance(MINUTE);
		h.agents.setState(
			makeAgentState(h.now(), {
				claims: [
					{
						simulatorUdid: UDID_A,
						kind: 'claude',
						sessionId: 'sess-1',
						claimedAt: h.now(),
					},
				],
			})
		);
		expect(lastUse()).toBe(h.now());
	});

	it('protects devices with active slimming jobs, active recipe runs, or starting lanes', async () => {
		const h = await createHarness();
		h.slimming.setState(
			makeSlimmingState([
				{
					id: 'slim-job-1',
					actionId: 'slim-action-1',
					kind: 'profile.apply',
					status: 'running',
					progressSequence: 1,
					phase: 'running',
					message: 'Applying',
					createdAt: h.now(),
					currentIndex: 0,
					total: 1,
					targets: [
						{
							simulatorUdid: UDID_A,
							status: 'running',
							message: 'Applying',
						},
					],
				},
			])
		);
		h.advance(40 * MINUTE);
		await h.idleService.sweep();
		expect(h.host.shutdownCalls).toEqual([]);
		expect(h.idleService.getState().byDevice[UDID_A]?.protectionReason).toBe(
			'active-slimming'
		);

		h.slimming.setState(makeSlimmingState([]));
		h.recipes.setState(
			makeRecipeState([
				{
					id: 'run-11111111-2222-4333-8444-555555555555',
					actionId: 'recipe-action-1',
					recipeId: 'recipe-11111111-2222-4333-8444-555555555555',
					recipeRevision: 1,
					evidenceId: 'evidence-11111111-2222-4333-8444-555555555555',
					status: 'running',
					createdAt: h.now(),
					progressSequence: 1,
					message: 'Running',
					concurrency: 1,
					targetUdids: [UDID_A],
					targets: [
						{
							udid: UDID_A,
							status: 'running',
							completedSteps: 0,
							totalSteps: 1,
							message: 'Running',
							cleanup: {
								status: 'not-started',
								completedSteps: 0,
								totalSteps: 0,
								failures: [],
							},
						},
					],
				},
			])
		);
		h.advance(40 * MINUTE);
		await h.idleService.sweep();
		expect(h.host.shutdownCalls).toEqual([]);
		expect(h.idleService.getState().byDevice[UDID_A]?.protectionReason).toBe(
			'active-recipe'
		);

		h.recipes.setState(makeRecipeState([]));
		h.setHoldingLanes([{ simulatorUdid: UDID_A, starting: true }]);
		h.advance(40 * MINUTE);
		await h.idleService.sweep();
		expect(h.host.shutdownCalls).toEqual([]);
		expect(h.idleService.getState().byDevice[UDID_A]?.protectionReason).toBe(
			'lane-starting'
		);

		// Once the work is over, the whole idle timeout is still ahead.
		h.setHoldingLanes(undefined);
		h.advance(29 * MINUTE);
		await h.idleService.sweep();
		expect(h.idleService.getState().byDevice[UDID_A]?.status).toBe('idle');
	});

	it('does nothing when disabled, persists settings updates immediately, and warns before the first shutdown', async () => {
		const h = await createHarness({
			settings: { enabled: false, timeoutMinutes: 15 },
		});

		h.advance(60 * MINUTE);
		await h.idleService.sweep();
		expect(h.host.shutdownCalls).toEqual([]);

		const nextState = await h.idleService.setSettings({
			enabled: true,
			timeoutMinutes: 15,
		});
		expect(h.saveSettings).toHaveBeenCalledWith({
			enabled: true,
			timeoutMinutes: 15,
		});
		expect(nextState.settings).toEqual({ enabled: true, timeoutMinutes: 15 });

		await h.idleService.sweep();
		expect(h.host.shutdownCalls).toEqual([]);

		// Turned off and on again during the warning, it warns anew.
		h.advance(4 * MINUTE);
		await h.idleService.setSettings({ enabled: false, timeoutMinutes: 15 });
		expect(h.idleService.getState().byDevice[UDID_A]?.status).toBe('idle');
		await h.idleService.setSettings({ enabled: true, timeoutMinutes: 15 });
		h.advance(1 * MINUTE);
		await h.idleService.sweep();
		await h.finishIdleShutdown(UDID_A);
	});

	it('warns anew when the timeout changes back and forth during the warning', async () => {
		const h = await createHarness();
		h.advance(30 * MINUTE);
		await h.idleService.sweep();
		expect(h.idleService.getState().byDevice[UDID_A]?.status).toBe('warning');

		await h.idleService.setSettings({ enabled: true, timeoutMinutes: 60 });
		expect(h.idleService.getState().byDevice[UDID_A]?.status).toBe('idle');
		h.advance(IDLE_SHUTDOWN_WARNING_MS);
		await h.idleService.setSettings({ enabled: true, timeoutMinutes: 30 });
		await h.idleService.sweep();
		expect(h.host.shutdownCalls).toEqual([]);
		await h.finishIdleShutdown(UDID_A);
	});

	it('backs off after a failed shutdown, then warns anew before it tries again', async () => {
		const h = await createHarness({ failureCooldownMs: 5 * MINUTE });
		h.host.setFailShutdown(true);

		h.advance(30 * MINUTE);
		await h.idleService.sweep();
		h.advance(IDLE_SHUTDOWN_WARNING_MS);
		await h.idleService.sweep();
		await waitForCondition(
			() => h.idleService.getState().recentEvents[0]?.status === 'failed'
		);
		expect(h.idleService.getState().byDevice[UDID_A]?.status).toBe('idle');
		const failedCount = h.simulator.getState().jobs.length;

		// Within the cooldown, a sweep neither announces nor queues another one.
		h.host.setFailShutdown(false);
		h.advance(4 * MINUTE);
		await h.idleService.sweep();
		expect(h.idleService.getState().byDevice[UDID_A]?.status).toBe('idle');
		expect(h.simulator.getState().jobs.length).toBe(failedCount);

		h.advance(1 * MINUTE);
		await h.idleService.sweep();
		expect(h.simulator.getState().jobs.length).toBe(failedCount);
		await h.finishIdleShutdown(UDID_A);
	});

	it('announces nothing for a shutdown it could not queue until the cooldown is over', async () => {
		const h = await createHarness({ failureCooldownMs: 5 * MINUTE });
		h.advance(30 * MINUTE);
		await h.idleService.sweep();
		h.advance(IDLE_SHUTDOWN_WARNING_MS);
		vi.spyOn(h.simulator, 'runAction').mockImplementationOnce((action) => ({
			actionId: action.actionId,
			accepted: false,
			error: 'The queue is full.',
		}));
		await h.idleService.sweep();
		expect(h.idleService.getState().recentEvents[0]).toMatchObject({
			status: 'failed',
			message: 'The queue is full.',
		});
		expect(h.idleService.getState().byDevice[UDID_A]?.status).toBe('idle');

		h.advance(4 * MINUTE);
		await h.idleService.sweep();
		expect(h.idleService.getState().byDevice[UDID_A]?.status).toBe('idle');
		h.advance(1 * MINUTE);
		await h.idleService.sweep();
		await h.finishIdleShutdown(UDID_A);
	});

	it('cancels a shutdown when something uses the Simulator before it runs', async () => {
		const h = await createHarness();
		h.advance(30 * MINUTE);
		await h.idleService.sweep();
		h.advance(IDLE_SHUTDOWN_WARNING_MS);
		const runAction = h.simulator.runAction.bind(h.simulator);
		vi.spyOn(h.simulator, 'runAction').mockImplementationOnce(
			(action, context) => {
				// Use that arrives before the job reaches assertLifecycleOwnership.
				h.idleService.recordActivity(UDID_A, h.now());
				return runAction(action, context);
			}
		);

		await h.idleService.sweep();
		await waitForCondition(
			() => h.idleService.getState().recentEvents[0]?.status === 'cancelled'
		);
		expect(h.host.shutdownCalls).toEqual([]);
	});

	it('waits out another whole idle timeout after someone cancels the shutdown', async () => {
		const h = await createHarness();
		h.advance(30 * MINUTE);
		await h.idleService.sweep();
		h.advance(IDLE_SHUTDOWN_WARNING_MS);
		const runAction = h.simulator.runAction.bind(h.simulator);
		vi.spyOn(h.simulator, 'runAction').mockImplementationOnce(
			(action, context) => {
				const receipt = runAction(action, context);
				expect(h.simulator.cancelJob(receipt.jobId ?? '')).toBe(true);
				return receipt;
			}
		);
		await h.idleService.sweep();
		expect(h.idleService.getState().recentEvents[0]?.status).toBe('cancelled');

		await h.idleService.sweep();
		expect(h.idleService.getState().recentEvents).toHaveLength(1);
		expect(h.idleService.getState().byDevice[UDID_A]).toMatchObject({
			status: 'idle',
			idleUntilAt: h.now() + 30 * MINUTE,
		});
	});

	it('triggers sweeps automatically on the periodic timer even without window polling', async () => {
		vi.useFakeTimers();
		const h = await createHarness({ sweepIntervalMs: 1_000 });

		h.advance(31 * MINUTE);
		await vi.advanceTimersByTimeAsync(1_050);
		expect(h.idleService.getState().byDevice[UDID_A]?.status).toBe('warning');

		h.advance(IDLE_SHUTDOWN_WARNING_MS);
		await vi.advanceTimersByTimeAsync(1_050);
		expect(h.host.shutdownCalls).toEqual([UDID_A]);
	});

	it('shuts down when a warning or a release is over, not at the next periodic sweep', async () => {
		vi.useFakeTimers();
		const h = await createHarness({
			devices: [
				makeDevice(UDID_A, 'Idle Device'),
				makeDevice(UDID_B, 'Released Device'),
			],
			sweepIntervalMs: 60 * MINUTE,
		});
		const passTime = async (ms: number) => {
			h.advance(ms);
			await vi.advanceTimersByTimeAsync(ms);
		};
		h.setHolds([makeHold('lane', UDID_B)]);
		h.advance(30 * MINUTE);
		await h.idleService.sweep();
		h.idleService.recordActivity(UDID_B);
		h.setHolds([]);

		await passTime(RELEASED_SIMULATOR_SHUTDOWN_DELAY_MS + 1_050);
		expect(h.host.shutdownCalls).toEqual([UDID_B]);
		await passTime(IDLE_SHUTDOWN_WARNING_MS);
		expect(h.host.shutdownCalls).toEqual([UDID_B, UDID_A]);
	});
});
