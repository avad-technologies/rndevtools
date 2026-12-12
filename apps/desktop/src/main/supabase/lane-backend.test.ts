import { mkdir, rm, writeFile } from 'node:fs/promises';
import path from 'node:path';
import { afterEach, describe, expect, it, vi } from 'vitest';
import type { Lane } from '../../shared/lane-protocol';
import {
	laneBackendSummarySchema,
	SUPABASE_APP_ENV_PRESET,
	supabaseOperationSchema,
} from '../../shared/supabase-protocol';
import { MainOnlyCredentials } from './cli-contract';
import { SECRET_SHAPED } from './cli-fixtures.test-support';
import {
	createEngineHarness,
	disposeEngineHarnesses,
	type EngineHarness,
	fakeLane,
} from './engine.test-support';
import { supabaseLaneEnv } from './lane-backend';
import type {
	LaneBackendEnsureInput,
	LaneBackendEnsureResult,
} from './service-ports';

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

const LANE_A = 'lane-11111111-2222-4333-8444-555555555555';
const LANE_B = 'lane-22222222-3333-4444-8555-666666666666';

function input(
	worktreePath: string,
	fields: Partial<LaneBackendEnsureInput> = {}
): LaneBackendEnsureInput {
	return {
		laneId: LANE_A,
		worktreePath,
		branch: 'main',
		environmentId: 'development',
		policy: 'auto',
		...fields,
	};
}

/** What every answer must be: a summary the lane wire accepts, public values only. */
function checked(result: LaneBackendEnsureResult): LaneBackendEnsureResult {
	laneBackendSummarySchema.parse(result.summary);
	expect(JSON.stringify(result.summary)).not.toMatch(SECRET_SHAPED);
	for (const [name, value] of Object.entries(result.laneEnv ?? {})) {
		expect(SUPABASE_APP_ENV_PRESET.map((entry) => entry.name)).toContain(name);
		expect(value).not.toMatch(/sb_secret_|postgres(?:ql)?:\/\/|eyJ/);
	}
	return result;
}

async function setup(options: { appDotenv?: string } = {}) {
	const h = await createEngineHarness({ enabled: true, start: false });
	const repo = await h.repository('repo', options);
	h.lanes.lanes = [fakeLane({ id: LANE_A, worktreePath: repo })];
	await h.engine.start();
	await h.engine.settle();
	return { h, repo, stackId: await h.identity(repo) };
}

function attached(h: EngineHarness, stackId: string): string[] {
	return (
		h.engine
			.getState()
			.stacks.find((stack) => stack.id === stackId)
			?.lanes.map((lane) => lane.laneId) ?? []
	);
}

/** Turns local Supabase off, keeping its stacks, and on again: a boot. */
async function offAndOn(h: EngineHarness): Promise<void> {
	await h.engine.policyStore.setEnabled(false, h.clock.now);
	h.engine.syncActivation();
	await h.settle();
	await h.enable();
}

describe('supabaseLaneEnv', () => {
	it('maps public values only, and leaves out what is unknown', () => {
		const lane = supabaseLaneEnv(
			[
				{ name: 'EXPO_PUBLIC_SUPABASE_URL', source: 'API_URL' },
				{ name: 'EXPO_PUBLIC_SUPABASE_KEY', source: 'PUBLISHABLE_KEY' },
				{ name: 'EXPO_PUBLIC_FUNCTIONS', source: 'FUNCTIONS_URL' },
			],
			{
				apiUrl: 'http://127.0.0.1:26211',
				restUrl: 'http://127.0.0.1:26211/rest/v1',
			},
			new MainOnlyCredentials({ publishableKey: 'sb_publishable_example' })
		);
		expect(lane.env).toEqual({
			EXPO_PUBLIC_SUPABASE_URL: 'http://127.0.0.1:26211',
			EXPO_PUBLIC_SUPABASE_KEY: 'sb_publishable_example',
		});
		expect(lane.names).toEqual([
			'EXPO_PUBLIC_SUPABASE_URL',
			'EXPO_PUBLIC_SUPABASE_KEY',
		]);
		expect(lane.fingerprint).toMatch(/^[0-9a-f]{64}$/);
		expect(lane.fingerprint).not.toContain('sb_publishable_example');
	});

	it('never maps a URL that is not loopback', () => {
		const lane = supabaseLaneEnv(
			[{ name: 'EXPO_PUBLIC_SUPABASE_URL', source: 'API_URL' }],
			{ apiUrl: 'http://192.168.1.20:26211' },
			undefined
		);
		expect(lane.env).toEqual({});
	});
});

describe('ensureForLane', () => {
	it('starts the worktree stack and gives Metro the public values', async () => {
		const { h, stackId } = await setup();
		const repo = h.lanes.lanes[0]?.worktreePath ?? '';
		const result = checked(await h.engine.ensureForLane(input(repo)));
		expect(result.summary).toMatchObject({
			policy: 'auto',
			status: 'ready',
			stackId,
			appEnvNames: [
				'EXPO_PUBLIC_SUPABASE_URL',
				'EXPO_PUBLIC_SUPABASE_PUBLISHABLE_KEY',
			],
			warnings: ['shared-default-keys'],
		});
		expect(result.laneEnv).toEqual({
			EXPO_PUBLIC_SUPABASE_URL: result.summary.apiUrl,
			EXPO_PUBLIC_SUPABASE_PUBLISHABLE_KEY: h.cli.secrets.publishableKey,
		});
		expect(attached(h, stackId)).toEqual([LANE_A]);
		// A lane up never pins: the lane holds the stack.
		expect(h.engine.stackStore.record(stackId)?.pinned).toBe(false);
	});

	it('takes the identity from HEAD, not from the branch it is told', async () => {
		const { h, repo, stackId } = await setup();
		const result = checked(
			await h.engine.ensureForLane(input(repo, { branch: 'something-else' }))
		);
		expect(result.summary.stackId).toBe(stackId);
	});

	it('answers a waitMs 0 ask from its records, without running anything', async () => {
		const { h, repo } = await setup();
		const first = checked(await h.engine.ensureForLane(input(repo)));
		await h.settle();
		const calls = h.processCalls();
		const again = checked(
			await h.engine.ensureForLane(input(repo, { waitMs: 0 }))
		);
		expect(again.summary.status).toBe('ready');
		expect(again.laneEnv).toEqual(first.laneEnv);
		expect(h.processCalls()).toBe(calls);
	});

	it('answers starting past its wait, then attaches late without rejecting', async () => {
		const { h, repo, stackId } = await setup();
		const release = h.cli.hold('stack start');
		const pending = h.engine.ensureForLane(input(repo, { waitMs: 1_000 }));
		await h.cli.waitForCall('stack start');
		await h.advance(1_000);
		const result = checked(await pending);
		expect(result.summary).toMatchObject({ status: 'starting', stackId });
		expect(result.summary.jobId).toMatch(/^supabase-job-/);
		expect(result.laneEnv).toBeUndefined();
		release();
		const late = await result.lateAttach;
		expect(late?.summary.status).toBe('ready');
		expect(late?.laneEnv?.EXPO_PUBLIC_SUPABASE_URL).toMatch(
			/^http:\/\/127\.0\.0\.1:/
		);
		laneBackendSummarySchema.parse(late?.summary);
	});

	it('never waits on Metro restarts of the lanes it moves', async () => {
		const h = await createEngineHarness({ enabled: true, start: false });
		const repo = await h.repository('repo');
		const lanes: Lane[] = [
			fakeLane({ id: LANE_A, worktreePath: repo }),
			fakeLane({
				id: LANE_B,
				worktreePath: repo,
				port: 8082,
				simulatorUdid: 'BBBBBBBB-BBBB-4CCC-8DDD-EEEEEEEEEEEE',
			}),
		];
		h.lanes.lanes = lanes;
		await h.engine.start();
		await h.engine.settle();
		const stackId = await h.identity(repo);
		checked(await h.engine.ensureForLane(input(repo, { laneId: LANE_B })));
		await h.settle();
		// Stopped meanwhile; its next start moves the API port.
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
		const stack = h.cli.stacks.get(stackId);
		if (stack) stack.moveApiTo = 26_999;
		// Restarting Metro asks this service again from inside the lane's queue.
		h.lanes.restartMetroImpl = () => new Promise(() => undefined);
		const result = checked(
			await h.engine.ensureForLane(input(repo, { laneId: LANE_A }))
		);
		expect(result.summary).toMatchObject({
			status: 'ready',
			apiUrl: 'http://127.0.0.1:26999',
		});
		expect(h.lanes.metroRestarts).toEqual([
			{ laneId: LANE_B, reason: 'ports-moved' },
		]);
	});

	it("warns when the lane's Simulator last ran against another stack", async () => {
		const h = await createEngineHarness({ enabled: true, start: false });
		const first = await h.repository('repo');
		const second = await h.repository('other');
		// Both lanes run on the same Simulator, one after the other.
		h.lanes.lanes = [
			fakeLane({ id: LANE_A, worktreePath: first }),
			fakeLane({ id: LANE_B, worktreePath: second, port: 8082 }),
		];
		await h.engine.start();
		await h.engine.settle();
		const warned = async (laneId: string, worktreePath: string) => {
			const result = checked(
				await h.engine.ensureForLane(input(worktreePath, { laneId }))
			);
			await h.settle();
			expect(result.summary.status).toBe('ready');
			return result.summary.warnings.includes('previous-session-on-simulator');
		};
		expect(await warned(LANE_A, first)).toBe(false);
		expect(await warned(LANE_A, first)).toBe(false);
		expect(await warned(LANE_B, second)).toBe(true);
		expect(await warned(LANE_A, first)).toBe(true);
		expect(await warned(LANE_A, first)).toBe(false);
		// The Simulator is listed only on the stack it last ran.
		const served = async (worktreePath: string) =>
			h.engine.stackStore
				.record(await h.identity(worktreePath))
				?.servedSimulators?.map((entry) => entry.udid);
		expect(await served(first)).toEqual([
			'AAAAAAAA-BBBB-4CCC-8DDD-EEEEEEEEEEEE',
		]);
		expect(await served(second)).toEqual([]);
	});

	it('detaches idempotently, including lanes it never saw', async () => {
		const { h, repo, stackId } = await setup();
		checked(await h.engine.ensureForLane(input(repo)));
		h.engine.detachLane(LANE_A);
		h.engine.detachLane(LANE_A);
		h.engine.detachLane(LANE_B);
		await h.settle();
		expect(attached(h, stackId)).toEqual([]);
	});

	it('never rejects over a backend problem', async () => {
		const { h, repo } = await setup();
		h.lanes.lanes = null as unknown as Lane[];
		const result = checked(await h.engine.ensureForLane(input(repo)));
		expect(result.summary.status).toBe('failed');
		const missing = checked(
			await h.engine.ensureForLane(
				input('/Users/example/code/missing', { laneId: LANE_B })
			)
		);
		expect(missing.summary).toMatchObject({
			status: 'skipped',
			reason: 'no-project',
		});
	});

	it('fails a lane whose start fails, and does not hold the stack', async () => {
		const { h, repo, stackId } = await setup();
		h.cli.replyNext('stack start', {
			exitCode: 1,
			stdout: `${JSON.stringify({ _tag: 'Error', error: { code: 'ExperimentalStackStartError', message: 'database: initdb failed' } })}\n`,
			stderr: [],
		});
		const result = checked(
			await h.engine.ensureForLane(input(repo, { policy: 'required' }))
		);
		expect(result.summary).toMatchObject({
			policy: 'required',
			status: 'failed',
		});
		expect(result.laneEnv).toBeUndefined();
		expect(attached(h, stackId)).toEqual([]);
	});

	it('warns about a shadowing app dotenv in auto mode and fails required', async () => {
		const { h, repo } = await setup({
			appDotenv: 'EXPO_PUBLIC_SUPABASE_URL=https://example.com\n',
		});
		const auto = checked(await h.engine.ensureForLane(input(repo)));
		expect(auto.summary).toMatchObject({
			status: 'shadowed',
			reason: 'dotenv-shadowed',
		});
		expect(auto.summary.warnings).toContain('dotenv-shadowed');
		expect(auto.summary.reasonText).toMatch(
			/\.env:1 sets EXPO_PUBLIC_SUPABASE_URL/
		);
		expect(auto.laneEnv).toBeDefined();
		const required = checked(
			await h.engine.ensureForLane(input(repo, { policy: 'required' }))
		);
		expect(required.summary.status).toBe('shadowed');
		expect(required.laneEnv).toBeUndefined();
	});

	it("names every name the app's .env files set over the lane's, then every place, after the remedy", async () => {
		const { h, repo } = await setup({
			appDotenv: [
				'EXPO_PUBLIC_SUPABASE_URL=https://example.com',
				'EXPO_PUBLIC_SUPABASE_PUBLISHABLE_KEY=sb_publishable_hosted_example',
				'',
			].join('\n'),
		});
		// A name the app's .env.local sets as well: taking it out of .env
		// alone would only be refused again for .env.local.
		await writeFile(
			path.join(repo, '.env.local'),
			'EXPO_PUBLIC_SUPABASE_URL=https://example.com\n'
		);
		await h.engine.refreshRepositories({ fresh: true });
		const required = checked(
			await h.engine.ensureForLane(input(repo, { policy: 'required' }))
		);
		expect(required.summary).toMatchObject({
			status: 'shadowed',
			reasonText:
				"Remove EXPO_PUBLIC_SUPABASE_URL, EXPO_PUBLIC_SUPABASE_PUBLISHABLE_KEY from the app's .env files, where Expo reads them instead of the lane's values: .env:1 sets EXPO_PUBLIC_SUPABASE_URL, .env:2 sets EXPO_PUBLIC_SUPABASE_PUBLISHABLE_KEY, .env.local:1 sets EXPO_PUBLIC_SUPABASE_URL.",
		});
	});

	it('keeps the remedy of a shadowed refusal whose places pass its bound', async () => {
		const { h, repo } = await setup({
			appDotenv: `${Array.from(
				{ length: 40 },
				() => 'EXPO_PUBLIC_SUPABASE_URL=https://example.com'
			).join('\n')}\n`,
		});
		const required = checked(
			await h.engine.ensureForLane(input(repo, { policy: 'required' }))
		);
		const text = required.summary.reasonText ?? '';
		// One name in many places: the bound cuts places, never the remedy.
		expect(text).toMatch(
			/^Remove EXPO_PUBLIC_SUPABASE_URL from the app's \.env files, where Expo reads it instead of the lane's value: \.env:1 sets EXPO_PUBLIC_SUPABASE_URL, \.env:2 sets EXPO_PUBLIC_SUPABASE_URL, /
		);
		expect(Array.from(text).length).toBeLessThanOrEqual(1024);
		expect(text).not.toContain('.env:40 sets');
	});

	it('names a name whose only place the bound of a shadowed refusal cuts', async () => {
		const { h, repo } = await setup({
			appDotenv: `${Array.from(
				{ length: 40 },
				() => 'EXPO_PUBLIC_SUPABASE_URL=https://example.com'
			).join('\n')}\n`,
		});
		// A name only .env.local sets: its one place comes after every place
		// of the other name, past the bound.
		await writeFile(
			path.join(repo, '.env.local'),
			'EXPO_PUBLIC_SUPABASE_PUBLISHABLE_KEY=sb_publishable_hosted_example\n'
		);
		await h.engine.refreshRepositories({ fresh: true });
		const required = checked(
			await h.engine.ensureForLane(input(repo, { policy: 'required' }))
		);
		const text = required.summary.reasonText ?? '';
		// The bound cuts places, never a name: the refusal names both.
		expect(text).toContain('EXPO_PUBLIC_SUPABASE_PUBLISHABLE_KEY');
		expect(text).toMatch(
			/^Remove EXPO_PUBLIC_SUPABASE_URL, EXPO_PUBLIC_SUPABASE_PUBLISHABLE_KEY from the app's \.env files, where Expo reads them instead of the lane's values: \.env:1 sets EXPO_PUBLIC_SUPABASE_URL, /
		);
		expect(Array.from(text).length).toBeLessThanOrEqual(1024);
		expect(text).not.toContain('.env.local:1 sets');
	});

	it('yields a lane whose app lists a mapped name: no values, no stack start, no hold', async () => {
		const { h, repo, stackId } = await setup();
		const starts = h.cli.callsOf('stack start').length;
		for (const policy of ['auto', 'required'] as const) {
			const result = checked(
				await h.engine.ensureForLane(
					input(repo, {
						policy,
						declaredEnvNames: ['EXAMPLE_VARIANT', 'EXPO_PUBLIC_SUPABASE_URL'],
					})
				)
			);
			expect(result).toEqual({
				summary: {
					policy,
					status: 'skipped',
					reason: 'dotenv-shadowed',
					reasonText:
						policy === 'auto'
							? ".rndevtools.json lane.envNames lists EXPO_PUBLIC_SUPABASE_URL, which the local backend sets, so the lane keeps the app's value from .env.local and gets none from the backend. To use the local backend, remove it from lane.envNames and from the app's .env files."
							: ".rndevtools.json lane.envNames lists EXPO_PUBLIC_SUPABASE_URL, which the local backend sets, so a required lane gets none of its values. To keep the app's value, start the lane with backend auto or off; to use the local backend, remove it from lane.envNames and from the app's .env files.",
					appEnvNames: [],
					warnings: ['dotenv-shadowed'],
				},
			});
		}
		await h.settle();
		expect(h.cli.callsOf('stack start')).toHaveLength(starts);
		expect(attached(h, stackId)).toEqual([]);
	});

	it('answers an app with no project that lists a mapped name as it answers any app without one', async () => {
		const { h } = await setup();
		const result = checked(
			await h.engine.ensureForLane(
				input('/Users/example/code/missing', {
					laneId: LANE_B,
					declaredEnvNames: ['EXPO_PUBLIC_SUPABASE_URL'],
				})
			)
		);
		expect(result.summary).toMatchObject({
			status: 'skipped',
			reason: 'no-project',
		});
	});

	it('answers an app whose repository is off, or whose stack RN Devtools only observes, as any app without a backend here when it lists a mapped name', async () => {
		const { h, repo } = await setup();
		await h.engine.runOperation(
			supabaseOperationSchema.parse({
				actionId: 'action-off',
				kind: 'repository.set-mode',
				repositoryId: h.engine.getState().repositories[0]?.id,
				mode: 'off',
			}),
			{ actor: { kind: 'operator', senderId: 1 }, confirmed: false }
		);
		const observer = await createEngineHarness({ enabled: true, start: false });
		const observed = await observer.repository('observed', {
			config: 'project_id = "example-app"\n',
		});
		observer.lanes.lanes = [fakeLane({ id: LANE_B, worktreePath: observed })];
		await observer.engine.start();
		await observer.engine.settle();
		for (const [engine, worktreePath, laneId, reason] of [
			// Its detection is not read while it is off: no project, as for any
			// app without one.
			[h.engine, repo, LANE_A, 'no-project'],
			[observer.engine, observed, LANE_B, 'not-managed'],
		] as const) {
			const answer = checked(
				await engine.ensureForLane(
					input(worktreePath, {
						laneId,
						policy: 'required',
						declaredEnvNames: ['EXPO_PUBLIC_SUPABASE_URL'],
					})
				)
			);
			expect(answer.summary).toMatchObject({ policy: 'required', reason });
		}
	});

	it('serves a lane whose app lists only names it does not map', async () => {
		const { h, repo } = await setup();
		const result = checked(
			await h.engine.ensureForLane(
				input(repo, { declaredEnvNames: ['EXAMPLE_VARIANT'] })
			)
		);
		expect(result.summary.status).toBe('ready');
		expect(Object.keys(result.laneEnv ?? {})).toEqual([
			'EXPO_PUBLIC_SUPABASE_URL',
			'EXPO_PUBLIC_SUPABASE_PUBLISHABLE_KEY',
		]);
	});

	it('discards outdated worktree facts before releasing a newer attachment', async () => {
		const { h, repo, stackId } = await setup();
		const facts = h.engine.worktreeFacts.bind(h.engine);
		let resume: () => void = () => undefined;
		const gate = new Promise<void>((resolve) => {
			resume = resolve;
		});
		vi.spyOn(h.engine, 'worktreeFacts').mockImplementationOnce(
			async (...args) => {
				const stale = await facts(...args);
				await gate;
				return stale;
			}
		);
		const older = h.engine.ensureForLane(
			input(repo, {
				declaredEnvNames: ['EXPO_PUBLIC_SUPABASE_PUBLISHABLE_KEY'],
			})
		);
		const latest = checked(await h.engine.ensureForLane(input(repo)));
		expect(latest.summary.status).toBe('ready');
		await h.settle();
		expect(attached(h, stackId)).toEqual([LANE_A]);
		resume();
		checked(await older);
		await h.settle();
		expect(attached(h, stackId)).toEqual([LANE_A]);
	});

	it('does not reattach or start a stack after lane down during the facts lookup', async () => {
		const { h, repo } = await setup();
		const pending = h.engine.ensureForLane(input(repo));
		h.engine.detachLane(LANE_A);
		const result = checked(await pending);
		expect(result.laneEnv).toBeUndefined();
		expect(h.engine.attachment(LANE_A)).toBeUndefined();
		expect(h.cli.callsOf('stack start')).toHaveLength(0);
	});

	it('keeps the new hold when an earlier stack start is refused late', async () => {
		const { h, repo, stackId } = await setup();
		let resume: () => void = () => undefined;
		const gate = new Promise<void>((resolve) => {
			resume = resolve;
		});
		vi.spyOn(h.engine, 'ensureStack').mockImplementationOnce(async () => {
			await gate;
			return {
				kind: 'refused',
				reason: 'failed',
				agentCode: 'supabase_failed',
				message: 'Earlier start failed.',
			};
		});
		const older = checked(
			await h.engine.ensureForLane(input(repo, { waitMs: 0 }))
		);
		expect(older.summary.status).toBe('starting');
		const latest = checked(await h.engine.ensureForLane(input(repo)));
		expect(latest.summary.status).toBe('ready');
		resume();
		expect((await older.lateAttach)?.summary.status).toBe('failed');
		await h.settle();
		expect(attached(h, stackId)).toEqual([LANE_A]);
	});

	it('yields an attached lane at a later ask once its app lists a mapped name, and lets go of the stack', async () => {
		const { h, repo, stackId } = await setup();
		checked(await h.engine.ensureForLane(input(repo)));
		await h.settle();
		expect(attached(h, stackId)).toEqual([LANE_A]);
		const calls = h.processCalls();
		const again = checked(
			await h.engine.ensureForLane(
				input(repo, {
					waitMs: 0,
					declaredEnvNames: ['EXPO_PUBLIC_SUPABASE_PUBLISHABLE_KEY'],
				})
			)
		);
		expect(again.summary).toMatchObject({
			status: 'skipped',
			reason: 'dotenv-shadowed',
		});
		expect(again.laneEnv).toBeUndefined();
		expect(h.processCalls()).toBe(calls);
		await h.settle();
		expect(attached(h, stackId)).toEqual([]);
	});

	it('yields an attached lane at once when a waitMs 0 ask comes while its stack starts', async () => {
		const { h, repo, stackId } = await setup();
		const release = h.cli.hold('stack start');
		const first = h.engine.ensureForLane(input(repo, { waitMs: 1_000 }));
		await h.cli.waitForCall('stack start');
		await h.advance(1_000);
		expect(checked(await first).summary.status).toBe('starting');
		expect(h.engine.attachment(LANE_A)?.stackId).toBe(stackId);
		// As a Metro restart asks during that job, once the app lists a name.
		const again = checked(
			await h.engine.ensureForLane(
				input(repo, {
					waitMs: 0,
					declaredEnvNames: ['EXPO_PUBLIC_SUPABASE_URL'],
				})
			)
		);
		expect(again.summary).toMatchObject({
			status: 'skipped',
			reason: 'dotenv-shadowed',
		});
		expect(again.lateAttach).toBeUndefined();
		expect(again.laneEnv).toBeUndefined();
		expect(h.engine.attachment(LANE_A)).toBeUndefined();
		release();
		await h.settle();
		expect(attached(h, stackId)).toEqual([]);
	});

	it('never yields a lane at a late answer, which may be older than its latest ask', async () => {
		const { h, repo, stackId } = await setup();
		h.lanes.lanes = [
			fakeLane({ id: LANE_A, worktreePath: repo, backendPolicy: 'auto' }),
		];
		const release = h.cli.hold('stack start');
		// The app lists a name the backend does not map yet: it is served.
		const first = h.engine.ensureForLane(
			input(repo, { waitMs: 1_000, declaredEnvNames: ['EXAMPLE_API_URL'] })
		);
		await h.cli.waitForCall('stack start');
		await h.advance(1_000);
		const older = checked(await first);
		expect(older.summary.status).toBe('starting');
		// The backend comes to map that name, and the app no longer lists it.
		const mapped = await h.engine.policyStore.updatePolicy({
			appEnv: [
				...SUPABASE_APP_ENV_PRESET,
				{ name: 'EXAMPLE_API_URL', source: 'API_URL' },
			],
		});
		expect(mapped.ok).toBe(true);
		const newer = checked(
			await h.engine.ensureForLane(input(repo, { waitMs: 0 }))
		);
		expect(newer.summary.status).toBe('starting');
		const served = vi.spyOn(h.engine, 'laneServed');
		release();
		const late = await Promise.all([older.lateAttach, newer.lateAttach]);
		// Both serve: the lane service yields for its latest ask only.
		expect(late.map((answer) => answer?.summary.status)).toEqual([
			'ready',
			'ready',
		]);
		expect(served).toHaveBeenCalledTimes(1);
		await h.settle();
		expect(attached(h, stackId)).toEqual([LANE_A]);
		await offAndOn(h);
		expect(attached(h, stackId)).toEqual([LANE_A]);
	});

	it('keeps a lane it yielded to off the attachments a boot restores', async () => {
		const { h, repo, stackId } = await setup();
		h.lanes.lanes = [
			fakeLane({ id: LANE_A, worktreePath: repo, backendPolicy: 'auto' }),
		];
		checked(await h.engine.ensureForLane(input(repo)));
		await h.settle();
		checked(
			await h.engine.ensureForLane(
				input(repo, {
					waitMs: 0,
					declaredEnvNames: ['EXPO_PUBLIC_SUPABASE_URL'],
				})
			)
		);
		await h.settle();
		expect(attached(h, stackId)).toEqual([]);
		// The stack keeps running; turning local Supabase on again restores
		// attachments, but not this lane's.
		await offAndOn(h);
		expect(attached(h, stackId)).toEqual([]);
	});

	it('keeps a lane that yields while a boot lists the stacks off what that boot restores', async () => {
		const { h, repo, stackId } = await setup();
		h.lanes.lanes = [
			fakeLane({ id: LANE_A, worktreePath: repo, backendPolicy: 'auto' }),
		];
		checked(await h.engine.ensureForLane(input(repo)));
		await h.settle();
		// As after a desktop restart: the lane is attached to nothing, and its
		// restore asks while the boot is still listing the stacks.
		h.engine.detachLane(LANE_A);
		await h.engine.policyStore.setEnabled(false, h.clock.now);
		h.engine.syncActivation();
		await h.settle();
		const release = h.cli.hold('stack list');
		await h.engine.policyStore.setEnabled(true, h.clock.now);
		h.engine.syncActivation();
		await h.cli.waitForCall('stack list');
		const yielded = checked(
			await h.engine.ensureForLane(
				input(repo, {
					waitMs: 0,
					declaredEnvNames: ['EXPO_PUBLIC_SUPABASE_URL'],
				})
			)
		);
		expect(yielded.summary).toMatchObject({
			status: 'skipped',
			reason: 'dotenv-shadowed',
		});
		release();
		await h.settle();
		expect(attached(h, stackId)).toEqual([]);
	});

	it('keeps a lane whose app lists a mapped name off what a boot restores when it asks while local Supabase is off', async () => {
		const { h, repo, stackId } = await setup();
		h.lanes.lanes = [
			fakeLane({ id: LANE_A, worktreePath: repo, backendPolicy: 'auto' }),
			fakeLane({ id: LANE_B, worktreePath: repo, backendPolicy: 'auto' }),
		];
		checked(await h.engine.ensureForLane(input(repo)));
		await h.settle();
		// As after a desktop restart with local Supabase off: the lanes hold
		// nothing, and their restores ask while it is off.
		h.engine.detachLane(LANE_A);
		await h.engine.policyStore.setEnabled(false, h.clock.now);
		h.engine.syncActivation();
		await h.settle();
		// The lane whose app lists a mapped name yields, as when it is on.
		for (const [laneId, declaredEnvNames, reason] of [
			[LANE_A, ['EXPO_PUBLIC_SUPABASE_URL'], 'dotenv-shadowed'],
			[LANE_B, [], 'disabled'],
		] as const) {
			expect(
				checked(
					await h.engine.ensureForLane(
						input(repo, { laneId, waitMs: 0, declaredEnvNames })
					)
				).summary
			).toMatchObject({ status: 'skipped', reason });
		}
		await h.enable();
		expect(attached(h, stackId)).toEqual([LANE_B]);
	});

	it('yields an attached lane whose app lists a mapped name while local Supabase is off, so the lane service can take the values out of its Metro', async () => {
		const { h, repo, stackId } = await setup();
		h.lanes.lanes = [
			fakeLane({ id: LANE_A, worktreePath: repo, backendPolicy: 'auto' }),
		];
		checked(await h.engine.ensureForLane(input(repo)));
		await h.settle();
		expect(attached(h, stackId)).toEqual([LANE_A]);
		await h.engine.policyStore.setEnabled(false, h.clock.now);
		h.engine.syncActivation();
		await h.settle();
		const answer = checked(
			await h.engine.ensureForLane(
				input(repo, {
					waitMs: 0,
					declaredEnvNames: ['EXPO_PUBLIC_SUPABASE_URL'],
				})
			)
		);
		expect(answer.summary).toMatchObject({
			policy: 'auto',
			status: 'skipped',
			reason: 'dotenv-shadowed',
			appEnvNames: [],
		});
		expect(answer).not.toHaveProperty('laneEnv');
		await h.enable();
		expect(attached(h, stackId)).toEqual([]);
	});

	it('yields a lane whose app lists a mapped name before any refusal of its ask, so the lane service can take the values out of its Metro', async () => {
		const { h, repo, stackId } = await setup();
		checked(await h.engine.ensureForLane(input(repo)));
		await h.settle();
		expect(attached(h, stackId)).toEqual([LANE_A]);
		// A merge is under way, which refuses any ask that needs the stack.
		await writeFile(path.join(repo, '.git', 'MERGE_HEAD'), 'abc\n');
		for (const waitMs of [undefined, 0]) {
			const answer = checked(
				await h.engine.ensureForLane(
					input(repo, {
						...(waitMs === undefined ? {} : { waitMs }),
						declaredEnvNames: ['EXPO_PUBLIC_SUPABASE_URL'],
					})
				)
			);
			expect(answer.summary).toMatchObject({
				policy: 'auto',
				status: 'skipped',
				reason: 'dotenv-shadowed',
				appEnvNames: [],
			});
			expect(answer).not.toHaveProperty('laneEnv');
		}
		expect(attached(h, stackId)).toEqual([]);
		expect(
			checked(await h.engine.ensureForLane(input(repo))).summary
		).toMatchObject({ status: 'skipped', reason: 'git-busy' });
	});

	it('yields a lane whose app lists a mapped name before the refusal of a worktree whose HEAD it cannot read', async () => {
		const { h, repo, stackId } = await setup();
		await rm(path.join(repo, '.git', 'HEAD'));
		await mkdir(path.join(repo, '.git', 'HEAD'));
		const answer = checked(
			await h.engine.ensureForLane(
				input(repo, { declaredEnvNames: ['EXPO_PUBLIC_SUPABASE_URL'] })
			)
		);
		expect(answer.summary).toMatchObject({
			status: 'skipped',
			reason: 'dotenv-shadowed',
		});
		// Without the name, the ask is refused for its HEAD.
		expect(
			checked(await h.engine.ensureForLane(input(repo))).summary
		).toMatchObject({ reason: 'failed' });
		expect(attached(h, stackId)).toEqual([]);
	});

	it('tells a lane that yields while local Supabase is off that the local backend needs it on, and keeps the lane off what a boot restores', async () => {
		const { h, repo, stackId } = await setup();
		h.lanes.lanes = [
			fakeLane({ id: LANE_A, worktreePath: repo, backendPolicy: 'required' }),
		];
		checked(await h.engine.ensureForLane(input(repo, { policy: 'required' })));
		await h.settle();
		// As after a desktop restart with local Supabase off: the lane holds
		// nothing, and its restore asks while it is off.
		h.engine.detachLane(LANE_A);
		await h.engine.policyStore.setEnabled(false, h.clock.now);
		h.engine.syncActivation();
		await h.settle();
		for (const policy of ['required', 'auto'] as const) {
			const answer = checked(
				await h.engine.ensureForLane(
					input(repo, {
						policy,
						waitMs: 0,
						declaredEnvNames: ['EXPO_PUBLIC_SUPABASE_URL'],
					})
				)
			);
			expect(answer.summary).toMatchObject({
				policy,
				status: 'skipped',
				reason: 'dotenv-shadowed',
			});
			// Removing the name is not enough while local Supabase is off.
			expect(answer.summary.reasonText).toContain(
				"o use the local backend, turn local Supabase on in RN Devtools and remove it from lane.envNames and from the app's .env files."
			);
		}
		await h.enable();
		expect(attached(h, stackId)).toEqual([]);
	});

	it('tells a lane that yields as local Supabase is turned off during its ask that the local backend needs it on', async () => {
		const { h, repo } = await setup();
		// Turned off while the ask reads the worktree, after it found it on.
		const facts = h.engine.worktreeFacts.bind(h.engine);
		vi.spyOn(h.engine, 'worktreeFacts').mockImplementation(async (...args) => {
			const read = await facts(...args);
			await h.engine.policyStore.setEnabled(false, h.clock.now);
			h.engine.syncActivation();
			return read;
		});
		const answer = checked(
			await h.engine.ensureForLane(
				input(repo, {
					policy: 'required',
					declaredEnvNames: ['EXPO_PUBLIC_SUPABASE_URL'],
				})
			)
		);
		expect(answer.summary).toMatchObject({
			policy: 'required',
			status: 'skipped',
			reason: 'dotenv-shadowed',
		});
		expect(answer.summary.reasonText).toContain(
			"o use the local backend, turn local Supabase on in RN Devtools and remove it from lane.envNames and from the app's .env files."
		);
	});

	it('lets go of a lane the lane service yields, until an ensure serves it again', async () => {
		const { h, repo, stackId } = await setup();
		h.lanes.lanes = [
			fakeLane({ id: LANE_A, worktreePath: repo, backendPolicy: 'auto' }),
		];
		checked(await h.engine.ensureForLane(input(repo)));
		await h.settle();
		h.engine.yieldLane(LANE_A);
		await h.settle();
		expect(attached(h, stackId)).toEqual([]);
		await offAndOn(h);
		expect(attached(h, stackId)).toEqual([]);
		// A refused ensure detaches a lane that still runs: its yield stays.
		h.engine.detachLane(LANE_A);
		await offAndOn(h);
		expect(attached(h, stackId)).toEqual([]);
		// The app no longer lists a mapped name: the next ensure serves it,
		// and a boot restores it as any other lane.
		checked(await h.engine.ensureForLane(input(repo, { waitMs: 0 })));
		await h.settle();
		expect(attached(h, stackId)).toEqual([LANE_A]);
		h.engine.detachLane(LANE_A);
		await offAndOn(h);
		expect(attached(h, stackId)).toEqual([LANE_A]);
	});

	it('makes no call for a lane whose backend is off', async () => {
		const { h, repo } = await setup();
		const calls = h.processCalls();
		const result = checked(
			await h.engine.ensureForLane(input(repo, { policy: 'off' }))
		);
		expect(result.summary).toMatchObject({ status: 'skipped', reason: 'off' });
		expect(h.processCalls()).toBe(calls);
	});
});
