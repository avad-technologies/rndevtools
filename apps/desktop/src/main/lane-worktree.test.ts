import { execFileSync } from 'node:child_process';
import {
	chmod,
	mkdir,
	mkdtemp,
	rm,
	symlink,
	writeFile,
} from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { laneSchema } from '../shared/lane-protocol';
import {
	createWorktreeInspector,
	parseWorktreeList,
	readExpoIdentity,
	readWorktreeLaneConfig,
} from './lane-worktree';
import {
	SimulatorCommandError,
	type SimulatorCommandResult,
} from './simulator-command-runner';

describe('worktree inspector', () => {
	const WORKTREES = Array.from({ length: 10 }, (_, index) => ({
		path: index === 0 ? '/Users/dev/app' : `/Users/dev/app-${index}`,
		branch: index === 0 ? 'main' : `feature-${index}`,
	}));
	const LIST = WORKTREES.map(
		(worktree) =>
			`worktree ${worktree.path}\nHEAD ${'0'.repeat(40)}\nbranch refs/heads/${worktree.branch}\n`
	).join('\n');

	/** git through a fake runner: `status` answers per worktree path. */
	function inspector(status: (cwd: string) => Promise<SimulatorCommandResult>) {
		let running = 0;
		const calls = { statuses: [] as string[][], mostAtOnce: 0 };
		const worktrees = createWorktreeInspector({
			runCommand: async (_executable, args) => {
				const cwd = args[1] as string;
				if (args.includes('worktree')) {
					return { stdout: LIST, stderr: '', exitCode: 0 };
				}
				calls.statuses.push([...args]);
				running += 1;
				calls.mostAtOnce = Math.max(calls.mostAtOnce, running);
				try {
					await new Promise((resolve) => setTimeout(resolve, 5));
					return await status(cwd);
				} finally {
					running -= 1;
				}
			},
		});
		return {
			worktrees,
			calls,
		};
	}

	it('asks git status without optional locks, a few worktrees at a time', async () => {
		const { worktrees, calls } = inspector(async (cwd) => ({
			stdout: cwd.endsWith('-3') ? ' M App.tsx\n' : '',
			stderr: '',
			exitCode: 0,
		}));
		const listed = await worktrees.listWorktrees('/Users/dev/app');
		expect(calls.statuses).toEqual([]);
		const dirty = await worktrees.readDirty(
			listed.map((worktree) => worktree.path)
		);
		expect([...dirty.values()]).toEqual(
			WORKTREES.map((worktree) => worktree.path.endsWith('-3'))
		);
		expect(calls.statuses[0]).toEqual([
			'-C',
			'/Users/dev/app',
			'--no-optional-locks',
			'status',
			'--porcelain',
			'--untracked-files=no',
		]);
		expect(calls.statuses).toHaveLength(WORKTREES.length);
		expect(calls.mostAtOnce).toBeLessThanOrEqual(4);
	});

	it('reads a status too long to hold as dirty, and one that cannot run as clean', async () => {
		const { worktrees } = inspector(async (cwd) => {
			if (cwd.endsWith('-1')) {
				throw new SimulatorCommandError('git exceeded its output limit.', {
					kind: 'output-limit',
				});
			}
			if (cwd.endsWith('-2')) {
				throw new SimulatorCommandError('git timed out.', { kind: 'timeout' });
			}
			return { stdout: '', stderr: '', exitCode: 0 };
		});
		const dirty = await worktrees.readDirty([
			'/Users/dev/app-1',
			'/Users/dev/app-2',
		]);
		expect(dirty.get('/Users/dev/app-1')).toBe(true);
		expect(dirty.get('/Users/dev/app-2')).toBe(false);
	});

	it('lists no worktrees, and no git failure, for a repository deleted since it was recorded', async () => {
		const root = await mkdtemp(path.join(os.tmpdir(), 'rndevtools-worktree-'));
		try {
			// git -C on a directory that is gone exits 128, as it does for a
			// directory that is no repository.
			const failure = new SimulatorCommandError(
				'git failed with exit code 128.',
				{ kind: 'failed', exitCode: 128 }
			);
			const worktrees = createWorktreeInspector({
				runCommand: async () => {
					throw failure;
				},
			});
			await expect(
				worktrees.listWorktrees(path.join(root, 'deleted-checkout'))
			).resolves.toEqual([]);
			// A directory that is still there keeps its git failure.
			await expect(worktrees.listWorktrees(root)).rejects.toBe(failure);
		} finally {
			await rm(root, { recursive: true, force: true });
		}
	});
});

describe('parseWorktreeList', () => {
	it('parses porcelain output into checkouts with branch names', () => {
		const output = [
			'worktree /Users/dev/app',
			'HEAD 0123456789abcdef0123456789abcdef01234567',
			'branch refs/heads/main',
			'',
			'worktree /Users/dev/app-feature-a',
			'HEAD 89abcdef0123456789abcdef0123456789abcdef',
			'branch refs/heads/feature/a',
			'',
			'worktree /Users/dev/app-detached',
			'HEAD 89abcdef0123456789abcdef0123456789abcdef',
			'detached',
			'',
		].join('\n');
		expect(parseWorktreeList(output, '/Users/dev/app')).toEqual([
			{
				path: '/Users/dev/app',
				branch: 'main',
				repositoryRoot: '/Users/dev/app',
			},
			{
				path: '/Users/dev/app-feature-a',
				branch: 'feature/a',
				repositoryRoot: '/Users/dev/app',
			},
			{
				path: '/Users/dev/app-detached',
				branch: 'detached',
				repositoryRoot: '/Users/dev/app',
			},
		]);
	});

	it('tolerates output without a trailing blank line', () => {
		expect(
			parseWorktreeList(
				'worktree /Users/dev/app\nbranch refs/heads/main',
				'/Users/dev/app'
			)
		).toHaveLength(1);
	});
});

describe('readExpoIdentity', () => {
	let root: string;

	beforeEach(async () => {
		root = await mkdtemp(path.join(os.tmpdir(), 'rndevtools-worktree-'));
	});

	afterEach(async () => {
		await rm(root, { recursive: true, force: true });
	});

	it('reads scheme and bundle identifier from app.json', async () => {
		await writeFile(
			path.join(root, 'app.json'),
			JSON.stringify({
				expo: {
					slug: 'example',
					scheme: 'exampleapp',
					ios: { bundleIdentifier: 'com.example.app' },
				},
			})
		);
		expect(await readExpoIdentity(root)).toEqual({
			scheme: 'exampleapp',
			bundleIdentifier: 'com.example.app',
		});
	});

	it('prefers app.config.json and reads an iOS scheme without requiring a slug', async () => {
		await writeFile(
			path.join(root, 'app.json'),
			JSON.stringify({ expo: { slug: 'example', scheme: 'exampleapp' } })
		);
		const ios = {
			scheme: 'exampleappdev',
			bundleIdentifier: 'com.example.app.dev',
		};
		await writeFile(
			path.join(root, 'app.config.json'),
			JSON.stringify({ expo: { ios } })
		);
		expect(await readExpoIdentity(root)).toEqual(ios);
	});

	it('uses the app’s lane-specific iOS dev client and variable names', async () => {
		await writeFile(
			path.join(root, 'app.json'),
			JSON.stringify({
				expo: {
					slug: 'example',
					scheme: 'exampleapp',
					ios: { bundleIdentifier: 'com.example.app' },
				},
			})
		);
		await writeFile(
			path.join(root, '.rndevtools.json'),
			JSON.stringify({
				lane: {
					envNames: ['EXAMPLE_VARIANT', 'EXPO_PUBLIC_API_URL'],
					ios: {
						scheme: 'exampleappdev',
						bundleIdentifier: 'com.example.app.dev',
					},
				},
			})
		);
		expect(await readExpoIdentity(root)).toEqual({
			scheme: 'exampleappdev',
			bundleIdentifier: 'com.example.app.dev',
		});
		expect((await readWorktreeLaneConfig(root)).envNames).toEqual([
			'EXAMPLE_VARIANT',
			'EXPO_PUBLIC_API_URL',
		]);
	});

	it("keeps app.json's identity when the lane config only lists variable names", async () => {
		await writeFile(
			path.join(root, 'app.json'),
			JSON.stringify({
				expo: {
					slug: 'example',
					scheme: 'exampleapp',
					ios: { bundleIdentifier: 'com.example.app' },
				},
			})
		);
		await writeFile(
			path.join(root, '.rndevtools.json'),
			JSON.stringify({ lane: { envNames: ['EXAMPLE_VARIANT'] } })
		);
		expect(await readExpoIdentity(root)).toEqual({
			scheme: 'exampleapp',
			bundleIdentifier: 'com.example.app',
		});
	});

	it('reports an incomplete lane identity before falling back to the static app', async () => {
		await writeFile(
			path.join(root, '.rndevtools.json'),
			JSON.stringify({ lane: { ios: { scheme: 'exampleappdev' } } })
		);
		await expect(readExpoIdentity(root)).rejects.toThrow(
			'Invalid .rndevtools.json'
		);
	});

	it('falls back to exp+slug when no scheme is declared and takes the first of several', async () => {
		await writeFile(
			path.join(root, 'app.json'),
			JSON.stringify({ expo: { slug: 'example' } })
		);
		expect(await readExpoIdentity(root)).toEqual({ scheme: 'exp+example' });
		await writeFile(
			path.join(root, 'app.json'),
			JSON.stringify({ expo: { slug: 'example', scheme: ['one', 'two'] } })
		);
		expect((await readExpoIdentity(root)).scheme).toBe('one');
	});

	it('derives the dev client scheme from the slug the way Expo does', async () => {
		const scheme = async (expo: Record<string, unknown>) => {
			await writeFile(path.join(root, 'app.json'), JSON.stringify({ expo }));
			return (await readExpoIdentity(root)).scheme;
		};
		// expo-dev-client's getDefaultScheme: drop what a URI scheme cannot
		// hold, lowercase, prefix exp+. That is the scheme the dev client has.
		expect(await scheme({ slug: 'my_app' })).toBe('exp+myapp');
		expect(await scheme({ slug: 'My App (Beta)' })).toBe('exp+myappbeta');
		expect(await scheme({ slug: 'example.app-2' })).toBe('exp+example.app-2');
		// Nothing URL-friendly left: Expo registers no default scheme either.
		expect(await scheme({ slug: '___' })).toBeUndefined();
		// A declared scheme the lane record cannot hold yields to a valid one.
		expect(await scheme({ slug: 'my_app', scheme: 'my_app' })).toBe(
			'exp+myapp'
		);
		expect(
			await scheme({ slug: 'demo', scheme: ['bad_one', 'good-one'] })
		).toBe('good-one');
		// Too long for a lane scheme: left out instead of failing the start.
		expect(await scheme({ slug: 'a'.repeat(60) })).toBe(
			`exp+${'a'.repeat(60)}`
		);
		expect(await scheme({ slug: 'a'.repeat(61) })).toBeUndefined();
	});

	it('returns nothing for a worktree without static Expo config', async () => {
		expect(await readExpoIdentity(root)).toEqual({});
		await writeFile(path.join(root, 'app.json'), '{ not json');
		expect(await readExpoIdentity(root)).toEqual({});
	});
});

describe('readWorktreeLaneConfig', () => {
	let root: string;

	beforeEach(async () => {
		root = await mkdtemp(path.join(os.tmpdir(), 'rndevtools-lane-config-'));
	});

	afterEach(async () => {
		await rm(root, { recursive: true, force: true });
	});

	const declare = (lane: unknown) =>
		writeFile(path.join(root, '.rndevtools.json'), JSON.stringify({ lane }));

	it('takes the bundle identifiers a lane record takes, and only those', async () => {
		const record = laneSchema.shape.bundleIdentifier;
		for (const bundleIdentifier of [
			'com.example.app.development',
			'ExampleApp',
			`a${'b'.repeat(254)}`,
		]) {
			await declare({ ios: { scheme: 'exampleapp', bundleIdentifier } });
			expect((await readWorktreeLaneConfig(root)).ios?.bundleIdentifier).toBe(
				bundleIdentifier
			);
			expect(record.safeParse(bundleIdentifier).success).toBe(true);
		}
		// Refused here as a lane record refuses them, before anything boots.
		for (const bundleIdentifier of [
			'-example.app',
			`a.${'b'.repeat(254)}`,
			'.example.app',
			'com.example app',
			'',
		]) {
			await declare({ ios: { scheme: 'exampleapp', bundleIdentifier } });
			await expect(readWorktreeLaneConfig(root)).rejects.toThrow(
				'Invalid .rndevtools.json'
			);
			expect(record.safeParse(bundleIdentifier).success).toBe(false);
		}
	});

	it('says a symlinked file is refused, not missing', async () => {
		const elsewhere = path.join(root, 'shared.json');
		await writeFile(
			elsewhere,
			JSON.stringify({ lane: { envNames: ['EXAMPLE_VARIANT'] } })
		);
		await symlink(elsewhere, path.join(root, '.rndevtools.json'));
		await expect(readWorktreeLaneConfig(root)).rejects.toThrow(
			"The app worktree's .rndevtools.json is a symlink. RN Devtools reads only a regular file there."
		);
	});

	it.skipIf(process.getuid?.() === 0)(
		'names the error code of a .rndevtools.json it cannot read',
		async () => {
			const config = path.join(root, '.rndevtools.json');
			await writeFile(config, JSON.stringify({ lane: {} }));
			await chmod(config, 0o000);
			try {
				await expect(readWorktreeLaneConfig(root)).rejects.toThrow(
					"The app worktree's .rndevtools.json could not be read (EACCES)."
				);
			} finally {
				await chmod(config, 0o600);
			}
		}
	);

	it('names no code but an errno code when it cannot read .rndevtools.json', async () => {
		// A NUL in the path fails the open with ERR_INVALID_ARG_VALUE.
		await expect(
			readWorktreeLaneConfig(path.join(root, 'app\u0000name'))
		).rejects.toThrow(
			new Error("The app worktree's .rndevtools.json could not be read.")
		);
	});

	it.each([
		['a lowercase name', { lane: { envNames: ['example_variant'] } }],
		[
			'a name over 64 characters',
			{ lane: { envNames: [`A${'B'.repeat(64)}`] } },
		],
		['an empty name list', { lane: { envNames: [] } }],
		[
			'33 names',
			{
				lane: {
					envNames: Array.from(
						{ length: 33 },
						(_, index) => `EXAMPLE_${index}`
					),
				},
			},
		],
		[
			'an unknown root key',
			{ $schema: 'https://example.com/schema.json', lane: {} },
		],
		[
			'an unknown lane key',
			{ lane: { envNames: ['EXAMPLE_VARIANT'], extra: 1 } },
		],
		[
			'an unknown ios key',
			{
				lane: {
					ios: {
						scheme: 'exampleapp',
						bundleIdentifier: 'com.example.app',
						team: 'EXAMPLE',
					},
				},
			},
		],
		[
			'a scheme a lane cannot hold',
			{
				lane: {
					ios: { scheme: 'example app', bundleIdentifier: 'com.example.app' },
				},
			},
		],
		['no lane', {}],
	])('refuses a config with %s', async (_kind, config) => {
		await writeFile(
			path.join(root, '.rndevtools.json'),
			JSON.stringify(config)
		);
		await expect(readWorktreeLaneConfig(root)).rejects.toThrow(
			'Invalid .rndevtools.json. Check lane.envNames and the lane.ios scheme and bundle identifier.'
		);
	});

	it('refuses a config that is not JSON, without quoting it', async () => {
		await writeFile(
			path.join(root, '.rndevtools.json'),
			'{ "lane": { "envNames": ["EXAMPLE_VARIANT"], example-unquoted'
		);
		const error = await readWorktreeLaneConfig(root).then(
			() => undefined,
			(caught: unknown) => caught as Error
		);
		expect(error?.message).toBe(
			'Invalid .rndevtools.json. Check lane.envNames and the lane.ios scheme and bundle identifier.'
		);
		expect(String(error?.stack)).not.toContain('example-unquoted');
	});

	it('takes 32 names and an empty lane', async () => {
		const envNames = Array.from(
			{ length: 32 },
			(_, index) => `EXAMPLE_${index}`
		);
		await declare({ envNames });
		expect((await readWorktreeLaneConfig(root)).envNames).toEqual(envNames);
		await declare({});
		expect(await readWorktreeLaneConfig(root)).toEqual({});
	});

	it.each([
		[
			'a symlink out of the worktree',
			"The app worktree's .rndevtools.json is a symlink. RN Devtools reads only a regular file there.",
		],
		[
			'a FIFO',
			"The app worktree's .rndevtools.json is not a regular file. RN Devtools reads only a regular file there.",
		],
		[
			'a directory',
			"The app worktree's .rndevtools.json is not a regular file. RN Devtools reads only a regular file there.",
		],
		[
			'over 16 KiB',
			"The app worktree's .rndevtools.json is larger than 16 KiB. RN Devtools reads at most 16 KiB there.",
		],
	] as const)(
		'refuses a .rndevtools.json that is %s',
		async (kind, message) => {
			const config = path.join(root, '.rndevtools.json');
			const text = JSON.stringify({ lane: { envNames: ['EXAMPLE_VARIANT'] } });
			const outside = await mkdtemp(
				path.join(os.tmpdir(), 'rndevtools-outside-')
			);
			try {
				if (kind === 'a symlink out of the worktree') {
					await writeFile(path.join(outside, 'lane.json'), text);
					await symlink(path.join(outside, 'lane.json'), config);
				} else if (kind === 'a FIFO') {
					execFileSync('/usr/bin/mkfifo', [config]);
				} else if (kind === 'a directory') {
					await mkdir(config);
				} else {
					await writeFile(config, `${text}${' '.repeat(16 * 1024)}`);
				}
				await expect(readWorktreeLaneConfig(root)).rejects.toThrow(message);
				// The identity reader refuses it too, instead of falling back.
				await expect(readExpoIdentity(root)).rejects.toThrow(message);
			} finally {
				await rm(outside, { recursive: true, force: true });
			}
		}
	);

	it('reads a .rndevtools.json of exactly 16 KiB', async () => {
		const text = JSON.stringify({ lane: { envNames: ['EXAMPLE_VARIANT'] } });
		await writeFile(
			path.join(root, '.rndevtools.json'),
			`${text}${' '.repeat(16 * 1024 - text.length)}`
		);
		expect((await readWorktreeLaneConfig(root)).envNames).toEqual([
			'EXAMPLE_VARIANT',
		]);
	});

	it('reads a file an editor saved with a byte order mark', async () => {
		await writeFile(
			path.join(root, '.rndevtools.json'),
			`\uFEFF${JSON.stringify({ lane: { envNames: ['EXAMPLE_VARIANT'] } })}`
		);
		expect((await readWorktreeLaneConfig(root)).envNames).toEqual([
			'EXAMPLE_VARIANT',
		]);
	});
});
