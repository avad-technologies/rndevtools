import { writeFile } from 'node:fs/promises';
import path from 'node:path';
import { afterEach, describe, expect, it, vi } from 'vitest';
import {
	SUPABASE_AGENT_ERROR_CODES,
	type SupabaseAgentOperation,
	type SupabaseAgentResult,
	supabaseAgentResultSchema,
	supabaseDoctorInfoSchema,
	supabaseOperationSchema,
} from '../../shared/supabase-protocol';
import { AgentCliError } from '../agent-cli-service';
import { agentNextWithNotes } from './agent-operations';
import { SECRET_SHAPED } from './cli-fixtures.test-support';
import {
	createEngineHarness,
	disposeEngineHarnesses,
	type EngineHarness,
	fakeLane,
	fakeSession,
} from './engine.test-support';
import type { SupabaseAgentContext } from './service-ports';

// These suites drive the orchestrator through hundreds of store writes. The
// stores' atomic, fsync'd writes are tested on their own; here the same bytes
// and modes are written without the fsync, so the suites don't starve the
// stores' durability tests of disk time when files run in parallel.
vi.mock('./policy-store', async (importOriginal) => {
	const original = await importOriginal<typeof import('./policy-store')>();
	const { chmod, writeFile } = await import('node:fs/promises');
	const { dirname } = await import('node:path');
	return {
		...original,
		writeSupabaseStoreFile: async (
			file: string,
			contents: string,
			maxBytes: number
		) => {
			if (Buffer.byteLength(contents, 'utf8') > maxBytes) {
				throw new RangeError(`${file} would exceed its limit.`);
			}
			await original.ensureSupabaseStoreDirectory(dirname(file));
			await writeFile(file, contents, { mode: 0o600 });
			await chmod(file, 0o600);
		},
	};
});

afterEach(disposeEngineHarnesses);

const CLAUDE = { kind: 'claude', sessionId: 'session-a' } as const;
const CODEX = { kind: 'codex', sessionId: 'session-b' } as const;
const SIGNAL = new AbortController().signal;
const LANE_ID = 'lane-11111111-2222-4333-8444-555555555555';

function context(
	holder: SupabaseAgentContext['holder'] = CLAUDE,
	fields: Partial<SupabaseAgentContext> = {}
): SupabaseAgentContext {
	return { requestId: 'request-1', holder, synthetic: false, ...fields };
}

/** An agent call whose result must pass the router's checks. */
async function agent(
	h: EngineHarness,
	operation: SupabaseAgentOperation,
	callContext: SupabaseAgentContext = context()
): Promise<SupabaseAgentResult> {
	const result = await h.engine.runAgentOperation(
		operation,
		callContext,
		SIGNAL
	);
	const parsed = supabaseAgentResultSchema.parse(result);
	expect(parsed.operation).toBe(operation.operation);
	if (parsed.operation !== 'env') {
		expect(JSON.stringify(parsed)).not.toMatch(SECRET_SHAPED);
	}
	await h.settle();
	return parsed;
}

async function failure(
	h: EngineHarness,
	operation: SupabaseAgentOperation,
	callContext: SupabaseAgentContext = context()
): Promise<AgentCliError> {
	const error = await h.engine
		.runAgentOperation(operation, callContext, SIGNAL)
		.then(
			() => undefined,
			(caught: unknown) => caught
		);
	expect(error).toBeInstanceOf(AgentCliError);
	const typed = error as AgentCliError;
	expect([...SUPABASE_AGENT_ERROR_CODES, 'invalid_request']).toContain(
		typed.code
	);
	expect(typed.recovery).toBeTruthy();
	return typed;
}

async function setup(
	options: { lockfile?: boolean; config?: string; migrations?: number } = {}
) {
	const h = await createEngineHarness({ enabled: true, start: false });
	const repo = await h.repository('repo', { lockfile: true, ...options });
	h.agents.sessions = [
		fakeSession('session-a', '/Users/example/elsewhere'),
		fakeSession('session-b', '/Users/example/other', 'codex'),
	];
	await h.engine.start();
	await h.engine.settle();
	return { h, repo, stackId: await h.identity(repo) };
}

function up(worktreePath: string, waitMs = 45_000): SupabaseAgentOperation {
	return { operation: 'up', target: { worktreePath }, waitMs };
}

describe('supabase up', () => {
	it('keeps the old branch held when starting the new branch fails', async () => {
		const { h, repo, stackId } = await setup();
		await agent(h, up(repo));
		await h.checkout(repo, 'feature');
		h.cli.replyNext('stack start', {
			exitCode: 1,
			stdout: `${JSON.stringify({ _tag: 'Error', error: { code: 'ExperimentalStackStartError', message: 'database: initdb failed' } })}\n`,
			stderr: [],
		});
		await failure(h, up(repo));
		expect(h.engine.stackStore.record(stackId)?.holds).toContainEqual(
			expect.objectContaining({ agent: { ...CLAUDE, synthetic: false } })
		);
		expect(h.cli.stacks.get(stackId)?.running).toBe(true);
	});

	it('starts the worktree stack natively and holds it for the session', async () => {
		const { h, repo, stackId } = await setup({ migrations: 1 });
		const result = await agent(h, up(repo));
		expect(result).toMatchObject({
			operation: 'up',
			stack: {
				id: stackId,
				status: 'ready',
				origin: 'managed',
				mode: 'managed',
				runtime: 'native',
				exposure: 'loopback',
				yours: true,
				worktreePath: repo,
				projectRoot: repo,
			},
			appEnv: [
				'EXPO_PUBLIC_SUPABASE_URL',
				'EXPO_PUBLIC_SUPABASE_PUBLISHABLE_KEY',
			],
			metro: 'no-lane',
			cli: { run: 'pnpm exec supabase', workdir: repo, version: '2.121.0' },
		});
		if (result.operation !== 'up') throw new Error('not up');
		expect(result.stack.apiPort).toBeGreaterThan(0);
		expect(result.next).toMatch(/pnpm exec supabase migration up --local/);
		expect(result.warnings).toContain('shared-default-keys');
		expect(h.engine.stackStore.record(stackId)?.holds).toEqual([
			{
				holder: 'session',
				agent: { ...CLAUDE, synthetic: false },
				since: h.clock.now,
			},
		]);
		expect(h.engine.stackStore.record(stackId)?.pinned).toBe(false);
	});

	it('answers starting with the job to wait on when asked not to wait', async () => {
		const { h, repo } = await setup();
		const release = h.cli.hold('stack start');
		const result = await h.engine.runAgentOperation(
			up(repo, 0),
			context(),
			SIGNAL
		);
		supabaseAgentResultSchema.parse(result);
		expect(result).toMatchObject({
			operation: 'up',
			stack: { status: 'starting' },
		});
		const jobId = (result as { jobId?: string }).jobId;
		expect(jobId).toMatch(/^supabase-job-/);
		expect((result as { next: string }).next).toContain(jobId);
		await h.cli.waitForCall('stack start');
		const running = await h.engine.waitForJob(jobId ?? '', 20);
		expect(running?.status).toBe('running');
		release();
		const done = await h.engine.waitForJob(jobId ?? '', 2_000);
		expect(done?.status).toBe('complete');
	});

	it('says an up queued behind an automatic start is queued, not to wait on that job', async () => {
		const { h, repo, stackId } = await setup();
		const facts = await h.engine.worktreeFacts(repo);
		if (!facts) throw new Error('The worktree has no facts.');
		const release = h.cli.hold('stack start');
		const followJobs: string[] = [];
		const follow = h.engine.ensureStack(facts, {
			requestedBy: { kind: 'automatic', reason: 'follow' },
			createdBy: { via: 'desktop' },
			onJob: (jobId) => followJobs.push(jobId),
		});
		await h.cli.waitForCall('stack start');
		const queued = await h.engine.runAgentOperation(
			up(repo, 0),
			context(),
			SIGNAL
		);
		supabaseAgentResultSchema.parse(queued);
		expect(queued).toMatchObject({
			operation: 'up',
			stack: { status: 'starting' },
			next: "This up is queued behind RN Devtools' automatic start of the stack. Call supabase with operation up again in a few seconds.",
		});
		expect(queued).not.toHaveProperty('jobId');
		// The follow's start fails, and the queued up then starts it itself.
		h.cli.replyNext('stack start', {
			exitCode: 1,
			stdout: `${JSON.stringify({ _tag: 'Error', error: { code: 'ExperimentalStackStartError', message: 'database: initdb failed' } })}\n`,
			stderr: [],
		});
		release();
		await expect(follow).resolves.toMatchObject({ kind: 'refused' });
		await h.engine.waitForJob(followJobs[0] ?? '', 10_000);
		await h.settle();
		expect(h.engine.job(followJobs[0] ?? '')?.status).toBe('failed');
		await expect(agent(h, up(repo))).resolves.toMatchObject({
			operation: 'up',
			stack: { id: stackId, status: 'ready', yours: true },
		});
		expect(h.cli.count('stack start')).toBe(2);
	});

	it('gives a synthetic MCP caller a worktree hold', async () => {
		const { h, repo, stackId } = await setup();
		await agent(
			h,
			up(repo),
			context(
				{ kind: 'codex', sessionId: 'mcp-1234' },
				{ synthetic: true, sessionCwd: repo }
			)
		);
		expect(h.engine.stackStore.record(stackId)?.holds[0]).toMatchObject({
			holder: 'worktree',
			agent: { kind: 'codex', sessionId: 'mcp-1234', synthetic: true },
		});
	});

	it('refuses a stack id whose worktree moved to another branch', async () => {
		const { h, repo, stackId } = await setup();
		await agent(h, up(repo));
		await h.checkout(repo, 'feat-x');
		const error = await failure(h, {
			operation: 'up',
			target: { stackId },
			waitMs: 0,
		});
		expect(error.code).toBe('branch_moved');
	});

	it('names why a worktree is not managed', async () => {
		const flagless = await setup({ config: '[api]\nenabled = true\n' });
		expect((await failure(flagless.h, up(flagless.repo))).code).toBe(
			'stack_flag_missing'
		);
		const { h, repo } = await setup();
		h.resolver.missing.add(repo);
		await h.engine.runOperation(
			supabaseOperationSchema.parse({
				actionId: 'action-recheck',
				kind: 'repository.recheck',
				repositoryId: h.engine.getState().repositories[0]?.id,
			}),
			{ actor: { kind: 'operator', senderId: 1 }, confirmed: false }
		);
		const missing = await failure(h, up(repo));
		expect(missing.code).toBe('cli_missing');
		const busy = await setup();
		await writeFile(path.join(busy.repo, '.git', 'MERGE_HEAD'), 'abc\n');
		expect((await failure(busy.h, up(busy.repo))).code).toBe('git_busy');
	});

	it('moves its own holds to the current branch on an explicit up', async () => {
		const { h, repo, stackId } = await setup();
		await agent(h, up(repo));
		await h.checkout(repo, 'feat-x');
		await agent(h, up(repo));
		const next = await h.identity(repo);
		expect(h.engine.stackStore.record(stackId)?.holds).toEqual([]);
		expect(h.engine.stackStore.record(next)?.holds).toHaveLength(1);
	});
});

describe('agentNextWithNotes', () => {
	const note = `Lane ${LANE_ID}'s Metro did not restart: The lane requires its local backend, so its Metro was stopped.`;

	it('puts the notes first and cuts them, never the next step', () => {
		const next = 'x'.repeat(900);
		const text = agentNextWithNotes([note], next);
		expect(text).toHaveLength(1_024);
		expect(text.startsWith(`Lane ${LANE_ID}'s Metro`)).toBe(true);
		expect(text.endsWith(`\u2026 ${next}`)).toBe(true);
		expect(agentNextWithNotes([], next)).toBe(next);
	});

	it('leaves the notes out when the next step leaves no room for them', () => {
		// Room for one character of the notes and the ellipsis.
		const roomy = 'x'.repeat(1_021);
		expect(agentNextWithNotes([note], roomy)).toBe(`L\u2026 ${roomy}`);
		for (const length of [1_022, 1_023, 1_024]) {
			const next = 'x'.repeat(length);
			expect(agentNextWithNotes([note], next)).toBe(next);
		}
	});

	it("counts code points, as the up result's schema does", () => {
		const upResult = supabaseAgentResultSchema.options[0];
		expect(upResult.shape.operation.value).toBe('up');
		const next = 'x'.repeat(900);
		// Two UTF-16 units each: the cut keeps 122 of them and the ellipsis,
		// 1024 code points in all with the next step.
		const wide = '\u{1F600}'.repeat(200);
		const text = agentNextWithNotes([wide], next);
		expect(text).toBe(`${'\u{1F600}'.repeat(122)}\u2026 ${next}`);
		expect(upResult.shape.next.safeParse(text).success).toBe(true);
		// A next step outside the BMP leaves room by its code points too.
		const wideNext = '\u{1F600}'.repeat(1_021);
		const short = agentNextWithNotes([note], wideNext);
		expect(short).toBe(`L\u2026 ${wideNext}`);
		expect(upResult.shape.next.safeParse(short).success).toBe(true);
		// One code point more is past the bound.
		expect(upResult.shape.next.safeParse(`${short}x`).success).toBe(false);
	});
});

describe("supabase up for a stack whose lanes' Metro must restart", () => {
	const owner = { ...CLAUDE, lastSeenAt: 1 };
	/** A lane served by the worktree's stack, whose API port then moved. */
	async function stale() {
		const { h, repo, stackId } = await setup();
		h.lanes.lanes = [
			fakeLane({ id: LANE_ID, worktreePath: repo, agent: owner }),
		];
		await h.engine.ensureForLane({
			laneId: LANE_ID,
			agent: CLAUDE,
			worktreePath: repo,
			branch: 'main',
			environmentId: 'development',
			policy: 'auto',
		});
		await h.settle();
		const stack = h.cli.stacks.get(stackId);
		if (stack) stack.apiPort = 27_001;
		await h.engine.readStatus(stackId);
		expect(
			h.engine.getState().stacks.find((candidate) => candidate.id === stackId)
				?.lanes[0]?.needsMetroRestart
		).toBe(true);
		return { h, repo, stackId };
	}

	it('only restarts the requesting session’s Metro on a shared stack', async () => {
		const { h, repo, stackId } = await stale();
		const other = 'lane-22222222-3333-4444-8555-666666666666';
		h.lanes.lanes.push(
			fakeLane({
				id: other,
				worktreePath: repo,
				port: 8_082,
				simulatorUdid: 'BBBBBBBB-CCCC-4DDD-8EEE-FFFFFFFFFFFF',
				agent: { ...CODEX, lastSeenAt: 1 },
			})
		);
		h.engine.attachLane({
			laneId: other,
			stackId,
			worktreePath: repo,
			agent: CODEX,
		});
		h.engine.laneServed(other, 'previous');
		await h.engine.readStatus(stackId);
		const result = await agent(h, up(repo));
		expect(result).toMatchObject({
			metro: 'restarted',
			next: expect.stringContaining(other),
		});
		expect(h.lanes.metroRestarts).toEqual([
			{ laneId: LANE_ID, reason: 'attach' },
		]);
		expect(h.engine.attachment(other)?.needsMetroRestart).toBe(true);
		await agent(h, up(repo), context(CODEX));
		expect(h.lanes.metroRestarts).toEqual([
			{ laneId: LANE_ID, reason: 'attach' },
			{ laneId: other, reason: 'attach' },
		]);
	});

	it('does not restart an owned lane for an unidentified CLI or a different session of the same kind', async () => {
		const { h, repo } = await stale();
		for (const actor of [undefined, { ...CLAUDE, sessionId: 'different' }]) {
			const result = await agent(h, up(repo), { ...context(), holder: actor });
			expect(result).toMatchObject({ metro: 'unchanged' });
		}
		expect(h.lanes.metroRestarts).toEqual([]);
	});

	it('does not restart another session on the port-moved path or give a cancelled waiter a hold', async () => {
		const { h, repo, stackId } = await stale();
		const stop = await h.engine.runOperation(
			supabaseOperationSchema.parse({
				actionId: 'action-stop',
				kind: 'stop',
				stackIds: [stackId],
			}),
			{ actor: { kind: 'operator', senderId: 1 }, confirmed: false }
		);
		await h.engine.waitForJob(stop.jobId ?? '', 10_000);
		await h.settle();
		// A restored lane keeps its owner but has no in-memory fingerprint.
		h.engine.detachLane(LANE_ID);
		h.engine.attachLane({
			laneId: LANE_ID,
			stackId,
			worktreePath: repo,
			agent: CLAUDE,
		});
		const stack = h.cli.stacks.get(stackId);
		if (stack) stack.moveApiTo = 26_999;
		const release = h.cli.hold('stack start');
		const cancelled = new AbortController();
		const pending = h.engine.runAgentOperation(
			up(repo),
			context(),
			cancelled.signal
		);
		await vi.waitFor(() => expect(h.cli.count('stack start')).toBe(2));
		const other = h.engine.runAgentOperation(up(repo), context(CODEX), SIGNAL);
		cancelled.abort();
		release();
		await expect(pending).rejects.toMatchObject({ name: 'AbortError' });
		await expect(other).resolves.toMatchObject({
			stack: { status: 'ready' },
			metro: 'unchanged',
		});
		await h.settle();
		expect(h.lanes.metroRestarts).toEqual([]);
		expect(
			h.engine.stackStore
				.record(stackId)
				?.holds.map(({ agent }) => agent.sessionId)
		).toEqual([CODEX.sessionId]);
		expect(h.engine.attachment(LANE_ID)?.needsMetroRestart).toBe(true);
		await agent(h, up(repo));
		expect(h.lanes.metroRestarts).toEqual([
			{ laneId: LANE_ID, reason: 'attach' },
		]);
	});

	it("says a lane's Metro restarted without the stack's values when its app lists a name the backend sets", async () => {
		const { h, repo } = await stale();
		// The lane service asks the backend again, and the lane yields.
		h.lanes.restartMetroImpl = async (laneId) => {
			h.engine.yieldLane(laneId);
		};
		const result = await agent(h, up(repo));
		if (result.operation !== 'up') throw new Error('not up');
		expect(result.metro).toBe('restarted');
		expect(result.warnings).toContain('dotenv-shadowed');
		expect(result.next).toMatch(
			new RegExp(
				`^Lane ${LANE_ID}'s Metro restarted without this stack's values: its app sets a name the backend maps in \\.rndevtools\\.json lane\\.envNames\\. Run `
			)
		);
	});

	it("says why a lane's Metro did not restart, and that none did", async () => {
		const { h, repo } = await stale();
		h.lanes.restartMetroImpl = async () => {
			throw new Error(
				'The lane requires its local backend, so its Metro was stopped.'
			);
		};
		const result = await agent(h, up(repo));
		if (result.operation !== 'up') throw new Error('not up');
		expect(result.metro).toBe('unchanged');
		expect(result.next).toMatch(
			new RegExp(
				`^Lane ${LANE_ID}'s Metro did not restart: The lane requires its local backend, so its Metro was stopped\\. Run `
			)
		);
		expect(result.warnings).not.toContain('dotenv-shadowed');
	});

	it('names the lane whose Metro did not restart, and says Metro restarted when another lane did', async () => {
		const { h, repo, stackId } = await setup();
		const other = 'lane-22222222-3333-4444-8555-666666666666';
		h.lanes.lanes = [
			fakeLane({ id: LANE_ID, worktreePath: repo, agent: owner }),
			fakeLane({
				id: other,
				agent: owner,
				worktreePath: repo,
				port: 8_082,
				simulatorUdid: 'BBBBBBBB-CCCC-4DDD-8EEE-FFFFFFFFFFFF',
			}),
		];
		for (const laneId of [LANE_ID, other]) {
			await h.engine.ensureForLane({
				laneId,
				agent: CLAUDE,
				worktreePath: repo,
				branch: 'main',
				environmentId: 'development',
				policy: 'auto',
			});
		}
		await h.settle();
		const stack = h.cli.stacks.get(stackId);
		if (stack) stack.apiPort = 27_001;
		await h.engine.readStatus(stackId);
		h.lanes.restartMetroImpl = async (laneId) => {
			if (laneId === other)
				throw new Error('Metro did not answer on port 8082.');
		};
		const result = await agent(h, up(repo));
		if (result.operation !== 'up') throw new Error('not up');
		expect(h.lanes.metroRestarts).toEqual([
			{ laneId: LANE_ID, reason: 'attach' },
			{ laneId: other, reason: 'attach' },
		]);
		expect(result.metro).toBe('restarted');
		expect(result.next).toMatch(
			new RegExp(
				`^Lane ${other}'s Metro did not restart: Metro did not answer on port 8082\\. Run `
			)
		);
		expect(result.next).not.toContain(LANE_ID);
	});

	it("says nothing more when every lane's Metro restarted with the stack's values", async () => {
		const { h, repo } = await stale();
		const result = await agent(h, up(repo));
		if (result.operation !== 'up') throw new Error('not up');
		expect(result.metro).toBe('restarted');
		expect(result.next).toMatch(
			/^Run `pnpm exec supabase migration up --local`/
		);
		expect(h.lanes.metroRestarts).toEqual([
			{ laneId: LANE_ID, reason: 'attach' },
		]);
	});
});

describe('supabase down, ls, status, env, log', () => {
	it('stops a lane-only stack after explicit down even while the releasing Codex chat stays in its worktree', async () => {
		const { h, repo, stackId } = await setup();
		h.agents.sessions = [fakeSession(CODEX.sessionId, repo, 'codex')];
		h.lanes.lanes = [
			fakeLane({
				id: LANE_ID,
				worktreePath: repo,
				agent: { ...CODEX, lastSeenAt: h.clock.now },
			}),
		];
		await h.engine.ensureForLane({
			laneId: LANE_ID,
			worktreePath: repo,
			branch: 'main',
			environmentId: 'development',
			policy: 'auto',
		});
		await h.settle();
		expect(h.engine.stackStore.record(stackId)?.holds).toEqual([]);
		h.lanes.lanes = [];
		h.engine.detachLane(LANE_ID);
		await h.settle();
		const down = await agent(
			h,
			{ operation: 'down', target: { worktreePath: repo } },
			context(CODEX)
		);
		expect(down).toMatchObject({ released: true, stopping: true, keptBy: [] });
		expect(h.engine.stackStore.record(stackId)?.releasedHolders).toContainEqual(
			{ holder: CODEX }
		);
		await h.advance(30_000);
		const deadline = h.engine.stackStore.record(stackId)?.releasedAt;
		await agent(
			h,
			{ operation: 'down', target: { worktreePath: repo } },
			context(CODEX)
		);
		expect(h.engine.stackStore.record(stackId)?.releasedAt).toBe(deadline);
		await h.advance(31_000);
		expect(h.cli.stacks.get(stackId)?.running).toBe(false);
	});
	it('drops the session hold; the stack stops after the linger unless others hold it', async () => {
		const { h, repo, stackId } = await setup();
		await agent(h, up(repo));
		await agent(h, up(repo), context(CODEX));
		const down = await agent(h, {
			operation: 'down',
			target: { worktreePath: repo },
		});
		expect(down).toMatchObject({
			operation: 'down',
			stackId,
			released: true,
			stopping: false,
			keptBy: [expect.stringMatching(/Codex/)],
		});
		const last = await agent(
			h,
			{ operation: 'down', target: { worktreePath: repo } },
			context(CODEX)
		);
		expect(last).toMatchObject({ stopping: true, keptBy: [] });
		expect((last as { next: string }).next).toMatch(/It stops in 1 min/);
		await h.advance(61_000);
		expect(h.cli.stacks.get(stackId)?.running).toBe(false);
	});

	it('counts a lane on the stack as a keeper', async () => {
		const { h, repo } = await setup();
		h.lanes.lanes = [fakeLane({ id: LANE_ID, worktreePath: repo })];
		await h.engine.ensureForLane({
			laneId: LANE_ID,
			worktreePath: repo,
			branch: 'main',
			environmentId: 'development',
			policy: 'auto',
		});
		await agent(h, up(repo));
		const down = await agent(h, {
			operation: 'down',
			target: { worktreePath: repo },
		});
		expect(down).toMatchObject({
			stopping: false,
			keptBy: [`lane ${LANE_ID.slice(0, 13)}`],
		});
	});

	it('lists stacks with the caller’s own marked', async () => {
		const { h, repo, stackId } = await setup();
		await agent(h, up(repo));
		const mine = await agent(h, { operation: 'ls' });
		const theirs = await agent(h, { operation: 'ls' }, context(CODEX));
		expect(mine).toMatchObject({
			stacks: [{ id: stackId, yours: true, status: 'ready' }],
		});
		expect(theirs).toMatchObject({
			stacks: [{ id: stackId, yours: false }],
		});
	});

	it('reports status with the services and what to do next', async () => {
		const { h, repo, stackId } = await setup();
		const before = await agent(h, {
			operation: 'status',
			target: { worktreePath: repo },
		});
		expect(before).toMatchObject({
			stack: { id: stackId, status: 'not-created' },
			next: 'Call supabase with operation up to create it.',
		});
		await agent(h, up(repo));
		const after = await agent(h, {
			operation: 'status',
			target: { stackId: stackId.slice(0, 12) },
		});
		if (after.operation !== 'status') throw new Error('not status');
		expect(after.stack.status).toBe('ready');
		expect(after.services.map((service) => service.service)).toContain(
			'database'
		);
	});

	it('gives public values only through env', async () => {
		const { h, repo, stackId } = await setup();
		expect(
			(
				await failure(h, {
					operation: 'env',
					target: { worktreePath: repo },
				})
			).code
		).toBe('not_found');
		await agent(h, up(repo));
		const env = await agent(h, {
			operation: 'env',
			target: { worktreePath: repo },
		});
		expect(env).toMatchObject({
			operation: 'env',
			stackId,
			env: {
				API_URL: expect.stringMatching(/^http:\/\/127\.0\.0\.1:\d+$/),
				PUBLISHABLE_KEY: h.cli.secrets.publishableKey,
				ANON_KEY: h.cli.secrets.anonKey,
			},
		});
		const serialized = JSON.stringify(env);
		expect(serialized).not.toContain(h.cli.secrets.secretKey);
		expect(serialized).not.toContain(h.cli.secrets.serviceRoleKey);
		expect(serialized).not.toContain(h.cli.secrets.dbPassword);
	});

	it('reads log history through the owner’s CLI', async () => {
		const { h, repo } = await setup();
		await agent(h, up(repo));
		const log = await agent(h, {
			operation: 'log',
			target: { worktreePath: repo },
			tail: 50,
		});
		if (log.operation !== 'log') throw new Error('not log');
		expect(log.records.length).toBeGreaterThan(0);
	});

	it('says local Supabase is off for a log read that waited for a CLI slot at the turn-off', async () => {
		const { h, repo, stackId } = await setup();
		await agent(h, up(repo));
		const operator = { actor: { kind: 'operator', senderId: 1 } } as const;
		// Four log reads take every CLI slot.
		const release = h.cli.hold('stack logs');
		const reads = [1, 2, 3, 4].map((index) =>
			h.engine.runOperation(
				supabaseOperationSchema.parse({
					actionId: `action-logs-${index}`,
					kind: 'read-logs',
					stackId,
					tail: 50,
				}),
				{ ...operator, confirmed: false }
			)
		);
		await h.until(() => h.cli.count('stack logs') === 4);
		const reading = vi.spyOn(h.engine, 'readLogs');
		const log = failure(h, {
			operation: 'log',
			target: { worktreePath: repo },
			tail: 50,
		});
		// Its read waits for a CLI slot.
		await h.until(() => reading.mock.calls.length > 0);
		await h.engine.runOperation(
			supabaseOperationSchema.parse({
				actionId: 'action-off',
				kind: 'set-enabled',
				enabled: false,
			}),
			{ ...operator, confirmed: true }
		);
		release();
		await Promise.all(reads);
		// As for a reset called off at the turn-off.
		expect((await log).code).toBe('supabase_disabled');
		expect(h.cli.count('stack logs')).toBe(4);
	});

	it('refuses an ambiguous stack id prefix', async () => {
		const { h, repo } = await setup();
		await agent(h, up(repo));
		h.cli.addStack({
			id: `${'a'.repeat(8)}${'1'.repeat(56)}`,
			projectRoot: repo,
		});
		h.cli.addStack({
			id: `${'a'.repeat(8)}${'2'.repeat(56)}`,
			projectRoot: repo,
		});
		await h.engine.runOperation(
			supabaseOperationSchema.parse({ actionId: 'action-r', kind: 'refresh' }),
			{ actor: { kind: 'operator', senderId: 1 }, confirmed: false }
		);
		const error = await failure(h, {
			operation: 'status',
			target: { stackId: 'a'.repeat(8) },
		});
		expect(error.code).toBe('invalid_request');
	});
});

describe('supabase reset and destroy', () => {
	it('resets at once for the sole live holder on the stack branch', async () => {
		const { h, repo, stackId } = await setup();
		await agent(h, up(repo));
		const reset = await agent(h, {
			operation: 'reset',
			target: { worktreePath: repo },
			seed: true,
		});
		expect(reset).toMatchObject({
			operation: 'reset',
			stackId,
			status: 'complete',
			seed: true,
		});
		expect(h.cli.callsOf('db reset')[0]?.argv).toEqual(
			expect.arrayContaining(['--local', '--workdir', repo])
		);
	});

	it('files a request when another session holds the stack', async () => {
		const { h, repo } = await setup();
		await agent(h, up(repo));
		await agent(h, up(repo), context(CODEX));
		const reset = await agent(h, {
			operation: 'reset',
			target: { worktreePath: repo },
			seed: false,
			note: 'Fresh data, please',
		});
		expect(reset).toMatchObject({ status: 'requested', seed: false });
		expect(h.cli.count('db reset')).toBe(0);
		const [request] = h.engine.getState().requests;
		expect(request).toMatchObject({ kind: 'reset', status: 'pending' });
	});

	it('refuses a reset after the worktree moved branch', async () => {
		const { h, repo, stackId } = await setup();
		await agent(h, up(repo));
		await h.checkout(repo, 'feat-x');
		const error = await failure(h, {
			operation: 'reset',
			target: { stackId },
			seed: true,
		});
		expect(error.code).toBe('branch_moved');
	});

	it('always turns destroy into a request for the user', async () => {
		const { h, repo, stackId } = await setup();
		await agent(h, up(repo));
		const destroy = await agent(h, {
			operation: 'destroy',
			target: { worktreePath: repo },
		});
		expect(destroy).toMatchObject({
			operation: 'destroy',
			stackId,
			status: 'pending',
			expiresAt: h.clock.now + 30 * 60_000,
		});
		expect(h.cli.count('stack destroy')).toBe(0);
		// The same session asking again gets the same request.
		const again = await agent(h, {
			operation: 'destroy',
			target: { worktreePath: repo },
		});
		expect((again as { requestId: string }).requestId).toBe(
			(destroy as { requestId: string }).requestId
		);
		expect(h.engine.getState().requests).toHaveLength(1);
	});
});

describe('agent bookkeeping', () => {
	it('names its holders for the agent clocks and reports doctor info', async () => {
		const { h, repo } = await setup();
		await agent(h, up(repo));
		expect(h.engine.holderKeys()).toEqual([
			{ holder: CLAUDE, directory: repo },
		]);
		const doctor = supabaseDoctorInfoSchema.parse(h.engine.doctor());
		expect(doctor).toMatchObject({
			enabled: true,
			capability: 'ready',
			running: 1,
		});
		expect(doctor.stats.starts).toBe(1);
	});

	it('answers a wait at its timeout, and an unknown job as undefined', async () => {
		const { h } = await setup();
		await expect(
			h.engine.waitForJob(
				'supabase-job-00000000-0000-4000-8000-000000000000',
				5
			)
		).resolves.toBeUndefined();
	});
});

describe('independent actor release ownership', () => {
	const childA = { kind: 'codex', sessionId: 'released-child-a' } as const;
	const childB = { kind: 'codex', sessionId: 'released-child-b' } as const;
	const rootActor = { kind: 'codex', sessionId: 'root-session' } as const;
	const down = (repo: string): SupabaseAgentOperation => ({
		operation: 'down',
		target: { worktreePath: repo },
	});
	async function laneOnly() {
		const { h, repo, stackId } = await setup();
		h.agents.sessions = [childA, childB, rootActor].map((actor) =>
			fakeSession(actor.sessionId, repo, actor.kind)
		);
		h.lanes.lanes = [fakeLane({ id: LANE_ID, worktreePath: repo })];
		await h.engine.ensureForLane({
			laneId: LANE_ID,
			worktreePath: repo,
			branch: 'main',
			environmentId: 'development',
			policy: 'auto',
		});
		await h.settle();
		return { h, repo, stackId };
	}
	it('keeps two child releases through root up/down and resumes only the actor that asks', async () => {
		const { h, repo, stackId } = await laneOnly();
		await agent(h, down(repo), context(childA));
		await agent(h, down(repo), context(childB));
		await agent(h, up(repo), context(rootActor));
		const rootDown = await agent(h, down(repo), context(rootActor));
		expect(rootDown).toMatchObject({
			released: true,
			stopping: false,
			keptBy: [`lane ${LANE_ID.slice(0, 13)}`],
		});
		await agent(h, up(repo), context(childA));
		expect(
			h.engine.stackStore
				.record(stackId)
				?.releasedHolders?.map((entry) => entry.holder)
		).toEqual([childB, rootActor]);
		h.lanes.lanes = [];
		h.engine.detachLane(LANE_ID);
		await h.settle();
		const final = await agent(h, down(repo), context(childA));
		expect(final).toMatchObject({ stopping: true, keptBy: [] });
		const deadline = h.engine.stackStore.record(stackId)?.releasedAt;
		await h.advance(30_000);
		await agent(h, down(repo), context(childA));
		expect(h.engine.stackStore.record(stackId)?.releasedAt).toBe(deadline);
		await h.advance(31_000);
		expect(h.cli.stacks.get(stackId)?.running).toBe(false);
	});
	it('preserves releases across background lane attachment and durable reload', async () => {
		const { h, repo, stackId } = await laneOnly();
		await agent(h, down(repo), context(childA));
		await agent(h, down(repo), context(childB));
		h.engine.attachLane({
			laneId: LANE_ID,
			stackId,
			worktreePath: repo,
			agent: childA,
		});
		await h.engine.reconcileHolds();
		await h.settle();
		const { SupabaseStackStore } = await import('./stack-store');
		const reloaded = new SupabaseStackStore({
			directory: path.join(h.userData, 'supabase'),
			now: () => h.clock.now,
		});
		await reloaded.load();
		expect(
			reloaded.record(stackId)?.releasedHolders?.map((entry) => entry.holder)
		).toEqual([childA, childB]);
		expect(h.engine.stackStore.record(stackId)?.releasedAt).toBeUndefined();
		expect(h.cli.stacks.get(stackId)?.running).toBe(true);
	});
	it('does not let released actors bypass an unrelated active stored holder', async () => {
		const { h, repo, stackId } = await laneOnly();
		await agent(h, down(repo), context(childA));
		await agent(h, down(repo), context(childB));
		await agent(h, up(repo), context(rootActor));
		h.lanes.lanes = [];
		h.engine.detachLane(LANE_ID);
		await h.settle();
		const result = await agent(h, down(repo), context(childA));
		expect(result).toMatchObject({
			stopping: false,
			keptBy: [expect.stringMatching(/Codex/)],
		});
		await h.advance(61_000);
		expect(h.cli.stacks.get(stackId)?.running).toBe(true);
	});
	it('projects the exact synthetic up scope without clearing sibling scopes', async () => {
		const { h, repo, stackId } = await laneOnly();
		const synthetic = { kind: 'codex', sessionId: 'mcp-scoped' } as const;
		const src = path.join(repo, 'src');
		const docs = path.join(repo, 'docs');
		await h.engine.stackStore.updateRecord(stackId, (record) => ({
			...record,
			releasedHolders: [
				{ holder: synthetic, sessionCwd: src },
				{ holder: synthetic, sessionCwd: docs },
				{ holder: childB },
			],
		}));
		await agent(
			h,
			up(repo),
			context(synthetic, { synthetic: true, sessionCwd: `${src}/` })
		);
		expect(h.engine.stackStore.record(stackId)?.releasedHolders).toEqual([
			{ holder: synthetic, sessionCwd: docs },
			{ holder: childB },
		]);
	});
	it('releases only known cwd-only keepalives from cached SessionEnd scope', async () => {
		const { h, stackId } = await laneOnly();
		const other = await h.repository('other');
		const otherId = await h.identity(other);
		const base = h.engine.stackStore.record(stackId);
		if (!base) throw new Error('missing stack');
		await h.engine.stackStore.upsertRecord({
			...base,
			id: otherId,
			projectRoot: other,
			worktreePath: other,
			appPaths: [other],
			holds: [],
		});
		const calls = h.processCalls();
		const result = await h.engine.releaseHolder({ holder: childA });
		expect(result).toMatchObject({
			releasedStackIds: [stackId],
			pendingStops: [],
		});
		expect(h.processCalls()).toBe(calls);
		expect(
			h.engine.stackStore
				.record(stackId)
				?.releasedHolders?.map((entry) => entry.holder)
		).toEqual([childA]);
		expect(
			h.engine.stackStore.record(otherId)?.releasedHolders
		).toBeUndefined();
	});
	it('keeps synthetic SessionEnd without cwd a no-op and scopes a supplied cwd', async () => {
		const { h, repo, stackId } = await laneOnly();
		const synthetic = { kind: 'codex', sessionId: 'mcp-session-end' } as const;
		const calls = h.processCalls();
		expect(await h.engine.releaseHolder({ holder: synthetic })).toEqual({
			releasedStackIds: [],
			pendingStops: [],
		});
		expect(h.processCalls()).toBe(calls);
		const result = await h.engine.releaseHolder({
			holder: synthetic,
			sessionCwd: path.join(repo, 'src'),
		});
		expect(result.releasedStackIds).toEqual([stackId]);
		expect(h.engine.stackStore.record(stackId)?.releasedHolders).toEqual([
			{ holder: synthetic, sessionCwd: path.join(repo, 'src') },
		]);
	});
});
