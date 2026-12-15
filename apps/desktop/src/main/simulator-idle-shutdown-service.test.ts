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
	type IdleSimulatorShutdownSettings,
	RELEASED_SIMULATOR_SHUTDOWN_DELAY_MS,
} from '../shared/simulator-idle-shutdown-protocol';
import type {
	SimulatorCapability,
	SimulatorDevice,
} from '../shared/simulator-protocol';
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

async function createHarness({
	devices = [makeDevice(UDID_A, 'Slim 1 · iPhone 17 Pro')],
	settings = DEFAULT_IDLE_SIMULATOR_SHUTDOWN_SETTINGS,
	sweepIntervalMs = 60_000,
	failureCooldownMs = 5 * MINUTE,
}: {
	devices?: SimulatorDevice[];
	settings?: IdleSimulatorShutdownSettings;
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
		| Array<{
				id: string;
				simulatorUdid: string;
				worktreePath: string;
				agent?: { kind: 'claude' | 'codex' | 'other'; sessionId: string };
				metro: 'starting' | 'ready' | 'stopped';
				startedAt: number;
				starting?: boolean;
		  }>
		| undefined;

	const agentsPort = createObservablePort(makeAgentState(clock));
	let holdsMap = new Map<string, DeviceHold>();
	const agentsRefresh = vi.fn(async () => {
		agentsPort.setState({ ...agentsPort.getState(), updatedAt: now() });
		return agentsPort.getState();
	});

	const slimming = createObservablePort(makeSlimmingState());
	const recipes = createObservablePort(makeRecipeState());

	let persistedSettings: IdleSimulatorShutdownSettings = { ...settings };
	const saveSettings = vi.fn(async (next: IdleSimulatorShutdownSettings) => {
		persistedSettings = { ...next };
	});
	const logs: Array<{ level: 'info' | 'warn'; message: string }> = [];

	const idleService = new SimulatorIdleShutdownService({
		simulator,
		broker,
		lanes: {
			...lanesPort,
			holdingLanes: () =>
				holdingLanesOverride ??
				lanesPort.getState().lanes.map((lane) => ({
					id: lane.id,
					simulatorUdid: lane.simulatorUdid,
					worktreePath: lane.worktreePath,
					...(lane.agent
						? {
								agent: {
									kind: lane.agent.kind,
									sessionId: lane.agent.sessionId,
								},
							}
						: {}),
					metro: lane.metro,
					startedAt: lane.startedAt,
				})),
		},
		agents: {
			...agentsPort,
			holds: () => holdsMap,
			refresh: agentsRefresh,
		},
		slimming,
		recipes,
		readSettings: () => persistedSettings,
		saveSettings,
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
		agentsRefresh,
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
		logs,
		idleService,
	};
}

describe('SimulatorIdleShutdownService', () => {
	it('queues a normal device.shutdown job after 30 minutes of inactivity and preserves simulator data', async () => {
		const h = await createHarness();
		expect(h.idleService.getState().settings).toEqual({
			enabled: true,
			timeoutMinutes: 30,
		});
		expect(h.idleService.getState().byDevice[UDID_A]?.status).toBe('idle');

		h.advance(29 * MINUTE);
		await h.idleService.sweep();
		expect(h.host.shutdownCalls).toEqual([]);

		h.advance(1 * MINUTE);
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
		});
		expect(job?.message).toContain('30 min of inactivity');

		const event = h.idleService.getState().recentEvents[0];
		expect(event).toMatchObject({
			udid: UDID_A,
			deviceName: 'Slim 1 · iPhone 17 Pro',
			status: 'complete',
			timeoutMinutes: 30,
		});
		expect(
			h.logs.some(
				(entry) =>
					entry.level === 'info' &&
					entry.message.includes('Shut down Slim 1 · iPhone 17 Pro')
			)
		).toBe(true);
	});

	it('shuts a Simulator down shortly after its last lane or claim is released, not 30 minutes later', async () => {
		const h = await createHarness({
			devices: [
				makeDevice(UDID_A, 'Released Device'),
				makeDevice(UDID_B, 'Still Held Device'),
			],
		});
		const laneHold = (udid: string): DeviceHold => ({
			simulatorUdid: udid,
			via: 'lane',
			holder: { kind: 'claude', sessionId: `sess-${udid}` },
			holderLive: true,
		});
		h.setHolds([laneHold(UDID_A), laneHold(UDID_B)]);

		h.advance(10 * MINUTE);
		h.setHolds([laneHold(UDID_B)]);

		h.advance(RELEASED_SIMULATOR_SHUTDOWN_DELAY_MS - 1_000);
		await h.idleService.sweep();
		expect(h.host.shutdownCalls).toEqual([]);
		expect(h.idleService.getState().byDevice[UDID_A]).toMatchObject({
			status: 'idle',
			idleUntilAt: h.now() + 1_000,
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
		});
		const job = h.simulator
			.getState()
			.jobs.find((candidate) =>
				candidate.actionId.startsWith(IDLE_SHUTDOWN_ACTION_PREFIX)
			);
		expect(job?.message).toContain('its lane or claim was released');
		expect(h.idleService.getState().byDevice[UDID_B]).toMatchObject({
			status: 'protected',
			protectionReason: 'live-hold',
		});
	});

	it('shuts a stopped lane Simulator down even while the app the lane left running stays connected', async () => {
		const h = await createHarness();
		const lane: LaneView = {
			id: 'lane-11111111-2222-3333-4444-555555555555',
			worktreePath: '/Users/dev/code/example',
			branch: 'feat/test',
			simulatorUdid: UDID_A,
			environment: 'development',
			port: 8100,
			metro: 'ready',
			logPath: '/Users/dev/lane.log',
			startedAt: h.now(),
		};
		const session: DeviceSession = {
			info: {
				id: 'device-1',
				name: 'ExampleApp',
				platform: 'ios',
				simulatorUdid: UDID_A,
				capabilities: [],
			},
			status: 'online',
			connectedAt: h.now(),
			lastSeenAt: h.now(),
			sequence: 1,
			latencyMs: 5,
			tools: createEmptyDeviceTools(),
		};
		h.lanes.setState(makeLaneState([lane]));
		h.setHolds([
			{
				simulatorUdid: UDID_A,
				via: 'lane',
				laneId: lane.id,
				holder: { kind: 'claude', sessionId: 'sess-lane' },
				holderLive: true,
			},
		]);
		h.broker.setState(makeBrokerState([session]));

		h.advance(45 * MINUTE);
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
		h.setHolds([
			{
				simulatorUdid: UDID_A,
				via: 'claim',
				holder: { kind: 'claude', sessionId: 'first' },
				holderLive: true,
			},
		]);
		h.advance(5 * MINUTE);
		h.setHolds([]);
		h.advance(5_000);
		h.broker.setState(
			makeBrokerState([
				{
					info: {
						id: 'device-2',
						name: 'ExampleApp',
						platform: 'ios',
						simulatorUdid: UDID_A,
						capabilities: [],
					},
					status: 'online',
					connectedAt: h.now(),
					lastSeenAt: h.now(),
					sequence: 1,
					latencyMs: 5,
					tools: createEmptyDeviceTools(),
				},
			])
		);
		h.advance(RELEASED_SIMULATOR_SHUTDOWN_DELAY_MS);
		await h.idleService.sweep();
		expect(h.host.shutdownCalls).toEqual([]);
		expect(h.idleService.getState().byDevice[UDID_A]).toMatchObject({
			status: 'protected',
			protectionReason: 'connected-session',
		});
	});

	it('keeps a Simulator whose claim ended booted while an app is connected to it', async () => {
		const h = await createHarness();
		h.broker.setState(
			makeBrokerState([
				{
					info: {
						id: 'device-3',
						name: 'ExampleApp',
						platform: 'ios',
						simulatorUdid: UDID_A,
						capabilities: [],
					},
					status: 'online',
					connectedAt: h.now(),
					lastSeenAt: h.now(),
					sequence: 1,
					latencyMs: 5,
					tools: createEmptyDeviceTools(),
				},
			])
		);
		h.setHolds([
			{
				simulatorUdid: UDID_A,
				via: 'claim',
				holder: { kind: 'claude', sessionId: 'claimer' },
				holderLive: true,
			},
		]);
		h.advance(5 * MINUTE);
		h.setHolds([]);
		h.advance(RELEASED_SIMULATOR_SHUTDOWN_DELAY_MS + 1_000);
		await h.idleService.sweep();
		expect(h.host.shutdownCalls).toEqual([]);
		expect(h.idleService.getState().byDevice[UDID_A]).toMatchObject({
			status: 'protected',
			protectionReason: 'connected-session',
		});
	});

	it('keeps a released Simulator booted when it is used or held again before the delay ends', async () => {
		const h = await createHarness({
			devices: [
				makeDevice(UDID_A, 'Used Again Device'),
				makeDevice(UDID_B, 'Held Again Device'),
			],
		});
		const claim = (udid: string, sessionId: string): DeviceHold => ({
			simulatorUdid: udid,
			via: 'claim',
			holder: { kind: 'claude', sessionId },
			holderLive: true,
		});
		h.setHolds([claim(UDID_A, 'first'), claim(UDID_B, 'first')]);
		h.advance(5 * MINUTE);
		h.setHolds([]);

		h.advance(10_000);
		h.idleService.recordActivity(UDID_A);
		h.setHolds([claim(UDID_B, 'second')]);
		h.setHolds([]);
		// B's second release restarts its delay.
		h.advance(RELEASED_SIMULATOR_SHUTDOWN_DELAY_MS - 1_000);
		await h.idleService.sweep();
		expect(h.host.shutdownCalls).toEqual([]);

		h.advance(1_000);
		await h.idleService.sweep();
		await waitForCondition(() => h.host.shutdownCalls.length === 1);
		expect(h.host.shutdownCalls).toEqual([UDID_B]);
		expect(h.idleService.getState().byDevice[UDID_A]).toMatchObject({
			status: 'idle',
		});

		// A, used after its release, waits out the ordinary idle timeout.
		h.advance(29 * MINUTE);
		await h.idleService.sweep();
		expect(h.host.shutdownCalls).toEqual([UDID_B]);
		h.advance(1 * MINUTE);
		await h.idleService.sweep();
		await waitForCondition(() => h.host.shutdownCalls.length === 2);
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

	it('resets the inactivity timer on explicit activity (HID/CLI/UI) and simulator actions', async () => {
		const h = await createHarness();

		h.advance(25 * MINUTE);
		h.idleService.recordActivity(UDID_A);

		h.advance(20 * MINUTE);
		await h.idleService.sweep();
		expect(h.host.shutdownCalls).toEqual([]);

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

		h.advance(29 * MINUTE);
		await h.idleService.sweep();
		expect(h.host.shutdownCalls).toEqual([]);

		h.advance(2 * MINUTE);
		await h.idleService.sweep();
		await waitForCondition(() => h.host.shutdownCalls.length === 1);
		expect(h.host.shutdownCalls).toEqual([UDID_A]);
	});

	it('protects simulators with active lane Metro, and starts a fresh idle window once Metro stops', async () => {
		const h = await createHarness();
		const lane: LaneView = {
			id: 'lane-11111111-2222-3333-4444-555555555555',
			worktreePath: '/Users/dev/code/example',
			branch: 'feat/test',
			simulatorUdid: UDID_A,
			environment: 'development',
			port: 8100,
			metro: 'ready',
			logPath: '/Users/dev/lane.log',
			startedAt: h.now(),
		};
		h.lanes.setState(makeLaneState([lane]));

		h.advance(45 * MINUTE);
		await h.idleService.sweep();
		expect(h.host.shutdownCalls).toEqual([]);
		expect(h.idleService.getState().byDevice[UDID_A]).toMatchObject({
			status: 'protected',
			protectionReason: 'lane-metro',
		});

		// Lane stops cleanly; simulator gets a full 30-minute idle window after stop.
		h.lanes.setState(makeLaneState([]));
		h.advance(29 * MINUTE);
		await h.idleService.sweep();
		expect(h.host.shutdownCalls).toEqual([]);

		h.advance(1 * MINUTE);
		await h.idleService.sweep();
		await waitForCondition(() => h.host.shutdownCalls.length === 1);
		expect(h.host.shutdownCalls).toEqual([UDID_A]);
	});

	it('protects simulators with an online connected app session and shuts down 30 minutes after disconnect', async () => {
		const h = await createHarness();
		const session: DeviceSession = {
			info: {
				id: 'device-1',
				name: 'ExampleApp',
				platform: 'ios',
				simulatorUdid: UDID_A,
				capabilities: [],
			},
			status: 'online',
			connectedAt: h.now(),
			lastSeenAt: h.now(),
			sequence: 1,
			latencyMs: 5,
			tools: createEmptyDeviceTools(),
		};
		h.broker.setState(makeBrokerState([session]));

		h.advance(60 * MINUTE);
		await h.idleService.sweep();
		expect(h.host.shutdownCalls).toEqual([]);
		expect(h.idleService.getState().byDevice[UDID_A]).toMatchObject({
			status: 'protected',
			protectionReason: 'connected-session',
		});

		// App disconnects.
		h.broker.setState(
			makeBrokerState([{ ...session, status: 'offline', lastSeenAt: h.now() }])
		);
		h.advance(29 * MINUTE);
		await h.idleService.sweep();
		expect(h.host.shutdownCalls).toEqual([]);

		h.advance(1 * MINUTE);
		await h.idleService.sweep();
		await waitForCondition(() => h.host.shutdownCalls.length === 1);
		expect(h.host.shutdownCalls).toEqual([UDID_A]);
	});

	it('protects live holds and confirmed abandoned-hold grace periods, while shutting down stale unconfirmed Codex/MCP claims', async () => {
		const h = await createHarness({
			devices: [
				makeDevice(UDID_A, 'Live Claude Device'),
				makeDevice(UDID_B, 'Stale Codex Device'),
			],
		});

		h.setHolds([
			{
				simulatorUdid: UDID_A,
				via: 'claim',
				holder: { kind: 'claude', sessionId: 'live-claude' },
				holderLive: true,
			},
			{
				simulatorUdid: UDID_B,
				via: 'claim',
				holder: { kind: 'codex', sessionId: 'mcp-codex' },
				holderLive: false,
			},
		]);

		h.advance(35 * MINUTE);
		await h.idleService.sweep();
		await waitForCondition(
			() => h.idleService.getState().recentEvents[0]?.status === 'complete'
		);

		expect(h.agentsRefresh).toHaveBeenCalled();
		expect(h.host.shutdownCalls).toEqual([UDID_B]);
		expect(h.idleService.getState().byDevice[UDID_A]).toMatchObject({
			status: 'protected',
			protectionReason: 'live-hold',
		});
		expect(h.idleService.getState().recentEvents[0]).toMatchObject({
			udid: UDID_B,
			status: 'complete',
			retainedUnconfirmedHold: true,
		});
		expect(h.idleService.getState().recentEvents[0]?.message).toContain(
			'unconfirmed agent hold retained'
		);

		// Now Claude exits and enters the 10-minute grace period: still protected until releaseAt.
		h.setHolds([
			{
				simulatorUdid: UDID_A,
				via: 'claim',
				holder: { kind: 'claude', sessionId: 'live-claude' },
				holderLive: false,
				abandonedSince: h.now(),
				releaseAt: h.now() + 10 * MINUTE,
			},
		]);
		h.advance(5 * MINUTE);
		await h.idleService.sweep();
		expect(h.host.shutdownCalls).toEqual([UDID_B]);
		expect(h.idleService.getState().byDevice[UDID_A]).toMatchObject({
			status: 'protected',
			protectionReason: 'abandoned-hold-grace',
		});

		// Once releaseAt passes, idle time (already >= 30 min since last actual activity) allows shutdown.
		h.advance(5 * MINUTE);
		await h.idleService.sweep();
		await waitForCondition(() => h.host.shutdownCalls.length === 2);
		expect(h.host.shutdownCalls).toEqual([UDID_B, UDID_A]);
	});

	it('fails closed when agent discovery is unavailable for a held simulator', async () => {
		const h = await createHarness();
		h.agents.setState(
			makeAgentState(h.now(), {
				discovery: { claude: 'ok', codex: 'unavailable' },
			})
		);
		h.setHolds([
			{
				simulatorUdid: UDID_A,
				via: 'claim',
				holder: { kind: 'codex', sessionId: 'mcp-codex' },
				holderLive: false,
			},
		]);

		h.advance(45 * MINUTE);
		await h.idleService.sweep();
		expect(h.host.shutdownCalls).toEqual([]);
		expect(h.idleService.getState().byDevice[UDID_A]).toMatchObject({
			status: 'protected',
			protectionReason: 'discovery-unavailable',
		});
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
		h.setHoldingLanes([
			{
				id: 'lane-starting',
				simulatorUdid: UDID_A,
				worktreePath: '/Users/dev/code/example',
				metro: 'stopped',
				startedAt: h.now(),
				starting: true,
			},
		]);
		h.advance(40 * MINUTE);
		await h.idleService.sweep();
		expect(h.host.shutdownCalls).toEqual([]);
		expect(h.idleService.getState().byDevice[UDID_A]?.protectionReason).toBe(
			'lane-starting'
		);
	});

	it('does nothing when disabled and persists settings updates immediately', async () => {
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
		await waitForCondition(() => h.host.shutdownCalls.length === 1);
		expect(h.host.shutdownCalls).toEqual([UDID_A]);
	});

	it('backs off after a failed shutdown and cancels if activity arrives before execution', async () => {
		const h = await createHarness({ failureCooldownMs: 5 * MINUTE });
		h.host.setFailShutdown(true);

		h.advance(35 * MINUTE);
		await h.idleService.sweep();
		await waitForCondition(
			() => h.idleService.getState().recentEvents[0]?.status === 'failed'
		);
		const failedCount = h.simulator.getState().jobs.length;

		// Within cooldown, sweep does not spam another shutdown job.
		h.advance(2 * MINUTE);
		await h.idleService.sweep();
		expect(h.simulator.getState().jobs.length).toBe(failedCount);

		// After cooldown, simulate activity arriving right before simctl shutdown executes.
		h.host.setFailShutdown(false);
		h.advance(5 * MINUTE);
		const origRunAction = h.simulator.runAction.bind(h.simulator);
		vi.spyOn(h.simulator, 'runAction').mockImplementationOnce(
			(action, context) => {
				// Record fresh activity before the async job reaches assertLifecycleOwnership.
				h.idleService.recordActivity(UDID_A, h.now());
				return origRunAction(action, context);
			}
		);

		await h.idleService.sweep();
		await waitForCondition(
			() => h.idleService.getState().recentEvents[0]?.status === 'cancelled'
		);
		expect(h.host.shutdownCalls).toEqual([]);
	});

	it('triggers sweeps automatically on the periodic timer even without window polling', async () => {
		vi.useFakeTimers();
		const h = await createHarness({ sweepIntervalMs: 1_000 });

		h.advance(31 * MINUTE);
		await vi.advanceTimersByTimeAsync(1_000);
		await vi.advanceTimersByTimeAsync(50);

		expect(h.host.shutdownCalls).toEqual([UDID_A]);
	});
});
