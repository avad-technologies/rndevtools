import { mkdir, mkdtemp, rm, writeFile } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type { AgentSession } from '../shared/agent-protocol';
import {
	DEVICE_HOLD_GRACE_MS,
	type DeviceHolder,
	PARKED_SESSION_GRACE_MS,
	UNCONFIRMED_HOLD_IDLE_MS,
} from '../shared/device-hold';
import type { Lane } from '../shared/lane-protocol';
import { type AgentLaneSource, AgentService } from './agent-service';
import { type CodexDatabase, discoverAgentSessions } from './agent-sessions';
import type { MetroLaunchInput, MetroSupervisorPort } from './lane-metro';
import { LaneService, type LaneSimulatorPort } from './lane-service';
import { LaneStore } from './lane-store';
import type { WorktreeInspectorPort } from './lane-worktree';

const A = 'AAAAAAAA-0000-4000-8000-000000000001';
const B = 'AAAAAAAA-0000-4000-8000-000000000002';
const now = 1_700_000_000_000;

describe('discoverAgentSessions', () => {
	let home: string;
	beforeEach(async () => {
		home = await mkdtemp(path.join(os.tmpdir(), 'rndevtools-agents-'));
		await mkdir(path.join(home, '.claude', 'sessions'), { recursive: true });
		await mkdir(path.join(home, '.codex'), { recursive: true });
	});
	afterEach(() => rm(home, { recursive: true, force: true }));

	async function writeClaude(
		name: string,
		entry: Record<string, unknown> | string
	) {
		await writeFile(
			path.join(home, '.claude', 'sessions', name),
			typeof entry === 'string' ? entry : JSON.stringify(entry)
		);
	}

	it('reads live Claude Code sessions and skips dead or malformed registry files', async () => {
		await writeClaude('100.json', {
			pid: 100,
			sessionId: 'live-session',
			cwd: '/Users/dev/app',
			name: 'checkout',
			status: 'idle',
			startedAt: now - 5_000,
			updatedAt: now - 1_000,
		});
		await writeClaude('200.json', {
			pid: 200,
			sessionId: 'dead-session',
			cwd: '/Users/dev/other',
		});
		await writeClaude('300.json', { sessionId: 'no-pid' });
		await writeClaude('400.json', 'not json{');
		await writeClaude('500.key', { pid: 100, sessionId: 'wrong-extension' });
		const result = await discoverAgentSessions({
			homeDirectory: home,
			codexHome: path.join(home, '.codex'),
			isProcessRunning: (pid) => pid === 100,
			now: () => now,
			openCodexDatabase: () => undefined,
		});
		expect(result.claude).toBe('ok');
		expect(result.codex).toBe('unavailable');
		expect(result.sessions).toEqual([
			{
				kind: 'claude',
				sessionId: 'live-session',
				title: 'checkout',
				cwd: '/Users/dev/app',
				status: 'idle',
				pid: 100,
				startedAt: now - 5_000,
				updatedAt: now - 1_000,
			},
		]);
	});

	it('reads recent Codex threads from the newest state database, read-only, and always closes it', async () => {
		await writeFile(path.join(home, '.codex', 'state_3.sqlite'), '');
		await writeFile(path.join(home, '.codex', 'state_12.sqlite'), '');
		const opened: string[] = [];
		let closed = 0;
		const database: CodexDatabase = {
			threads: (since) => {
				expect(since).toBe(now - 30 * 60 * 1_000);
				return [
					{
						id: '01a0f36f-9daa-7990-9dfe-53ee1cf32874',
						cwd: '/Users/dev/app',
						title: 'Fix the cart',
						name: null,
						created_at_ms: now - 100_000,
						updated_at_ms: now - 10_000,
					},
					{
						id: 'bad id with spaces',
						cwd: null,
						title: null,
						name: null,
						created_at_ms: null,
						updated_at_ms: null,
					},
				];
			},
			close: () => {
				closed += 1;
			},
		};
		const result = await discoverAgentSessions({
			homeDirectory: home,
			codexHome: path.join(home, '.codex'),
			isProcessRunning: () => false,
			now: () => now,
			openCodexDatabase: (file) => {
				opened.push(path.basename(file));
				return database;
			},
		});
		expect(opened).toEqual(['state_12.sqlite']);
		expect(closed).toBe(1);
		expect(result.codex).toBe('ok');
		expect(result.sessions).toEqual([
			{
				kind: 'codex',
				sessionId: '01a0f36f-9daa-7990-9dfe-53ee1cf32874',
				title: 'Fix the cart',
				cwd: '/Users/dev/app',
				status: 'recent',
				startedAt: now - 100_000,
				updatedAt: now - 10_000,
			},
		]);
	});

	it('opens a real Codex state database read-only through node:sqlite when available', async () => {
		let sqlite: {
			DatabaseSync: new (
				file: string
			) => { exec: (sql: string) => void; close: () => void };
		};
		try {
			sqlite = (await import('node:sqlite')) as unknown as typeof sqlite;
		} catch {
			return; // This Node has no node:sqlite; discovery degrades to unavailable there.
		}
		const file = path.join(home, '.codex', 'state_7.sqlite');
		const db = new sqlite.DatabaseSync(file);
		db.exec(
			`CREATE TABLE threads (id TEXT, cwd TEXT, title TEXT, name TEXT, created_at_ms INTEGER, updated_at_ms INTEGER, archived INTEGER);
			 INSERT INTO threads VALUES ('01a0f36f-9daa-7990-9dfe-53ee1cf32874', '/Users/dev/app', 'Fix cart', NULL, ${now - 5_000}, ${now - 1_000}, 0);
			 INSERT INTO threads VALUES ('archived-thread', '/Users/dev/app', 'old', NULL, ${now - 5_000}, ${now - 1_000}, 1);
			 INSERT INTO threads VALUES ('stale-thread', '/Users/dev/app', 'stale', NULL, 1, 1, 0);`
		);
		db.close();
		const result = await discoverAgentSessions({
			homeDirectory: home,
			codexHome: path.join(home, '.codex'),
			isProcessRunning: () => false,
			now: () => now,
		});
		expect(result.codex).toBe('ok');
		expect(result.sessions.map((session) => session.sessionId)).toEqual([
			'01a0f36f-9daa-7990-9dfe-53ee1cf32874',
		]);
	});

	it('reports both sources unavailable on a machine without either agent', async () => {
		const result = await discoverAgentSessions({
			homeDirectory: path.join(home, 'nowhere'),
			codexHome: path.join(home, 'nowhere-codex'),
			now: () => now,
			openCodexDatabase: () => undefined,
		});
		expect(result).toEqual({
			sessions: [],
			claude: 'unavailable',
			codex: 'unavailable',
		});
	});
});

describe('AgentService', () => {
	let root: string;
	let clock: number;
	let sessions: Awaited<ReturnType<typeof discoverAgentSessions>>['sessions'];
	let codexDiscovery: 'ok' | 'unavailable';
	let service: AgentService;

	beforeEach(async () => {
		root = await mkdtemp(path.join(os.tmpdir(), 'rndevtools-agent-service-'));
		clock = now;
		codexDiscovery = 'unavailable';
		sessions = [
			{
				kind: 'claude',
				sessionId: 'claude-1',
				title: 'checkout',
				cwd: '/Users/dev/app-checkout',
				pid: 1,
			},
		];
		service = new AgentService({
			directory: root,
			lanes: () => [
				{
					id: 'lane-checkout',
					simulatorUdid: A,
					worktreePath: '/Users/dev/app-checkout',
					metro: 'ready',
					startedAt: clock - 60_000,
				},
			],
			discover: async () => ({
				sessions,
				claude: 'ok',
				codex: codexDiscovery,
			}),
			pollIntervalMs: 60_000,
			now: () => clock,
		});
		await service.start();
	});
	afterEach(async () => {
		await service.stop();
		await rm(root, { recursive: true, force: true });
	});

	it('claims, touches, attributes, and releases, persisting claims across restarts', async () => {
		const claimed = await service.runOperation({
			kind: 'agent.claim',
			simulatorUdid: A.toLowerCase(),
			agent: { kind: 'claude', sessionId: 'claude-1' },
			note: 'reviewing checkout',
		});
		expect(claimed.claims).toEqual([
			{
				simulatorUdid: A,
				kind: 'claude',
				sessionId: 'claude-1',
				note: 'reviewing checkout',
				claimedAt: now,
			},
		]);
		expect(claimed.byDevice[A]?.map((agent) => agent.via)).toEqual(['claim']);

		// Restart with the same directory: the claim is still there.
		await service.stop();
		service = new AgentService({
			directory: root,
			lanes: () => [],
			discover: async () => ({ sessions, claude: 'ok', codex: 'unavailable' }),
			now: () => clock,
		});
		await service.start();
		expect(service.getState().claims).toHaveLength(1);

		service.touch({ kind: 'codex', sessionId: 'codex-9' }, A);
		expect(
			service
				.getState()
				.byDevice[A]?.map((agent) => [agent.sessionId, agent.via, agent.live])
		).toEqual([
			['claude-1', 'claim', true],
			['codex-9', 'touch', false],
		]);

		await expect(
			service.runOperation({
				kind: 'agent.release',
				simulatorUdid: A,
				agent: { kind: 'claude', sessionId: 'someone-else' },
			})
		).rejects.toThrow(/holds no claim/);
		const released = await service.runOperation({
			kind: 'agent.release',
			simulatorUdid: A,
		});
		expect(released.claims).toEqual([]);
	});

	it('drops a claim once its session has been gone for the hold grace period, not before', async () => {
		await service.runOperation({
			kind: 'agent.claim',
			simulatorUdid: B,
			agent: { kind: 'claude', sessionId: 'claude-1' },
		});
		sessions = [];
		await service.refresh();
		expect(service.getState().claims).toHaveLength(1);
		expect(service.getState().byDevice[B]?.[0]).toMatchObject({ live: false });
		clock += DEVICE_HOLD_GRACE_MS - 1;
		await service.refresh();
		expect(service.getState().claims).toHaveLength(1);
		clock += 1;
		await service.refresh();
		expect(service.getState().claims).toEqual([]);
	});

	it('keeps a headless Claude claim only while its exact session keeps calling', async () => {
		const holder = { kind: 'claude', sessionId: 'headless' } as const;
		service.noteSessionActivity(holder);
		await service.runOperation({
			kind: 'agent.claim',
			simulatorUdid: B,
			agent: holder,
		});
		await service.refresh();
		expect(service.getState().byDevice[B]?.[0]).toMatchObject({
			sessionId: holder.sessionId,
			status: 'recent',
			live: true,
		});
		clock += DEVICE_HOLD_GRACE_MS - 1;
		service.noteSessionActivity(holder);
		clock += 1;
		await service.refresh();
		expect(service.holds().get(B)?.holderLive).toBe(true);
		// Neither a same-named Codex caller nor another Claude can renew it.
		clock += DEVICE_HOLD_GRACE_MS - 1;
		service.noteSessionActivity({ ...holder, kind: 'codex' });
		service.noteSessionActivity({ ...holder, sessionId: 'somebody-else' });
		await service.refresh();
		expect(service.getState().claims).toEqual([]);
	});

	describe('a session its host ended between turns', () => {
		const holder = { kind: 'claude', sessionId: 'claude-1' } as const;
		let released: [DeviceHolder, string | undefined][];
		beforeEach(async () => {
			released = [];
			service.onParkedSessionExpired(async (agent, cwd) => {
				released.push([agent, cwd]);
			});
			await service.runOperation({
				kind: 'agent.claim',
				simulatorUdid: B,
				agent: holder,
			});
		});

		it('keeps its holds past the exit grace period and then releases once', async () => {
			expect(await service.parkSession(holder, '/Users/dev/app')).toBe(
				clock + PARKED_SESSION_GRACE_MS
			);
			// The process is still listed for a moment after its hook ran.
			await service.refresh();
			sessions = [];
			await service.refresh();
			clock += PARKED_SESSION_GRACE_MS - 1;
			await service.refresh();
			expect(service.holds().get(B)).toMatchObject({ holderLive: true });
			expect(service.getState().sessions).toEqual([
				expect.objectContaining({ ...holder, status: 'parked' }),
			]);
			expect(released).toEqual([]);
			clock += 1;
			await service.refresh();
			await service.refresh();
			expect(released).toEqual([[holder, '/Users/dev/app']]);
			expect(service.getState().claims).toEqual([]);
		});

		it('forgets the pause when the session resumes, so a later exit counts afresh', async () => {
			await service.parkSession(holder);
			sessions = [];
			await service.refresh();
			clock += PARKED_SESSION_GRACE_MS / 2;
			sessions = [{ ...holder, title: 'back', pid: 43, startedAt: clock }];
			await service.refresh();
			clock += PARKED_SESSION_GRACE_MS;
			await service.refresh();
			expect(released).toEqual([]);
			sessions = [];
			await service.refresh();
			expect(service.holds().get(B)).toMatchObject({
				holderLive: false,
				releaseAt: clock + DEVICE_HOLD_GRACE_MS,
			});
		});

		it('keeps the pause across a desktop restart', async () => {
			await service.parkSession(holder, '/Users/dev/app');
			sessions = [];
			await service.stop();
			clock += PARKED_SESSION_GRACE_MS - 1;
			service = new AgentService({
				directory: root,
				lanes: () => [],
				discover: async () => ({ sessions, claude: 'ok', codex: 'ok' }),
				pollIntervalMs: 60_000,
				now: () => clock,
			});
			service.onParkedSessionExpired(async (agent, cwd) => {
				released.push([agent, cwd]);
			});
			await service.start();
			expect(service.holds().get(B)).toMatchObject({ holderLive: true });
			clock += 1;
			await service.refresh();
			expect(released).toEqual([[holder, '/Users/dev/app']]);
		});
	});

	it('lets PID discovery take over a previously unlisted caller without duplicating it', async () => {
		const holder = { kind: 'claude', sessionId: 'headless' } as const;
		service.noteSessionActivity(holder);
		sessions = [{ ...holder, title: 'registered', pid: 42 }];
		await service.refresh();
		expect(service.getState().sessions).toEqual(sessions);
		service.noteSessionActivity(holder);
		sessions = [];
		await service.refresh();
		expect(service.getState().sessions).toEqual([]);
		expect(service.holderLiveness(holder).live).toBe(false);
	});

	it('counts from the call that acquired a claim even if the first poll is delayed', async () => {
		const holder = { kind: 'claude', sessionId: 'headless' } as const;
		service.noteSessionActivity(holder);
		await service.runOperation({
			kind: 'agent.claim',
			simulatorUdid: B,
			agent: holder,
		});
		clock += DEVICE_HOLD_GRACE_MS;
		await service.refresh();
		expect(service.getState().claims).toEqual([]);
	});

	it('answers who holds each device and who may touch it', async () => {
		const claimedAt = clock;
		await service.runOperation({
			kind: 'agent.claim',
			simulatorUdid: B,
			agent: { kind: 'codex', sessionId: 'codex-9' },
		});
		// A is held through the fixture lane, which has no agent and so belongs to
		// the operator; B through codex-9's claim.
		const holds = service.holds();
		expect(holds.get(A)).toMatchObject({
			via: 'lane',
			laneId: 'lane-checkout',
			holderLive: true,
		});
		expect(holds.get(A)?.holder).toBeUndefined();
		expect(holds.get(B)).toMatchObject({
			via: 'claim',
			holder: { kind: 'codex', sessionId: 'codex-9' },
		});

		const claude = { kind: 'claude' as const, sessionId: 'claude-1' };
		const codex = { kind: 'codex' as const, sessionId: 'codex-9' };
		expect(service.access(A, undefined).allowed).toBe(true);
		expect(service.access(A, claude).allowed).toBe(false);
		expect(service.access(B, codex).allowed).toBe(true);
		expect(service.access(B, claude).allowed).toBe(false);
		expect(
			service.access('AAAAAAAA-0000-4000-8000-00000000000F', claude).allowed
		).toBe(true);

		// codex-9 is not a live session, but Codex discovery is unavailable in
		// this fixture: its sessions cannot be seen, so the hold is unknown rather
		// than abandoned and its clock does not start.
		await service.refresh();
		expect(service.holds().get(B)).toMatchObject({ holderLive: false });
		clock += DEVICE_HOLD_GRACE_MS;
		await service.refresh();
		expect(service.access(B, claude).allowed).toBe(false);
		expect(service.holds().get(B)?.releaseAt).toBeUndefined();
		expect(service.getState().claims).toHaveLength(1);

		// A readable recent-thread list cannot prove this session exited
		// either, but a day without any sign of it ends the claim.
		codexDiscovery = 'ok';
		await service.refresh();
		expect(service.holds().get(B)).toMatchObject({
			holderLive: false,
			unconfirmed: true,
			abandonedSince: claimedAt,
			releaseAt: claimedAt + UNCONFIRMED_HOLD_IDLE_MS,
		});
		const refused = service.access(B, claude);
		expect(refused.allowed).toBe(false);
		if (!refused.allowed) {
			expect(refused.reason).toContain(
				'(its session shows no activity; the hold releases in 24 h unless the session is active again)'
			);
		}
		clock = claimedAt + UNCONFIRMED_HOLD_IDLE_MS - 1;
		await service.refresh();
		expect(service.getState().claims).toHaveLength(1);
		clock += 1;
		await service.refresh();
		expect(service.access(B, claude).allowed).toBe(true);
		expect(service.getState().claims).toEqual([]);
	});

	it('extends a Codex or other session’s idle window with every call and touch', async () => {
		codexDiscovery = 'ok';
		const codex = { kind: 'codex' as const, sessionId: 'codex-9' };
		const other = { kind: 'other' as const, sessionId: 'harness-1' };
		// A is the fixture lane's, so the claims go on B and C.
		const C = 'AAAAAAAA-0000-4000-8000-000000000003';
		for (const [udid, agent] of [
			[B, codex],
			[C, other],
		] as const) {
			await service.runOperation({
				kind: 'agent.claim',
				simulatorUdid: udid,
				agent,
			});
		}
		clock += UNCONFIRMED_HOLD_IDLE_MS - 60_000;
		// A read proves the Codex session is here; a device command proves the
		// other one is.
		service.noteSessionActivity(codex);
		service.touch(other, C);
		const lastSeen = clock;
		clock += 60_000;
		await service.refresh();
		expect(service.getState().claims).toHaveLength(2);
		for (const udid of [B, C]) {
			expect(service.holds().get(udid)).toMatchObject({
				unconfirmed: true,
				releaseAt: lastSeen + UNCONFIRMED_HOLD_IDLE_MS,
			});
		}
		clock = lastSeen + UNCONFIRMED_HOLD_IDLE_MS;
		await service.refresh();
		expect(service.getState().claims).toEqual([]);
	});

	it('keeps recorded activity across a restart and never idles out a holder before the first discovery', async () => {
		codexDiscovery = 'ok';
		const codex = { kind: 'codex' as const, sessionId: 'codex-9' };
		await service.runOperation({
			kind: 'agent.claim',
			simulatorUdid: B,
			agent: codex,
		});
		clock += UNCONFIRMED_HOLD_IDLE_MS / 2;
		service.noteSessionActivity(codex);
		const lastSeen = clock;
		await service.stop();

		// A day after the claim and half a day after the last call: the claim
		// alone would have ended, the recorded call keeps it.
		clock += UNCONFIRMED_HOLD_IDLE_MS / 2 + 60_000;
		let discoveries = 0;
		let release: () => void = () => undefined;
		const firstDiscovery = new Promise<void>((resolve) => {
			release = resolve;
		});
		service = new AgentService({
			directory: root,
			lanes: () => [],
			discover: async () => {
				discoveries += 1;
				if (discoveries === 1) await firstDiscovery;
				return { sessions: [], claude: 'ok', codex: 'ok' };
			},
			now: () => clock,
		});
		const started = service.start();
		await vi.waitFor(() => expect(discoveries).toBe(1));
		// Nothing has been seen yet, so nothing has an idle window yet.
		expect(service.holds().get(B)?.releaseAt).toBeUndefined();
		release();
		await started;
		expect(service.getState().claims).toHaveLength(1);
		expect(service.holds().get(B)).toMatchObject({
			releaseAt: lastSeen + UNCONFIRMED_HOLD_IDLE_MS,
		});
	});

	it('keeps clocks for holders other resources name, and answers their liveness', async () => {
		const holder = { kind: 'claude' as const, sessionId: 'claude-2' };
		let named = [{ holder, directory: '/Users/dev/app-checkout' }];
		const withHolders = new AgentService({
			directory: path.join(root, 'with-holders'),
			lanes: () => [],
			holders: () => named,
			discover: async () => ({ sessions, claude: 'ok', codex: 'ok' }),
			now: () => clock,
		});
		await withHolders.start();
		const since = clock;
		clock += 60_000;
		await withHolders.refresh();
		expect(withHolders.holderLiveness(holder)).toEqual({
			live: false,
			abandonedSince: since,
			releaseAt: since + DEVICE_HOLD_GRACE_MS,
		});
		expect(
			withHolders.holderLiveness({ kind: 'claude', sessionId: 'claude-1' })
		).toEqual({ live: true });

		// Once nothing names the holder, its clock is dropped.
		named = [];
		await withHolders.refresh();
		expect(withHolders.holderLiveness(holder)).toMatchObject({
			abandonedSince: clock,
		});
		await withHolders.stop();
	});

	it('attributes a session to the lane whose checkout it works in', () => {
		expect(service.getState().byDevice[A]).toEqual([
			expect.objectContaining({
				sessionId: 'claude-1',
				via: 'lane',
				live: true,
			}),
		]);
	});

	it('keeps a device with its first claimant when that session claims it again', async () => {
		const first = { kind: 'claude' as const, sessionId: 'claude-1' };
		const later = { kind: 'codex' as const, sessionId: 'codex-9' };
		await service.runOperation({
			kind: 'agent.claim',
			simulatorUdid: B,
			agent: first,
		});
		// The operator may still claim a held device on another session's behalf.
		await service.runOperation({
			kind: 'agent.claim',
			simulatorUdid: B,
			agent: later,
		});
		await service.runOperation({
			kind: 'agent.claim',
			simulatorUdid: B,
			agent: first,
			note: 'still mine',
		});
		expect(service.holds().get(B)?.holder).toEqual(first);
		expect(service.access(B, first).allowed).toBe(true);
		expect(service.access(B, later).allowed).toBe(false);
		expect(
			service.getState().claims.map((claim) => [claim.sessionId, claim.note])
		).toEqual([
			['claude-1', 'still mine'],
			['codex-9', undefined],
		]);
	});

	it('persists overlapping claims and releases in order, failing none of them', async () => {
		const udids = Array.from(
			{ length: 8 },
			(_, index) => `AAAAAAAA-0000-4000-8000-00000000001${index}`
		);
		await Promise.all(
			udids.map((simulatorUdid, index) =>
				service.runOperation({
					kind: 'agent.claim',
					simulatorUdid,
					agent: { kind: 'claude', sessionId: `claude-${index + 10}` },
				})
			)
		);
		// A release and a claim started in the same tick.
		await Promise.all([
			service.runOperation({
				kind: 'agent.release',
				simulatorUdid: 'AAAAAAAA-0000-4000-8000-000000000010',
				agent: { kind: 'claude', sessionId: 'claude-10' },
			}),
			service.runOperation({
				kind: 'agent.claim',
				simulatorUdid: B,
				agent: { kind: 'claude', sessionId: 'claude-1' },
			}),
		]);
		const claims = service.getState().claims;
		expect(claims).toHaveLength(8);
		// What a restart reads back is exactly what the running service holds.
		const restarted = new AgentService({
			directory: root,
			lanes: () => [],
			discover: async () => ({ sessions, claude: 'ok', codex: 'unavailable' }),
			now: () => clock,
		});
		await restarted.start();
		expect(restarted.getState().claims).toEqual(claims);
		await restarted.stop();
	});

	it('keeps answering when more than 32 sessions have touched one device', () => {
		for (let index = 0; index < 40; index += 1) {
			clock += 1;
			service.touch({ kind: 'claude', sessionId: `headless-${index}` }, B);
		}
		const attached = service.getState().byDevice[B] ?? [];
		expect(attached).toHaveLength(32);
		expect(attached[0]?.sessionId).toBe('headless-39');
	});

	it('notifies subscribers with validated state and keeps discovery errors visible', async () => {
		const seen: number[] = [];
		const unsubscribe = service.subscribe((state) => seen.push(state.revision));
		service.touch({ kind: 'claude', sessionId: 'claude-1' }, A);
		expect(seen).toHaveLength(1);
		unsubscribe();
		const failing = new AgentService({
			directory: path.join(root, 'failing'),
			lanes: () => [],
			discover: async () => {
				throw new Error('registry unreadable');
			},
			now: () => clock,
		});
		await failing.start();
		expect(failing.getState().discovery.error).toBe('registry unreadable');
		await failing.stop();
	});
});

/**
 * Discovery is what notices that a holder's session has exited, so its pace
 * decides when an abandoned hold's clock starts. Every 10 s while a window is
 * visible; with every window hidden (or closed, on macOS, where the app keeps
 * running) once a minute, and only while an agent holds something.
 */
describe('AgentService discovery cadence', () => {
	const agentLane = {
		id: 'lane-checkout',
		simulatorUdid: A,
		worktreePath: '/Users/dev/app-checkout',
		agent: { kind: 'claude' as const, sessionId: 'claude-1' },
		metro: 'ready' as const,
		startedAt: now,
	};
	let root: string;
	let sessions: AgentSession[];
	let held: ReturnType<AgentLaneSource>;
	let stackHolders: { holder: DeviceHolder; directory?: string }[];
	let polls: number;
	let service: AgentService;

	function discover() {
		polls += 1;
		return Promise.resolve({
			sessions,
			claude: 'ok' as const,
			codex: 'ok' as const,
		});
	}

	beforeEach(async () => {
		root = await mkdtemp(path.join(os.tmpdir(), 'rndevtools-agent-cadence-'));
		vi.useFakeTimers({ toFake: ['setInterval', 'clearInterval', 'Date'] });
		vi.setSystemTime(now);
		sessions = [
			{
				kind: 'claude',
				sessionId: 'claude-1',
				title: 'checkout',
				cwd: '/Users/dev/app-checkout',
				pid: 1,
			},
		];
		held = [];
		stackHolders = [];
		polls = 0;
		service = new AgentService({
			directory: root,
			lanes: () => held,
			holders: () => stackHolders,
			discover,
			now: () => Date.now(),
		});
		await service.start();
	});
	afterEach(async () => {
		await service.stop();
		vi.useRealTimers();
		await rm(root, { recursive: true, force: true });
	});

	it('polls every 10 s while a window is visible, whatever is held', async () => {
		expect(polls).toBe(1);
		await vi.advanceTimersByTimeAsync(30_000);
		expect(polls).toBe(4);
	});

	it('polls nothing with every window hidden while no agent holds anything', async () => {
		// A lane the operator started has no session that could go away.
		held = [{ ...agentLane, agent: undefined }];
		service.setPollingActive(false);
		await vi.advanceTimersByTimeAsync(10 * 60_000);
		expect(polls).toBe(1);
	});

	it('polls once a minute with every window hidden while an agent holds a lane or a stack', async () => {
		held = [agentLane];
		service.setPollingActive(false);
		await vi.advanceTimersByTimeAsync(50_000);
		expect(polls).toBe(1);
		await vi.advanceTimersByTimeAsync(10_000);
		expect(polls).toBe(2);
		await vi.advanceTimersByTimeAsync(60_000);
		expect(polls).toBe(3);

		// A stack's holder runs on the same clocks, so it keeps the pace too.
		held = [];
		stackHolders = [
			{
				holder: { kind: 'claude', sessionId: 'claude-2' },
				directory: '/Users/dev/app-checkout',
			},
		];
		await vi.advanceTimersByTimeAsync(60_000);
		expect(polls).toBe(4);

		// Nothing held: hidden polling stops. A visible window brings 10 s back.
		stackHolders = [];
		await vi.advanceTimersByTimeAsync(5 * 60_000);
		expect(polls).toBe(4);
		service.setPollingActive(true);
		await vi.advanceTimersByTimeAsync(10_000);
		expect(polls).toBe(5);
	});

	it('keeps the hidden poll going, and nothing escapes its timer, when a holder source throws', async () => {
		held = [agentLane];
		service.setPollingActive(false);
		stackHolders = new Proxy([], {
			get() {
				throw new Error('holder source failed');
			},
		});
		await vi.advanceTimersByTimeAsync(60_000);
		expect(polls).toBe(2);
		await vi.advanceTimersByTimeAsync(60_000);
		expect(polls).toBe(3);
	});

	it('starts an abandoned claim’s clock and drops the claim with every window hidden', async () => {
		await service.runOperation({
			kind: 'agent.claim',
			simulatorUdid: B,
			agent: { kind: 'claude', sessionId: 'claude-1' },
		});
		// Every window closes, then the claiming session exits.
		service.setPollingActive(false);
		sessions = [];
		await vi.advanceTimersByTimeAsync(60_000);
		const missingAt = now + 60_000;
		expect(service.holds().get(B)).toMatchObject({
			via: 'claim',
			holderLive: false,
			abandonedSince: missingAt,
			releaseAt: missingAt + DEVICE_HOLD_GRACE_MS,
		});

		await vi.advanceTimersByTimeAsync(DEVICE_HOLD_GRACE_MS - 1);
		expect(service.getState().claims).toHaveLength(1);
		await vi.advanceTimersByTimeAsync(1);
		expect(service.getState().claims).toEqual([]);
		// Joins the poll that dropped it, so the write lands before cleanup.
		await service.refresh();
	});

	it('never polls again once stopped, even when stopped while starting', async () => {
		let quitPolls = 0;
		const quitting = new AgentService({
			directory: path.join(root, 'quitting'),
			lanes: () => [agentLane],
			discover: () => {
				quitPolls += 1;
				return discover();
			},
			now: () => Date.now(),
		});
		const starting = quitting.start();
		await quitting.stop();
		await starting;
		quitting.setPollingActive(false);
		await vi.advanceTimersByTimeAsync(2 * 60_000);
		quitting.setPollingActive(true);
		await vi.advanceTimersByTimeAsync(2 * 60_000);
		expect(quitPolls).toBe(1);
	});
});

/**
 * The lane service's reconcile is what tears an abandoned lane down, and it
 * asks the agent service who holds each device, wired as index.ts wires them.
 * Lanes are seeded straight into the store: these tests are about the hold
 * clocks and the reconcile, not about starting lanes.
 */
describe('AgentService holds through the lane reconcile', () => {
	const APP = '/Users/dev/app-checkout';
	const OTHER_APP = '/Users/dev/app-onboarding';
	const LANE_A = 'lane-11111111-2222-4333-8444-555555555555';
	const LANE_B = 'lane-22222222-2222-4333-8444-555555555555';
	const synthetic = {
		kind: 'codex' as const,
		sessionId: 'mcp-codex-mcp-client',
	};

	class FakeMetro implements MetroSupervisorPort {
		readonly stopped: Array<{ pid: number; port: number }> = [];
		isPortFree = async () => true;
		checkStart = async () => undefined;
		start = async (_input: MetroLaunchInput) => 1;
		isHealthy = async () => true;
		/** Every seeded Metro runs until it is stopped, and a stop ends it. */
		isProcessRunning = (pid: number) =>
			!this.stopped.some((entry) => entry.pid === pid);
		verifyOwnership = async () => true;
		stop = async (pid: number, port: number) => {
			this.stopped.push({ pid, port });
		};
		readLogTail = async () => '';
		appendLogNote = async () => undefined;
	}

	function unused(): never {
		throw new Error('The reconcile path never drives the Simulator.');
	}
	const simulator: LaneSimulatorPort = {
		getState: unused,
		refresh: unused,
		runAction: unused,
		cancelJob: unused,
		subscribe: unused,
	};
	const worktrees: WorktreeInspectorPort = {
		repositoryRoot: async () => '/Users/dev/app',
		listWorktrees: async () => [],
		readDirty: async () => new Map(),
		readExpoIdentity: async () => ({}),
	};

	let root: string;
	let clock: number;
	let sessions: AgentSession[];
	let discovery: { claude: 'ok' | 'unavailable'; codex: 'ok' | 'unavailable' };
	let metro: FakeMetro;
	let lanes: LaneService;
	let agents: AgentService;

	function lane(
		id: string,
		simulatorUdid: string,
		appDirectory: string,
		agent: { kind: 'claude' | 'codex' | 'other'; sessionId: string },
		port = 8_100
	): Lane {
		return {
			id,
			worktreePath: appDirectory,
			branch: 'feature',
			simulatorUdid,
			environment: 'development',
			port,
			metroPid: port - 4_000,
			metro: 'ready',
			logPath: path.join(root, 'lanes', 'logs', `${id}.log`),
			startedAt: now,
			agent: { ...agent, lastSeenAt: now },
		};
	}

	function session(
		kind: 'claude' | 'codex',
		sessionId: string,
		cwd: string
	): AgentSession {
		return { kind, sessionId, title: sessionId, cwd };
	}

	async function start(
		seed: readonly Lane[],
		{
			readClock = () => clock,
			pollIntervalMs = 60_000,
		}: { readClock?: () => number; pollIntervalMs?: number } = {}
	): Promise<void> {
		const store = new LaneStore(path.join(root, 'lanes'));
		await store.start();
		for (const entry of seed) await store.upsert(entry);
		metro = new FakeMetro();
		lanes = new LaneService({
			store,
			simulator,
			metro,
			worktrees,
			holds: () => agents.holds(),
			now: readClock,
		});
		agents = new AgentService({
			directory: path.join(root, 'agents'),
			lanes: () =>
				lanes.getState().lanes.map((entry) => ({
					id: entry.id,
					simulatorUdid: entry.simulatorUdid,
					worktreePath: entry.worktreePath,
					agent: entry.agent,
					metro: entry.metro,
					startedAt: entry.startedAt,
				})),
			discover: async () => ({ sessions, ...discovery }),
			pollIntervalMs,
			now: readClock,
		});
		await lanes.start();
		await agents.start();
	}

	/** One agent poll, then one lane reconcile, at the current clock. */
	async function tick(): Promise<void> {
		await agents.refresh();
		await lanes.runOperation({
			actionId: `reconcile-${clock}`,
			kind: 'lane.refresh',
		});
	}

	function laneIds(): string[] {
		return lanes.getState().lanes.map((entry) => entry.id);
	}

	beforeEach(async () => {
		root = await mkdtemp(path.join(os.tmpdir(), 'rndevtools-agent-holds-'));
		clock = now;
		sessions = [];
		discovery = { claude: 'ok', codex: 'ok' };
	});
	afterEach(async () => {
		await agents?.stop();
		await lanes?.stop();
		await rm(root, { recursive: true, force: true });
	});

	it('releases a lane-only holder once it has been gone for the grace period', async () => {
		sessions = [session('claude', 'claude-1', APP)];
		await start([
			lane(LANE_A, A, APP, { kind: 'claude', sessionId: 'claude-1' }),
		]);
		await tick();
		expect(agents.holds().get(A)).toMatchObject({ holderLive: true });

		// The session exits; the next poll starts the holder's clock.
		sessions = [];
		await tick();
		const missingAt = clock;
		clock += 60_000;
		expect(agents.holds().get(A)).toMatchObject({
			holderLive: false,
			abandonedSince: missingAt,
			releaseAt: missingAt + DEVICE_HOLD_GRACE_MS,
		});

		clock = missingAt + DEVICE_HOLD_GRACE_MS - 1;
		await tick();
		expect(laneIds()).toEqual([LANE_A]);
		expect(metro.stopped).toEqual([]);

		clock += 1;
		await tick();
		expect(laneIds()).toEqual([]);
		expect(metro.stopped).toEqual([{ pid: 4_100, port: 8_100 }]);
	});

	it('keeps an unregistered Claude lane through repeated calls and releases it after one idle grace period', async () => {
		const owner = { kind: 'claude', sessionId: 'headless' } as const;
		const shared = { kind: 'claude', sessionId: 'mcp-claude-code' } as const;
		await start([
			lane(LANE_A, A, APP, owner),
			lane(LANE_B, B, OTHER_APP, shared, 8_101),
		]);
		await tick();
		for (let call = 0; call < 3; call++) {
			clock += DEVICE_HOLD_GRACE_MS - 1;
			agents.noteSessionActivity(owner);
			agents.noteSessionActivity(shared);
			await tick();
			expect(agents.holds().get(A)).toMatchObject({ holderLive: true });
			expect(agents.holds().get(A)?.releaseAt).toBeUndefined();
			expect(agents.holderLiveness(owner)).toEqual({ live: true });
		}
		expect(laneIds()).toEqual([LANE_A]);
		expect(metro.stopped).toEqual([{ pid: 4_101, port: 8_101 }]);
		clock += DEVICE_HOLD_GRACE_MS - 1;
		await tick();
		expect(laneIds()).toEqual([LANE_A]);
		clock++;
		await tick();
		expect(laneIds()).toEqual([]);
		expect(metro.stopped).toContainEqual({ pid: 4_100, port: 8_100 });
	});

	it('releases an abandoned lane on its own timers while no window is visible', async () => {
		vi.useFakeTimers({ toFake: ['setInterval', 'clearInterval', 'Date'] });
		vi.setSystemTime(now);
		try {
			sessions = [session('claude', 'claude-1', APP)];
			await start(
				[lane(LANE_A, A, APP, { kind: 'claude', sessionId: 'claude-1' })],
				{ readClock: () => Date.now(), pollIntervalMs: 10_000 }
			);
			// Every window is closed, as index.ts reports it, and then the
			// session exits. No one calls refresh or reconcile by hand.
			agents.setPollingActive(false);
			sessions = [];
			await vi.advanceTimersByTimeAsync(60_000);
			const missingAt = now + 60_000;
			expect(agents.holds().get(A)).toMatchObject({
				holderLive: false,
				abandonedSince: missingAt,
				releaseAt: missingAt + DEVICE_HOLD_GRACE_MS,
			});

			await vi.advanceTimersByTimeAsync(DEVICE_HOLD_GRACE_MS - 5_000);
			expect(metro.stopped).toEqual([]);
			await vi.advanceTimersByTimeAsync(5_000);
			expect(metro.stopped).toEqual([{ pid: 4_100, port: 8_100 }]);
			expect(laneIds()).toEqual([]);
		} finally {
			await agents?.stop();
			await lanes?.stop();
			vi.useRealTimers();
		}
		// The release reaches the disk, so a restart does not bring the lane back.
		await vi.waitFor(async () => {
			const reread = new LaneStore(path.join(root, 'lanes'));
			await reread.start();
			expect(reread.lanes()).toEqual([]);
		});
	});

	it('keeps a synthetic MCP holder live only on the lanes a session of its kind works in', async () => {
		sessions = [session('codex', 'thread-1', `${APP}/src`)];
		await start([
			lane(LANE_A, A, APP, synthetic),
			lane(LANE_B, B, OTHER_APP, synthetic, 8_101),
		]);
		await tick();
		expect(agents.holds().get(A)).toMatchObject({
			holder: synthetic,
			holderLive: true,
		});
		// No recent activity is an unknown session, not a terminated owner.
		expect(agents.holds().get(B)).toMatchObject({
			holderLive: false,
		});

		clock += DEVICE_HOLD_GRACE_MS;
		await tick();
		expect(laneIds()).toEqual([LANE_A, LANE_B]);

		// Moving out of the activity window releases neither hold: only a day
		// without any sign of the shared id does.
		sessions = [session('codex', 'thread-1', '/Users/dev/elsewhere')];
		await tick();
		clock += DEVICE_HOLD_GRACE_MS;
		await tick();
		expect(laneIds()).toEqual([LANE_A, LANE_B]);
		expect(metro.stopped).toEqual([]);
		expect(agents.holds().get(B)).toMatchObject({
			holderLive: false,
			unconfirmed: true,
			releaseAt: now + UNCONFIRMED_HOLD_IDLE_MS,
		});
	});

	it('keeps a monorepo app lane while a session of its synthetic holder works from the checkout root', async () => {
		const REPO = '/Users/dev/repo';
		sessions = [session('codex', 'thread-1', REPO)];
		await start([
			{
				...lane(LANE_A, A, REPO, synthetic),
				appPath: `${REPO}/examples/expo-demo`,
			},
		]);
		await tick();
		expect(agents.holds().get(A)).toMatchObject({
			holder: synthetic,
			holderLive: true,
		});
		clock += 2 * DEVICE_HOLD_GRACE_MS;
		await tick();
		expect(laneIds()).toEqual([LANE_A]);
		expect(metro.stopped).toEqual([]);
		// The same thread may drive the device over the CLI, and reads as attached.
		expect(
			agents.access(A, { kind: 'codex', sessionId: 'thread-1' }).allowed
		).toBe(true);
		expect(
			agents
				.getState()
				.byDevice[A]?.map((agent) => [agent.sessionId, agent.via])
		).toEqual([['thread-1', 'lane']]);
	});

	it('pauses the clocks of an agent kind while its discovery is unavailable', async () => {
		await start([
			lane(LANE_A, A, APP, { kind: 'claude', sessionId: 'thread-1' }),
		]);
		await tick();
		const missingAt = clock;

		// Four minutes in, Claude can no longer be seen: the clock pauses with six
		// minutes of grace left, however long the outage lasts.
		clock = missingAt + 4 * 60_000;
		discovery = { claude: 'unavailable', codex: 'ok' };
		await tick();
		clock += 3 * DEVICE_HOLD_GRACE_MS;
		await tick();
		expect(laneIds()).toEqual([LANE_A]);
		expect(agents.holds().get(A)).toMatchObject({
			holderLive: false,
			releaseAt: clock + 6 * 60_000,
		});

		// Claude is visible again and the thread is still gone: the clock resumes.
		discovery = { claude: 'ok', codex: 'ok' };
		await tick();
		clock += 6 * 60_000 - 1;
		await tick();
		expect(laneIds()).toEqual([LANE_A]);
		clock += 1;
		await tick();
		expect(laneIds()).toEqual([]);
	});

	it('starts no exit clock for a holder whose kind cannot be seen, and idles out a Codex one only while Codex can be read', async () => {
		discovery = { claude: 'ok', codex: 'unavailable' };
		await start([
			lane(LANE_A, A, APP, { kind: 'codex', sessionId: 'thread-1' }),
			// No discovery exists for `other` sessions, so they are never known
			// gone; a day without a call ends their hold all the same.
			lane(
				LANE_B,
				B,
				OTHER_APP,
				{ kind: 'other', sessionId: 'harness-1' },
				8_101
			),
		]);
		await tick();
		clock += 3 * DEVICE_HOLD_GRACE_MS;
		agents.noteSessionActivity({ kind: 'other', sessionId: 'harness-1' });
		const harnessCall = clock;
		await tick();
		expect(laneIds()).toEqual([LANE_A, LANE_B]);
		expect(agents.holds().get(A)?.releaseAt).toBeUndefined();
		expect(agents.holds().get(B)).toMatchObject({
			unconfirmed: true,
			releaseAt: harnessCall + UNCONFIRMED_HOLD_IDLE_MS,
		});

		// While Codex cannot be read, a Codex holder never idles out.
		clock = now + UNCONFIRMED_HOLD_IDLE_MS;
		await tick();
		expect(laneIds()).toEqual([LANE_A, LANE_B]);
		expect(agents.holds().get(A)?.releaseAt).toBeUndefined();
		expect(metro.stopped).toEqual([]);

		// Readable again, and the thread is not among the recent ones: the
		// day since its lane started has passed.
		discovery = { claude: 'ok', codex: 'ok' };
		await tick();
		await vi.waitFor(() => expect(laneIds()).toEqual([LANE_B]));
		expect(metro.stopped).toEqual([{ pid: 4_100, port: 8_100 }]);

		clock = harnessCall + UNCONFIRMED_HOLD_IDLE_MS;
		await tick();
		await vi.waitFor(() => expect(laneIds()).toEqual([]));
	});

	it('keeps idle Codex lanes through desktop restarts until a day after the session’s last activity', async () => {
		const owner = { kind: 'codex' as const, sessionId: 'idle-thread' };
		await start([
			lane(LANE_A, A, APP, owner),
			lane(LANE_B, B, OTHER_APP, owner, 8_101),
		]);
		// Two hours after its lanes started the thread is updated: that
		// update, not the lanes' start, is its last sign.
		clock += 2 * 60 * 60_000;
		const lastActivity = clock - 60_000;
		sessions = [
			{ ...session('codex', owner.sessionId, APP), updatedAt: lastActivity },
		];
		await tick();
		sessions = [];
		const releaseAt = lastActivity + UNCONFIRMED_HOLD_IDLE_MS;
		// Two restarts inside the idle window keep both lanes: the update is on
		// disk, though nothing lists the thread any more.
		for (const at of [lastActivity + 41 * 60_000, releaseAt - 1]) {
			clock = at;
			await tick();
			expect(laneIds()).toEqual([LANE_A, LANE_B]);
			expect(metro.stopped).toEqual([]);
			await agents.stop();
			await lanes.stop();
			await start([]);
			await tick();
			expect(laneIds()).toEqual([LANE_A, LANE_B]);
			for (const udid of [A, B]) {
				expect(agents.holds().get(udid)).toMatchObject({
					holderLive: false,
					unconfirmed: true,
					abandonedSince: lastActivity,
					releaseAt,
				});
			}
			expect(metro.stopped).toEqual([]);
		}
		clock = releaseAt;
		await tick();
		await vi.waitFor(() => expect(laneIds()).toEqual([]));
		expect(metro.stopped).toEqual(
			expect.arrayContaining([
				{ pid: 4_100, port: 8_100 },
				{ pid: 4_101, port: 8_101 },
			])
		);
	});

	it('drops the clock of a holder nothing names any more', async () => {
		const holder = { kind: 'claude' as const, sessionId: 'claude-1' };
		await start([lane(LANE_A, A, APP, holder)]);
		await tick();
		await lanes.runOperation({
			actionId: 'stop-a',
			kind: 'lane.stop',
			laneId: LANE_A,
		});
		clock += 5 * 60_000;
		await tick();

		// A new hold by the same session starts a fresh clock instead of
		// inheriting the five minutes the old lane had used up.
		await agents.runOperation({
			kind: 'agent.claim',
			simulatorUdid: B,
			agent: holder,
		});
		await tick();
		expect(agents.holds().get(B)).toMatchObject({
			via: 'claim',
			holderLive: false,
			abandonedSince: clock,
		});
	});

	it('lets a session of a synthetic holder’s kind that works inside the lane use its device', async () => {
		sessions = [
			session('codex', 'thread-1', `${APP}/src`),
			session('codex', 'thread-2', OTHER_APP),
			session('claude', 'claude-1', APP),
		];
		await start([lane(LANE_A, A, APP, synthetic)]);
		await tick();
		expect(agents.access(A, synthetic).allowed).toBe(true);
		expect(
			agents.access(A, { kind: 'codex', sessionId: 'thread-1' }).allowed
		).toBe(true);
		expect(
			agents.access(A, { kind: 'codex', sessionId: 'thread-2' }).allowed
		).toBe(false);
		expect(
			agents.access(A, { kind: 'claude', sessionId: 'claude-1' }).allowed
		).toBe(false);
	});
});
