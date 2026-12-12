import {
	type ChildProcess,
	execFileSync,
	type SpawnOptions,
	spawn,
} from 'node:child_process';
import { once } from 'node:events';
import { existsSync, realpathSync, statSync } from 'node:fs';
import {
	chmod,
	mkdir,
	mkdtemp,
	rename,
	rm,
	symlink,
	writeFile,
} from 'node:fs/promises';
import { type AddressInfo, createServer } from 'node:net';
import os from 'node:os';
import path from 'node:path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import {
	createMetroSupervisor,
	isLaneMetroCommand,
	laneEnvProblem,
	NotLaneMetroError,
} from './lane-metro';
import type { ToolPathResolver } from './lane-tool-path';
import {
	runSimulatorCommand,
	SimulatorCommandError,
	type SimulatorCommandOptions,
	type SimulatorCommandResult,
} from './simulator-command-runner';

/** A child that spawned: it reports 'spawn' on a later tick, as Node does. */
function runningChild(pid: number) {
	return {
		pid,
		unref: () => undefined,
		once: (_event: 'spawn', listener: () => void) => {
			queueMicrotask(listener);
		},
		on: () => undefined,
	};
}

/** Leaves PATH as the desktop inherited it, as a terminal-started desktop would. */
const inheritedToolPath: ToolPathResolver = async (inherited) => inherited;

describe('isLaneMetroCommand', () => {
	it('recognises the Metro a lane started by its --port argument, wherever the binary lives', () => {
		expect(
			isLaneMetroCommand(
				'node /Users/dev/app/node_modules/.bin/expo start --dev-client --localhost --port 8100 --max-workers 2',
				8_100
			)
		).toBe(true);
		// pnpm hoists the binary to the workspace root; the cwd is not on the command line.
		expect(
			isLaneMetroCommand(
				'node /Users/dev/monorepo/node_modules/.bin/expo start --dev-client --localhost --port 8100 --max-workers 2',
				8_100
			)
		).toBe(true);
		expect(isLaneMetroCommand('node expo start --port=8100', 8_100)).toBe(true);
		expect(
			isLaneMetroCommand(
				'node /Users/dev/Example App/node_modules/expo/bin/cli start --port 8100',
				8_100
			)
		).toBe(true);
		expect(isLaneMetroCommand('node metro serve --port 8100', 8_100)).toBe(
			true
		);
	});

	it("refuses a reused PID that is not this lane's Metro", () => {
		expect(isLaneMetroCommand('node expo start --port 8101', 8_100)).toBe(
			false
		);
		expect(isLaneMetroCommand('node expo start --port 81000', 8_100)).toBe(
			false
		);
		expect(isLaneMetroCommand('/usr/bin/ssh -p 8100 host', 8_100)).toBe(false);
		expect(isLaneMetroCommand('postgres --port 8100', 8_100)).toBe(false);
		expect(isLaneMetroCommand('', 8_100)).toBe(false);
	});
});

describe('Metro launch', () => {
	let root: string;
	let nodeBin: string;

	beforeEach(async () => {
		root = await mkdtemp(path.join(os.tmpdir(), 'rndevtools-metro-'));
		await mkdir(path.join(root, 'node_modules', '.bin'), { recursive: true });
		await writeFile(path.join(root, 'node_modules', '.bin', 'expo'), '', {
			mode: 0o755,
		});
		nodeBin = path.join(root, 'tools');
		await mkdir(nodeBin);
		await writeFile(path.join(nodeBin, 'node'), '#!/bin/sh\n', { mode: 0o755 });
	});

	afterEach(async () => {
		await rm(root, { recursive: true, force: true });
	});

	function supervisor(
		environment: NodeJS.ProcessEnv,
		toolPath: ToolPathResolver = inheritedToolPath
	) {
		const spawned: Array<{
			command: string;
			args: readonly string[];
			options: SpawnOptions;
		}> = [];
		const metro = createMetroSupervisor({
			environment,
			toolPath,
			spawnProcess: (command, args, options) => {
				spawned.push({ command, args, options });
				return runningChild(4_242);
			},
		});
		return { metro, spawned };
	}

	function launch(
		metro: ReturnType<typeof supervisor>['metro'],
		extra: {
			metroEnv?: Record<string, string>;
			laneEnv?: Record<string, string>;
		} = {}
	) {
		return metro.start({
			worktreePath: root,
			port: 8_100,
			logPath: path.join(root, 'lane.log'),
			maxWorkers: 2,
			...extra,
		});
	}

	async function declareProjectEnv(envNames: readonly string[]) {
		await writeFile(
			path.join(root, '.rndevtools.json'),
			JSON.stringify({ lane: { envNames } })
		);
	}

	it('keeps the Android alias in the emulator manifest and Metro on localhost', async () => {
		const { metro, spawned } = supervisor({ PATH: nodeBin });
		await metro.start({
			worktreePath: root,
			port: 8402,
			logPath: path.join(root, 'android.log'),
			androidEmulator: true,
		});
		await launch(metro);
		expect(spawned[0]?.args).toContain('--localhost');
		expect(spawned[0]?.options.env?.EXPO_PACKAGER_PROXY_URL).toBe(
			'http://10.0.2.2:8402'
		);
		expect(spawned[1]?.options.env).not.toHaveProperty(
			'EXPO_PACKAGER_PROXY_URL'
		);
	});

	it('loads only declared app variables, beside the names the environment and the backend own', async () => {
		await declareProjectEnv(['EXAMPLE_VARIANT', 'EXPO_PUBLIC_API_URL']);
		await writeFile(
			path.join(root, '.env.local'),
			[
				'EXAMPLE_VARIANT=development',
				'EXPO_PUBLIC_API_URL=https://preview.example.com',
				'EXAMPLE_AUTH_TOKEN=upload-credential',
				'EXPO_PUBLIC_UNDECLARED=ignored',
			].join('\n')
		);
		const { metro, spawned } = supervisor({
			PATH: nodeBin,
			EXAMPLE_VARIANT: 'production',
			EXPO_PUBLIC_UNDECLARED: 'inherited',
			EXAMPLE_AUTH_TOKEN: 'inherited-upload-credential',
			EXAMPLE_SERVICE_ROLE_KEY: 'inherited-server-credential',
		});
		await launch(metro, {
			metroEnv: { EXPO_PUBLIC_FLAVOR: 'pinned' },
			laneEnv: { EXPO_PUBLIC_SUPABASE_URL: 'http://127.0.0.1:54321' },
		});
		const env = spawned[0]?.options.env;
		// The worktree's own file wins over what the desktop inherited; a name
		// is the app's, the environment's or the backend's, never two of them.
		expect(env).toMatchObject({
			EXAMPLE_VARIANT: 'development',
			EXPO_PUBLIC_API_URL: 'https://preview.example.com',
			EXPO_PUBLIC_FLAVOR: 'pinned',
			EXPO_PUBLIC_SUPABASE_URL: 'http://127.0.0.1:54321',
			EXPO_NO_DOTENV: '1',
		});
		expect(env).not.toHaveProperty('EXAMPLE_AUTH_TOKEN');
		expect(env).not.toHaveProperty('EXAMPLE_SERVICE_ROLE_KEY');
		expect(env).not.toHaveProperty('EXPO_PUBLIC_UNDECLARED');
	});

	it('reads a UTF-8 BOM and refuses truncated values without quoting them', async () => {
		await declareProjectEnv(['EXAMPLE_VARIANT']);
		const file = path.join(root, '.env.local');
		const { metro, spawned } = supervisor({ PATH: nodeBin });
		await writeFile(file, '\uFEFFEXAMPLE_VARIANT=development');
		await launch(metro);
		expect(spawned[0]?.options.env?.EXAMPLE_VARIANT).toBe('development');
		await writeFile(file, 'EXAMPLE_VARIANT=private\0suffix');
		await expect(metro.checkStart({ worktreePath: root })).rejects.toThrow(
			"The app's .env.local contains a control character. Use a plain text file."
		);
	});

	it.each([
		'NODE_OPTIONS',
		'PATH',
		'RNDEVTOOLS_AGENT_SESSION_ID',
		'OPENSSL_CONF',
		'EXPO_PACKAGER_PROXY_URL',
		'REACT_NATIVE_PACKAGER_HOSTNAME',
	])(
		'refuses the process control variable %s in declared project settings',
		async (name) => {
			await declareProjectEnv([name]);
			await writeFile(path.join(root, '.env.local'), `${name}=value\n`);
			const { metro, spawned } = supervisor({ PATH: nodeBin });
			await expect(launch(metro)).rejects.toThrow(
				`.rndevtools.json lane.envNames lists ${name}, which`
			);
			expect(spawned).toHaveLength(0);
		}
	);

	it("refuses a declared name the lane's environment sets in metroEnv", async () => {
		await declareProjectEnv(['EXPO_PUBLIC_FLAVOR']);
		await writeFile(
			path.join(root, '.env.local'),
			'EXPO_PUBLIC_FLAVOR=worktree\n'
		);
		const { metro, spawned } = supervisor({ PATH: nodeBin });
		const metroEnv = { EXPO_PUBLIC_FLAVOR: 'pinned' };
		const refusal =
			".rndevtools.json lane.envNames lists EXPO_PUBLIC_FLAVOR, which the lane's environment sets in metroEnv. Remove it from lane.envNames.";
		await expect(
			metro.checkStart({ worktreePath: root, metroEnv })
		).rejects.toThrow(refusal);
		await expect(launch(metro, { metroEnv })).rejects.toThrow(refusal);
		expect(spawned).toEqual([]);
	});

	it('refuses a declared name the local backend sets, named before boot or given at the spawn', async () => {
		await declareProjectEnv([
			'EXPO_PUBLIC_SUPABASE_URL',
			'EXPO_PUBLIC_SUPABASE_PUBLISHABLE_KEY',
		]);
		const { metro, spawned } = supervisor({ PATH: nodeBin });
		const refusal =
			".rndevtools.json lane.envNames lists EXPO_PUBLIC_SUPABASE_URL, which the local backend sets when it serves a lane. To use the local backend, remove it from lane.envNames and from the app's .env files; to keep the app's value, start the lane with backend auto or off.";
		// Before boot, with no .env.local yet: the backend owns the name, so
		// the file is not asked for it.
		await expect(
			metro.checkStart({
				worktreePath: root,
				backendEnvNames: ['EXPO_PUBLIC_SUPABASE_URL'],
			})
		).rejects.toThrow(refusal);
		// Every name the backend sets, in one refusal.
		await expect(
			metro.checkStart({
				worktreePath: root,
				backendEnvNames: [
					'EXPO_PUBLIC_SUPABASE_PUBLISHABLE_KEY',
					'EXPO_PUBLIC_SUPABASE_URL',
				],
			})
		).rejects.toThrow(
			".rndevtools.json lane.envNames lists EXPO_PUBLIC_SUPABASE_URL, EXPO_PUBLIC_SUPABASE_PUBLISHABLE_KEY, which the local backend sets when it serves a lane. To use the local backend, remove them from lane.envNames and from the app's .env files; to keep the app's values, start the lane with backend auto or off."
		);
		await writeFile(
			path.join(root, '.env.local'),
			[
				'EXPO_PUBLIC_SUPABASE_URL=https://example.supabase.co',
				'EXPO_PUBLIC_SUPABASE_PUBLISHABLE_KEY=sb_publishable_hosted_example',
			].join('\n')
		);
		// At the spawn, the values the backend gave this Metro say so.
		await expect(
			launch(metro, {
				laneEnv: { EXPO_PUBLIC_SUPABASE_URL: 'http://127.0.0.1:54321' },
			})
		).rejects.toThrow(refusal);
		expect(spawned).toEqual([]);
		// Without the backend, the app's own values load.
		await launch(metro);
		expect(spawned[0]?.options.env).toMatchObject({
			EXPO_PUBLIC_SUPABASE_URL: 'https://example.supabase.co',
			EXPO_PUBLIC_SUPABASE_PUBLISHABLE_KEY: 'sb_publishable_hosted_example',
		});
	});

	it('reads a name lane.envNames lists twice as one name', async () => {
		await declareProjectEnv([
			'EXPO_PUBLIC_SUPABASE_URL',
			'EXAMPLE_VARIANT',
			'EXPO_PUBLIC_SUPABASE_URL',
		]);
		const { metro } = supervisor({ PATH: nodeBin });
		await expect(
			metro.checkStart({
				worktreePath: root,
				backendEnvNames: ['EXPO_PUBLIC_SUPABASE_URL'],
			})
		).rejects.toThrow(
			".rndevtools.json lane.envNames lists EXPO_PUBLIC_SUPABASE_URL, which the local backend sets when it serves a lane. To use the local backend, remove it from lane.envNames and from the app's .env files; to keep the app's value, start the lane with backend auto or off."
		);
	});

	it('refuses a name no lane may list before the names the local backend sets', async () => {
		// The backend's refusal offers backend auto or off, which would only
		// meet this one.
		await declareProjectEnv(['EXPO_PUBLIC_SUPABASE_URL', 'EXAMPLE_AUTH_TOKEN']);
		const { metro } = supervisor({ PATH: nodeBin });
		await expect(
			metro.checkStart({
				worktreePath: root,
				backendEnvNames: ['EXPO_PUBLIC_SUPABASE_URL'],
			})
		).rejects.toThrow(
			'.rndevtools.json lane.envNames lists EXAMPLE_AUTH_TOKEN, which names a credential, and credentials never reach Metro. Remove it from lane.envNames.'
		);
	});

	it('preflights a missing dotenv file or declared variable before spawning', async () => {
		await declareProjectEnv(['EXAMPLE_VARIANT']);
		const { metro, spawned } = supervisor({ PATH: nodeBin });
		const refusal = () =>
			metro.checkStart({ worktreePath: root }).then(
				() => undefined,
				(caught: unknown) => (caught as Error).message
			);
		expect(await refusal()).toBe(
			'Populate the app worktree’s .env.local with its declared lane variables: EXAMPLE_VARIANT. RN Devtools requires a regular file of at most 256 KiB.'
		);
		await writeFile(path.join(root, '.env.local'), 'EXAMPLE_VARIANT=\n');
		expect(await refusal()).toBe(
			'App .env.local is missing lane variables: EXAMPLE_VARIANT. Set them there, or remove them from lane.envNames in .rndevtools.json.'
		);
		expect(spawned).toHaveLength(0);
	});

	it('tells a .env.local it may not read apart from a missing one', async () => {
		await declareProjectEnv(['EXAMPLE_VARIANT']);
		const elsewhere = path.join(root, 'shared.env');
		await writeFile(elsewhere, 'EXAMPLE_VARIANT=development\n');
		await symlink(elsewhere, path.join(root, '.env.local'));
		const { metro, spawned } = supervisor({ PATH: nodeBin });
		await expect(metro.checkStart({ worktreePath: root })).rejects.toThrow(
			"The app worktree's .env.local is a symlink. RN Devtools reads only a regular file there for the variables .rndevtools.json lists in lane.envNames."
		);
		expect(spawned).toHaveLength(0);
	});

	it.skipIf(process.getuid?.() === 0)(
		'names the error code of a .env.local it cannot read',
		async () => {
			await declareProjectEnv(['EXAMPLE_VARIANT']);
			const dotenv = path.join(root, '.env.local');
			await writeFile(dotenv, 'EXAMPLE_VARIANT=development\n');
			await chmod(dotenv, 0o000);
			try {
				const { metro, spawned } = supervisor({ PATH: nodeBin });
				expect(await bothRefusals(metro)).toEqual([
					"The app worktree's .env.local could not be read (EACCES).",
					"The app worktree's .env.local could not be read (EACCES).",
				]);
				expect(spawned).toEqual([]);
			} finally {
				await chmod(dotenv, 0o600);
			}
		}
	);

	/**
	 * Both ways a start reads .env.local: the preflight and the spawn, one
	 * after the other, so neither rejects before it has a handler.
	 */
	async function bothRefusals(
		metro: ReturnType<typeof supervisor>['metro']
	): Promise<Array<string | undefined>> {
		const messages: Array<string | undefined> = [];
		for (const attempt of [
			() => metro.checkStart({ worktreePath: root }),
			() => launch(metro),
		]) {
			messages.push(
				await attempt().then(
					() => undefined,
					(caught: unknown) => (caught as Error).message
				)
			);
		}
		return messages;
	}

	it.each([
		[
			'a symlink out of the worktree',
			"The app worktree's .env.local is a symlink. RN Devtools reads only a regular file there for the variables .rndevtools.json lists in lane.envNames.",
		],
		[
			'a FIFO',
			"The app worktree's .env.local is not a regular file. RN Devtools reads only a regular file there for the variables .rndevtools.json lists in lane.envNames.",
		],
		[
			'a directory',
			"The app worktree's .env.local is not a regular file. RN Devtools reads only a regular file there for the variables .rndevtools.json lists in lane.envNames.",
		],
		[
			'over 256 KiB',
			"The app worktree's .env.local is larger than 256 KiB. RN Devtools reads at most 256 KiB there for the variables .rndevtools.json lists in lane.envNames.",
		],
	] as const)(
		'refuses a .env.local that is %s, before spawning and without its values',
		async (kind, message) => {
			await declareProjectEnv(['EXAMPLE_VARIANT']);
			const dotenv = path.join(root, '.env.local');
			const line = 'EXAMPLE_VARIANT=outside-value-0123456789\n';
			const outside = await mkdtemp(
				path.join(os.tmpdir(), 'rndevtools-outside-')
			);
			try {
				if (kind === 'a symlink out of the worktree') {
					await writeFile(path.join(outside, 'secrets.env'), line);
					await symlink(path.join(outside, 'secrets.env'), dotenv);
				} else if (kind === 'a FIFO') {
					execFileSync('/usr/bin/mkfifo', [dotenv]);
				} else if (kind === 'a directory') {
					await mkdir(dotenv);
				} else {
					await writeFile(dotenv, `${line}#${'x'.repeat(256 * 1024)}\n`);
				}
				const { metro, spawned } = supervisor({ PATH: nodeBin });
				expect(await bothRefusals(metro)).toEqual([message, message]);
				expect(spawned).toEqual([]);
			} finally {
				await rm(outside, { recursive: true, force: true });
			}
		}
	);

	it('reads a .env.local of exactly 256 KiB', async () => {
		await declareProjectEnv(['EXAMPLE_VARIANT']);
		const line = 'EXAMPLE_VARIANT=development\n#';
		await writeFile(
			path.join(root, '.env.local'),
			`${line}${'x'.repeat(256 * 1024 - line.length)}`
		);
		const { metro, spawned } = supervisor({ PATH: nodeBin });
		await launch(metro);
		expect(spawned[0]?.options.env).toMatchObject({
			EXAMPLE_VARIANT: 'development',
		});
	});

	it.each([
		['no line', 'EXAMPLE_OTHER=present\n'],
		['an empty value', 'EXAMPLE_VARIANT=\n'],
		['a quoted blank', 'EXAMPLE_VARIANT=""\n'],
		['only whitespace', 'EXAMPLE_VARIANT="   "\n'],
	])('counts a declared variable with %s as missing', async (_kind, text) => {
		await declareProjectEnv(['EXAMPLE_VARIANT']);
		await writeFile(path.join(root, '.env.local'), text);
		const { metro, spawned } = supervisor({ PATH: nodeBin });
		expect(await bothRefusals(metro)).toEqual([
			'App .env.local is missing lane variables: EXAMPLE_VARIANT. Set them there, or remove them from lane.envNames in .rndevtools.json.',
			'App .env.local is missing lane variables: EXAMPLE_VARIANT. Set them there, or remove them from lane.envNames in .rndevtools.json.',
		]);
		expect(spawned).toEqual([]);
	});

	it.each([
		[
			'a Supabase secret key',
			'sb_secret_example0123456789',
			'Lane variable EXPO_PUBLIC_EXAMPLE holds a secret key or a URL with a password, and those never reach Metro.',
		],
		[
			'a URL with a password',
			'postgresql://postgres:example-password@127.0.0.1:54322/postgres',
			'Lane variable EXPO_PUBLIC_EXAMPLE holds a secret key or a URL with a password, and those never reach Metro.',
		],
		[
			'over 1,024 characters',
			`example-long-value-${'x'.repeat(1_006)}`,
			'Lane variable EXPO_PUBLIC_EXAMPLE must be a string of at most 1024 characters.',
		],
	])(
		'refuses a declared value that is %s, naming only the variable',
		async (_kind, value, message) => {
			await declareProjectEnv(['EXPO_PUBLIC_EXAMPLE']);
			await writeFile(
				path.join(root, '.env.local'),
				`EXPO_PUBLIC_EXAMPLE=${value}\n`
			);
			const { metro, spawned } = supervisor({ PATH: nodeBin });
			expect(await bothRefusals(metro)).toEqual([message, message]);
			expect(spawned).toEqual([]);
		}
	);

	it('reads a value of exactly 1,024 characters', async () => {
		await declareProjectEnv(['EXPO_PUBLIC_EXAMPLE']);
		const value = 'v'.repeat(1_024);
		await writeFile(
			path.join(root, '.env.local'),
			`EXPO_PUBLIC_EXAMPLE=${value}\n`
		);
		const { metro, spawned } = supervisor({ PATH: nodeBin });
		await launch(metro);
		expect(spawned[0]?.options.env?.EXPO_PUBLIC_EXAMPLE).toBe(value);
	});

	it('reads a .env.local an editor saved with a byte order mark', async () => {
		await declareProjectEnv(['EXAMPLE_VARIANT']);
		await writeFile(
			path.join(root, '.env.local'),
			'\uFEFFEXAMPLE_VARIANT=development\n'
		);
		const { metro, spawned } = supervisor({ PATH: nodeBin });
		await launch(metro);
		expect(spawned[0]?.options.env).toMatchObject({
			EXAMPLE_VARIANT: 'development',
		});
	});

	it('rejects an upload credential even if the app lists it', async () => {
		await declareProjectEnv(['EXAMPLE_AUTH_TOKEN']);
		await writeFile(
			path.join(root, '.env.local'),
			'EXAMPLE_AUTH_TOKEN=credential'
		);
		const { metro, spawned } = supervisor({ PATH: nodeBin });
		await expect(launch(metro)).rejects.toThrow(
			'.rndevtools.json lane.envNames lists EXAMPLE_AUTH_TOKEN, which names a credential, and credentials never reach Metro. Remove it from lane.envNames.'
		);
		expect(spawned).toHaveLength(0);
	});

	/** The refusal checkStart gives for the one name `name` in lane.envNames. */
	async function declaredRefusal(
		name: string,
		environment: NodeJS.ProcessEnv = { PATH: nodeBin }
	) {
		await declareProjectEnv([name]);
		const { metro, spawned } = supervisor(environment);
		const error = await metro.checkStart({ worktreePath: root }).then(
			() => undefined,
			(caught: unknown) => caught as Error
		);
		expect(spawned).toEqual([]);
		return error?.message;
	}

	it("refuses a declared name every lane's Metro gets from RN Devtools, before reading the file", async () => {
		// No .env.local: the name is refused before the file is read.
		for (const name of [
			'NODE_ENV',
			'EXPO_NO_DOTENV',
			'EXPO_NO_INTERACTIVE',
			'EXPO_NO_DEV_MENU',
			'EXPO_UNSTABLE_BONJOUR',
			'NODE_OPTIONS',
			'CI',
			'RCT_METRO_PORT',
		]) {
			expect(await declaredRefusal(name)).toBe(
				`.rndevtools.json lane.envNames lists ${name}, which RN Devtools sets on every lane's Metro. Remove it from lane.envNames.`
			);
		}
	});

	it('refuses a declared name Expo refuses to load from an .env file', async () => {
		// One name per kind @expo/env 2.4.3 refuses on macOS.
		for (const name of [
			'DYLD_INSERT_LIBRARIES',
			'DYLD_EXAMPLE_PATH',
			'LD_PRELOAD',
			'SSLKEYLOGFILE',
			'NODE_TLS_REJECT_UNAUTHORIZED',
			'NODE_EXTRA_CA_CERTS',
			'BUN_RUNTIME_TRANSPILER_CACHE_PATH',
			'BASH_ENV',
			'GIT_SSH_COMMAND',
			'PERL5OPT',
			'PYTHONPATH',
			'RUBYOPT',
			'JAVA_TOOL_OPTIONS',
			'PATH',
			'HOME',
			'TMPDIR',
			'SHELL',
			'EDITOR',
			'XDG_CONFIG_HOME',
			'DIRENV_FILE',
			'NPM_CONFIG_REGISTRY',
			'EXPO_UNSAFE_DOTENV_KEYS',
		]) {
			expect(await declaredRefusal(name)).toBe(
				`.rndevtools.json lane.envNames lists ${name}, which Expo refuses to load from .env files. Remove it from lane.envNames.`
			);
		}
	});

	it('refuses a declared name Expo CLI or Node reads only as it starts', async () => {
		// Expo CLI 57 reads these only from the environment it started with,
		// and Node reads OPENSSL_CONF as it starts: a lane would hand them over.
		for (const name of [
			'EXPO_OVERRIDE_METRO_CONFIG',
			'EXPO_PACKAGER_PROXY_URL',
			'EXPO_UNSTABLE_MCP_SERVER',
			'EXPO_UNIVERSE_DIR',
			'OPENSSL_CONF',
		]) {
			expect(await declaredRefusal(name)).toBe(
				`.rndevtools.json lane.envNames lists ${name}, which Expo CLI or Node reads only as it starts, never from an .env file. Remove it from lane.envNames.`
			);
		}
	});

	it('refuses a declared credential or agent session name before reading the file', async () => {
		for (const name of [
			'EXAMPLE_SECRET',
			'EXAMPLE_DATABASE_URL',
			'EXAMPLE_ACCESS_TOKEN',
			'EXAMPLE_AUTH_TOKEN_V2',
		]) {
			expect(await declaredRefusal(name)).toBe(
				`.rndevtools.json lane.envNames lists ${name}, which names a credential, and credentials never reach Metro. Remove it from lane.envNames.`
			);
		}
		for (const name of ['CLAUDE_CODE_SESSION_ID', 'EXAMPLE_AGENT_TOKEN']) {
			expect(
				await declaredRefusal(name, {
					PATH: nodeBin,
					RNDEVTOOLS_CHILD_ENV_STRIP: 'EXAMPLE_AGENT_*',
				})
			).toBe(
				`.rndevtools.json lane.envNames lists ${name}, which RN Devtools keeps out of every lane's Metro. Remove it from lane.envNames.`
			);
		}
	});

	it('refuses a NUL before spawning without quoting any values', async () => {
		await declareProjectEnv(['EXPO_PUBLIC_EXAMPLE_KEY']);
		await writeFile(
			path.join(root, '.env.local'),
			'EXPO_PUBLIC_EXAMPLE_KEY=pk_example_value_0123456789\u0000tail\n'
		);
		const { metro, spawned } = supervisor({ PATH: nodeBin });
		for (const attempt of [
			() => metro.checkStart({ worktreePath: root }),
			() => launch(metro),
		]) {
			const error = await attempt().then(
				() => undefined,
				(caught: unknown) => caught as Error
			);
			expect(error?.message).toBe(
				"The app's .env.local contains a control character. Use a plain text file."
			);
		}
		expect(spawned).toEqual([]);
	});

	it('reports a spawn Node refuses without quoting the environment it was given', async () => {
		// Node checks a spawn's command and environment before it creates a
		// process, and its message quotes the value it refused.
		const metro = createMetroSupervisor({
			environment: { PATH: nodeBin },
			toolPath: inheritedToolPath,
			spawnProcess: spawn,
		});
		const error = await launch(metro, {
			metroEnv: { EXAMPLE_FLAG: 'example-flag-value\u0000tail' },
		}).then(
			() => undefined,
			(caught: unknown) => caught as Error
		);
		expect(error?.message).toBe(
			'Metro could not start: Node refused to spawn it (ERR_INVALID_ARG_VALUE).'
		);
		expect(error?.cause).toBeUndefined();
		expect(String(error?.stack)).not.toContain('example-flag-value');
	});

	it('keeps only a well-formed code from a spawn that throws', async () => {
		const thrown = Object.assign(
			new Error("Received 'pk_example_value_0123456789'"),
			{ code: 'pk_example_value_0123456789 quoted' }
		);
		const metro = createMetroSupervisor({
			environment: { PATH: nodeBin },
			toolPath: inheritedToolPath,
			spawnProcess: () => {
				throw thrown;
			},
		});
		const error = await launch(metro).then(
			() => undefined,
			(caught: unknown) => caught as Error
		);
		expect(error?.message).toBe(
			'Metro could not start: Node refused to spawn it.'
		);
		expect(error?.cause).toBeUndefined();
		expect(String(error?.stack)).not.toContain('pk_example_value');
	});

	it.each([
		['exit 17', 17, null],
		['kill -TERM $$', null, 'SIGTERM'],
	] as const)(
		'observes a detached Metro exit from %s',
		async (body, code, signal) => {
			const binary = path.join(root, 'node_modules', '.bin', 'expo');
			await writeFile(binary, `#!/bin/sh\n${body}\n`);
			await chmod(binary, 0o700);
			let resolveExit: (event: import('./lane-metro').MetroExit) => void = () =>
				undefined;
			const exited = new Promise<import('./lane-metro').MetroExit>(
				(resolve) => {
					resolveExit = resolve;
				}
			);
			const metro = createMetroSupervisor({
				environment: { PATH: nodeBin },
				toolPath: inheritedToolPath,
				onExit: resolveExit,
			});
			const pid = await launch(metro);
			expect(await exited).toMatchObject({
				pid,
				port: 8_100,
				code,
				signal,
				startedAt: expect.any(Number),
			});
		}
	);

	it('gives Metro the stripped inherited env, then metroEnv, then laneEnv, then the fixed keys', async () => {
		const { metro, spawned } = supervisor({
			PATH: nodeBin,
			HOME: '/Users/dev',
			NODE_OPTIONS: '--max-old-space-size=4096',
			SHARED: 'inherited',
			NODE_ENV: 'production',
			CI: '0',
			// Nothing the desktop was launched with may reach a lane's bundle
			// or point its tooling at another backend or session.
			EXPO_PUBLIC_SUPABASE_URL: 'https://example.com',
			EXPO_PUBLIC_FLAVOR: 'inherited',
			SUPABASE_ACCESS_TOKEN: 'sbp_inherited',
			SUPABASE_DB_PASSWORD: 'inherited',
			PGPASSWORD: 'inherited',
			PGHOST: 'db.example.com',
			RNDEVTOOLS_AGENT_SESSION_ID: 'session-1',
		});
		const pid = await launch(metro, {
			metroEnv: {
				SHARED: 'metro-env',
				FROM_ENVIRONMENT: '1',
				EXPO_PUBLIC_FLAVOR: 'staging',
			},
			laneEnv: {
				SHARED: 'lane-env',
				EXPO_PUBLIC_SUPABASE_URL: 'http://127.0.0.1:54321',
				EXPO_PUBLIC_SUPABASE_PUBLISHABLE_KEY: 'sb_publishable_example',
				// The fixed keys win over anything a lane passes.
				CI: '0',
			},
		});
		expect(pid).toBe(4_242);
		expect(spawned).toHaveLength(1);
		expect(spawned[0]?.command).toBe(
			path.join(root, 'node_modules', '.bin', 'expo')
		);
		expect(spawned[0]?.args).toEqual([
			'start',
			'--dev-client',
			'--localhost',
			'--port',
			'8100',
			'--max-workers',
			'2',
		]);
		expect(spawned[0]?.options).toMatchObject({ cwd: root, detached: true });
		expect(spawned[0]?.options.env).toEqual({
			PATH: nodeBin,
			HOME: '/Users/dev',
			SHARED: 'lane-env',
			FROM_ENVIRONMENT: '1',
			EXPO_PUBLIC_FLAVOR: 'staging',
			EXPO_PUBLIC_SUPABASE_URL: 'http://127.0.0.1:54321',
			EXPO_PUBLIC_SUPABASE_PUBLISHABLE_KEY: 'sb_publishable_example',
			NODE_ENV: 'development',
			RCT_METRO_PORT: '8100',
			EXPO_NO_DOTENV: '1',
			EXPO_NO_INTERACTIVE: '1',
			EXPO_NO_DEV_MENU: '1',
			EXPO_UNSTABLE_BONJOUR: '0',
			NODE_OPTIONS: '--max-old-space-size=4096 --dns-result-order=ipv4first',
		});
	});

	it('strips the inherited variables even when no environment or lane adds any', async () => {
		const { metro, spawned } = supervisor({
			PATH: nodeBin,
			EXPO_PUBLIC_API_URL: 'https://api.example.com',
			PGUSER: 'postgres',
		});
		await launch(metro);
		expect(spawned[0]?.options.env).toEqual({
			PATH: nodeBin,
			NODE_ENV: 'development',
			RCT_METRO_PORT: '8100',
			EXPO_NO_DOTENV: '1',
			EXPO_NO_INTERACTIVE: '1',
			EXPO_NO_DEV_MENU: '1',
			EXPO_UNSTABLE_BONJOUR: '0',
			NODE_OPTIONS: '--dns-result-order=ipv4first',
		});
	});

	it('strips the agent session the desktop was launched from, keeping ordinary variables', async () => {
		const { metro, spawned } = supervisor({
			PATH: nodeBin,
			HOME: '/Users/dev',
			LANG: 'en_US.UTF-8',
			DEBUG: 'expo:*',
			AWS_PROFILE: 'example',
			// A prefix matches only at the start of a name.
			EXAMPLE_CLAUDE_MODEL: 'kept',
			// Claude Code and the Claude Agent SDK.
			CLAUDECODE: '1',
			CLAUDE_CODE_ENTRYPOINT: 'cli',
			CLAUDE_CODE_SESSION_ID: 'session-1',
			CLAUDE_CODE_MESSAGING_SOCKET: '/tmp/example-agent.sock',
			CLAUDE_CODE_MESSAGING_TOKEN: 'messaging-token',
			CLAUDE_PID: '4321',
			CLAUDE_AGENT_SDK_VERSION: '1.0.0',
			DEBUG_CLAUDE_AGENT_SDK: '1',
			// Codex.
			CODEX_THREAD_ID: 'thread-1',
			CODEX_HOME: '/Users/dev/.codex',
			// Any agent harness.
			AI_AGENT: 'example-agent',
		});
		await launch(metro);
		expect(spawned[0]?.options.env).toEqual({
			PATH: nodeBin,
			HOME: '/Users/dev',
			LANG: 'en_US.UTF-8',
			DEBUG: 'expo:*',
			AWS_PROFILE: 'example',
			EXAMPLE_CLAUDE_MODEL: 'kept',
			NODE_ENV: 'development',
			RCT_METRO_PORT: '8100',
			EXPO_NO_DOTENV: '1',
			EXPO_NO_INTERACTIVE: '1',
			EXPO_NO_DEV_MENU: '1',
			EXPO_UNSTABLE_BONJOUR: '0',
			NODE_OPTIONS: '--dns-result-order=ipv4first',
		});
	});

	it("strips what the desktop's RNDEVTOOLS_CHILD_ENV_STRIP names from the inherited env only", async () => {
		const { metro, spawned } = supervisor({
			PATH: nodeBin,
			RNDEVTOOLS_CHILD_ENV_STRIP: 'EXAMPLE_AGENT_*,EXAMPLE_TOKEN',
			EXAMPLE_AGENT_PORT: '4100',
			EXAMPLE_AGENT_AUTH_TOKEN: 'harness-token',
			EXAMPLE_TOKEN: 'inherited',
			EXAMPLE_TOKEN_TTL: 'kept',
		});
		// What the lane's environment sets on purpose still reaches Metro.
		await launch(metro, { metroEnv: { EXAMPLE_TOKEN: 'metro-env' } });
		expect(spawned[0]?.options.env).toEqual({
			PATH: nodeBin,
			EXAMPLE_TOKEN_TTL: 'kept',
			EXAMPLE_TOKEN: 'metro-env',
			NODE_ENV: 'development',
			RCT_METRO_PORT: '8100',
			EXPO_NO_DOTENV: '1',
			EXPO_NO_INTERACTIVE: '1',
			EXPO_NO_DEV_MENU: '1',
			EXPO_UNSTABLE_BONJOUR: '0',
			NODE_OPTIONS: '--dns-result-order=ipv4first',
		});
	});

	it('refuses a malformed RNDEVTOOLS_CHILD_ENV_STRIP before anything is created or spawned', async () => {
		let toolPathAsked = false;
		const { metro, spawned } = supervisor(
			{
				PATH: nodeBin,
				RNDEVTOOLS_CHILD_ENV_STRIP: 'EXAMPLE_AGENT_*,EXAMPLE TOKEN',
			},
			async (inherited) => {
				toolPathAsked = true;
				return inherited;
			}
		);
		await expect(launch(metro)).rejects.toThrow(
			/^RNDEVTOOLS_CHILD_ENV_STRIP entry 2 is not a variable name/
		);
		expect(spawned).toHaveLength(0);
		expect(toolPathAsked).toBe(false);
		expect(existsSync(path.join(root, 'lane.log'))).toBe(false);
	});

	it('strips an inherited NODE_OPTIONS that RNDEVTOOLS_CHILD_ENV_STRIP names, keeping the IPv4 order', async () => {
		// A harness can preload its own code into every Node it starts.
		const { metro, spawned } = supervisor({
			PATH: nodeBin,
			NODE_OPTIONS: '--require /tmp/example-hook.cjs',
			RNDEVTOOLS_CHILD_ENV_STRIP: 'NODE_OPTIONS',
		});
		await launch(metro);
		expect(spawned[0]?.options.env).toMatchObject({
			NODE_OPTIONS: '--dns-result-order=ipv4first',
		});
	});

	it('checks the same environment before booting as it does before launch', async () => {
		const bad = supervisor({
			PATH: nodeBin,
			RNDEVTOOLS_CHILD_ENV_STRIP: 'EXAMPLE_AGENT_*,EXAMPLE TOKEN',
		});
		await expect(bad.metro.checkStart({ worktreePath: root })).rejects.toThrow(
			/^RNDEVTOOLS_CHILD_ENV_STRIP entry 2 is not a variable name/
		);
		const good = supervisor({
			PATH: nodeBin,
			RNDEVTOOLS_CHILD_ENV_STRIP: 'EXAMPLE_AGENT_*',
		});
		await expect(
			good.metro.checkStart({ worktreePath: root })
		).resolves.toBeUndefined();
		expect(good.spawned).toEqual([]);
	});

	it.each(['inherited', 'metroEnv', 'laneEnv'] as const)(
		'prevents %s from pointing the Expo manifest at another packager',
		async (source) => {
			const overrides = {
				EXPO_PACKAGER_PROXY_URL: 'http://127.0.0.1:8081',
				REACT_NATIVE_PACKAGER_HOSTNAME: 'example.com',
			};
			const { metro, spawned } = supervisor({
				PATH: nodeBin,
				...(source === 'inherited' ? overrides : {}),
			});
			await launch(
				metro,
				source === 'inherited' ? {} : { [source]: overrides }
			);
			const env = spawned[0]?.options.env;
			expect(env).toMatchObject({ RCT_METRO_PORT: '8100' });
			expect(env).not.toHaveProperty('EXPO_PACKAGER_PROXY_URL');
			expect(env).not.toHaveProperty('REACT_NATIVE_PACKAGER_HOSTNAME');
		}
	);

	it.each(['inherited', 'metroEnv', 'laneEnv'] as const)(
		"keeps Expo's Bonjour advert off when %s turns it on",
		async (source) => {
			const { metro, spawned } = supervisor({
				PATH: nodeBin,
				...(source === 'inherited' ? { EXPO_UNSTABLE_BONJOUR: '1' } : {}),
			});
			await launch(metro, {
				...(source === 'metroEnv'
					? { metroEnv: { EXPO_UNSTABLE_BONJOUR: 'true' } }
					: {}),
				...(source === 'laneEnv'
					? { laneEnv: { EXPO_UNSTABLE_BONJOUR: '1' } }
					: {}),
			});
			expect(spawned[0]?.options.env).toMatchObject({
				EXPO_UNSTABLE_BONJOUR: '0',
			});
		}
	);

	it.each(['inherited', 'metroEnv', 'laneEnv', 'all'] as const)(
		'omits CI from %s so managed development lanes keep Metro watch mode',
		async (source) => {
			const { metro, spawned } = supervisor({
				PATH: nodeBin,
				...(source === 'inherited' || source === 'all' ? { CI: '1' } : {}),
			});
			await launch(metro, {
				...(source === 'metroEnv' || source === 'all'
					? { metroEnv: { CI: '1', EXPO_NO_INTERACTIVE: '0' } }
					: {}),
				...(source === 'laneEnv' || source === 'all'
					? { laneEnv: { CI: '1', EXPO_NO_DEV_MENU: '0', EXPO_NO_DOTENV: '0' } }
					: {}),
			});
			expect(spawned[0]?.options.env).not.toHaveProperty('CI');
			expect(spawned[0]?.options.env).toMatchObject({
				NODE_ENV: 'development',
				EXPO_NO_INTERACTIVE: '1',
				EXPO_NO_DEV_MENU: '1',
				EXPO_NO_DOTENV: '1',
			});
			expect(spawned[0]?.options).toMatchObject({
				detached: true,
				stdio: ['ignore', expect.any(Number), expect.any(Number)],
			});
		}
	);

	it.each([
		[
			'a secret-named variable',
			{
				EXPO_PUBLIC_SUPABASE_SERVICE_ROLE_KEY: 'eyJhbGciOiJIUzI1NiJ9.e30.c2ln',
			},
		],
		['a secret key under a neutral name', { EXPO_PUBLIC_KEY: 'sb_secret_x1' }],
		[
			'a URL that carries a password',
			{ EXPO_PUBLIC_DB: 'postgresql://postgres:hunter2@127.0.0.1:54322/db' },
		],
		[
			'a name outside the metroEnv rule',
			{ 'expo-public-url': 'http://127.0.0.1:54321' },
		],
		['an oversized value', { EXPO_PUBLIC_BLOB: 'x'.repeat(1_025) }],
	])(
		'refuses a laneEnv with %s and spawns nothing',
		async (_label, laneEnv) => {
			let toolPathAsked = false;
			const { metro, spawned } = supervisor(
				{ PATH: '/usr/bin:/bin' },
				async (inherited) => {
					toolPathAsked = true;
					return inherited;
				}
			);
			const error = await launch(metro, { laneEnv }).then(
				() => undefined,
				(caught: unknown) => caught as Error
			);
			expect(error?.message).toMatch(/lane variable/i);
			for (const value of Object.values(laneEnv)) {
				expect(error?.message).not.toContain(value);
			}
			expect(spawned).toEqual([]);
			// Not even the login shell is asked for a start that cannot happen.
			expect(toolPathAsked).toBe(false);
		}
	);

	it('gives Metro the tool PATH in place of the inherited one', async () => {
		const asked: Array<string | undefined> = [];
		const { metro, spawned } = supervisor(
			{ PATH: '/usr/bin:/bin:/usr/sbin:/sbin', HOME: '/Users/dev' },
			async (inherited) => {
				asked.push(inherited);
				return `${nodeBin}:${inherited}`;
			}
		);
		await launch(metro);
		expect(asked).toEqual(['/usr/bin:/bin:/usr/sbin:/sbin']);
		expect(spawned[0]?.options.env).toMatchObject({
			PATH: `${nodeBin}:/usr/bin:/bin:/usr/sbin:/sbin`,
			HOME: '/Users/dev',
		});
	});

	it('reports missing Node at preflight and never spawns Expo without it', async () => {
		const { metro, spawned } = supervisor({ PATH: root });
		await expect(metro.checkStart({ worktreePath: root })).rejects.toThrow(
			/Node\.js.*node --version/
		);
		await expect(launch(metro)).rejects.toThrow(/Node\.js.*node --version/);
		expect(spawned).toEqual([]);
		expect(existsSync(path.join(root, 'lane.log'))).toBe(false);
	});

	it('does not boot with a missing or non-executable Expo CLI', async () => {
		const binary = path.join(root, 'node_modules', '.bin', 'expo');
		await mkdir(path.join(root, '.git'));
		const { metro, spawned } = supervisor({ PATH: nodeBin });
		await chmod(binary, 0o644);
		await expect(metro.checkStart({ worktreePath: root })).rejects.toThrow(
			/Expo CLI is not executable/
		);
		await rm(binary);
		await expect(metro.checkStart({ worktreePath: root })).rejects.toThrow(
			/Expo CLI was not found.*Install dependencies/
		);
		await expect(launch(metro)).rejects.toThrow(/Expo CLI was not found/);
		expect(spawned).toEqual([]);
		expect(existsSync(path.join(root, 'lane.log'))).toBe(false);
	});

	it('uses hoisted tools only within the current checkout', async () => {
		const checkout = path.join(root, '.claude', 'worktrees', 'branch');
		const app = path.join(checkout, 'apps', 'mobile');
		await mkdir(app, { recursive: true });
		await writeFile(path.join(checkout, '.git'), 'gitdir: /example/path');
		await writeFile(path.join(root, 'node_modules', '.bin', 'node'), '', {
			mode: 0o755,
		});
		const { metro, spawned } = supervisor({ PATH: nodeBin });
		const input = {
			worktreePath: app,
			port: 8_100,
			logPath: path.join(root, 'lane.log'),
		};
		await expect(metro.checkStart(input)).rejects.toThrow(
			/Expo CLI was not found/
		);
		await expect(metro.start(input)).rejects.toThrow(/Expo CLI was not found/);
		expect(spawned).toEqual([]);

		const bin = path.join(checkout, 'node_modules', '.bin');
		await mkdir(bin, { recursive: true });
		const expo = path.join(bin, 'expo');
		await writeFile(expo, '', { mode: 0o755 });
		await metro.checkStart(input);
		await metro.start(input);
		expect(spawned[0]?.command).toBe(expo);
		expect(spawned[0]?.options.env?.PATH).toBe(nodeBin);
	});

	it('finds a Node pinned by the workspace without asking the login shell', async () => {
		const workspaceBin = path.join(root, 'node_modules', '.bin');
		await writeFile(path.join(workspaceBin, 'node'), '#!/bin/sh\n', {
			mode: 0o755,
		});
		const { metro, spawned } = supervisor({ PATH: root }, async () => {
			throw new Error('Unexpected login shell lookup');
		});
		await metro.checkStart({ worktreePath: root });
		await launch(metro);
		expect(spawned[0]?.options.env?.PATH).toBe(
			[workspaceBin, root].join(path.delimiter)
		);
	});

	it('honors a configured Metro PATH before attempting shell discovery', async () => {
		const { metro, spawned } = supervisor({ PATH: root }, async () => {
			throw new Error('Unexpected login shell lookup');
		});
		const metroEnv = { PATH: nodeBin };
		await metro.checkStart({ worktreePath: root, metroEnv });
		await launch(metro, { metroEnv });
		expect(spawned[0]?.options.env?.PATH).toBe(nodeBin);
	});

	it('fails a start whose Expo CLI cannot run with the cause, leaving nothing uncaught', async () => {
		// The file is executable but its interpreter is missing. The real spawn
		// reports ENOENT on the child's 'error' event after spawn() returned.
		await writeFile(
			path.join(root, 'node_modules', '.bin', 'expo'),
			'#!/missing/interpreter\n'
		);
		const metro = createMetroSupervisor({
			environment: { PATH: nodeBin },
			toolPath: inheritedToolPath,
		});
		await expect(launch(metro)).rejects.toThrow(
			/^Metro could not start: .*ENOENT/
		);
	});
});

describe('Metro stop', () => {
	const METRO_COMMAND =
		'node /Users/dev/monorepo/node_modules/.bin/expo start --dev-client --localhost --port 8100 --max-workers 2';
	/** No lane here serves from it: another worktree's Metro works there. */
	const ELSEWHERE = os.tmpdir();
	/**
	 * The device and inode lsof prints for a directory deleted under its
	 * process, which no directory on disk has any more: a made-up pair.
	 */
	const DELETED_IDENTITY = 'D0x0\ni0\n';
	/** What a refusal may not show as it is, as UNSAFE_IN_MESSAGE names it. */
	const UNSAFE = /[\p{Cc}\p{Cf}\p{Zl}\p{Zp}\p{Default_Ignorable_Code_Point}]/u;
	let root: string;
	/** A live process of the test's own, standing in for whoever has the PID. */
	let holder: ChildProcess;

	beforeEach(async () => {
		root = await mkdtemp(path.join(os.tmpdir(), 'rndevtools-metro-stop-'));
		holder = spawn('/bin/sleep', ['30'], { detached: true, stdio: 'ignore' });
		await once(holder, 'spawn');
	});

	afterEach(async () => {
		if (holder.exitCode === null && holder.signalCode === null) {
			holder.kill('SIGKILL');
		}
		await rm(root, { recursive: true, force: true });
	});

	/** The device and inode lines lsof prints for a cwd in `directory`. */
	function lsofIdentity(directory: string): string {
		const { dev, ino } = statSync(directory, { bigint: true });
		return `D0x${BigInt.asUintN(32, dev).toString(16)}\ni${BigInt.asUintN(64, ino)}\n`;
	}

	/**
	 * `ps` answers `command`; lsof prints `cwd`, written as lsof spells it, as
	 * the working directory, after `identity`, the device and inode lines it
	 * prints for it (see lsofIdentity), or fails when there is no `cwd`.
	 */
	function supervisor(command: string, cwd?: string, identity = '') {
		const asked: string[] = [];
		const metro = createMetroSupervisor({
			runCommand: async (executable) => {
				asked.push(executable);
				if (executable === '/bin/ps') {
					return { stdout: `${command}\n`, stderr: '', exitCode: 0 };
				}
				if (cwd !== undefined) {
					return {
						stdout: `p${holder.pid}\nfcwd\n${identity}n${cwd}\n`,
						stderr: '',
						exitCode: 0,
					};
				}
				throw new SimulatorCommandError('lsof failed with exit code 1.', {
					kind: 'failed',
					exitCode: 1,
				});
			},
		});
		return { metro, asked, pid: holder.pid as number };
	}

	it('verifies a surviving Metro command and app directory without signalling it', async () => {
		const { metro, pid, asked } = supervisor(
			METRO_COMMAND,
			realpathSync(root),
			lsofIdentity(root)
		);
		expect(await metro.verifyOwnership(pid, 8_100, root)).toBe(true);
		expect(asked).toEqual(['/bin/ps', '/usr/sbin/lsof']);
		expect(holder.exitCode).toBeNull();
		expect(holder.signalCode).toBeNull();
	});

	it('refuses to adopt another app serving the same port under a recycled PID', async () => {
		const other = path.join(root, 'other-app');
		await mkdir(other);
		const { metro, pid } = supervisor(
			METRO_COMMAND,
			realpathSync(other),
			lsofIdentity(other)
		);
		await expect(metro.verifyOwnership(pid, 8_100, root)).rejects.toThrow(
			/not from this lane/
		);
		expect(holder.exitCode).toBeNull();
		expect(holder.signalCode).toBeNull();
	});

	it.each([
		'node /app/expo-demo/server.js --port 8100',
		'node /app/scripts/metro-inspector.js --port 8100',
		'node /app/node_modules/.bin/expo export --port 8100',
	])(
		'does not signal a different command in the same checkout: %s',
		async (command) => {
			const { metro, pid, asked } = supervisor(
				command,
				realpathSync(root),
				lsofIdentity(root)
			);
			await expect(metro.stop(pid, 8_100, root)).rejects.toBeInstanceOf(
				NotLaneMetroError
			);
			expect(asked).toEqual(['/bin/ps']);
			expect(metro.isProcessRunning(pid)).toBe(true);
		}
	);

	/**
	 * The refusal to stop a Metro serving from another directory, whose cwd
	 * lsof prints as `printed` under the real root, for a lane whose app
	 * directory <root>/app exists: a plain error, with nothing signalled.
	 */
	async function refusalFor(printed: string): Promise<string> {
		const appDirectory = path.join(root, 'app');
		await mkdir(appDirectory);
		const { metro, pid } = supervisor(
			METRO_COMMAND,
			`${realpathSync(root)}/${printed}`,
			lsofIdentity(ELSEWHERE)
		);
		const error = await metro.stop(pid, 8_100, appDirectory).then(
			() => undefined,
			(caught: unknown) => caught
		);
		expect(error).toBeInstanceOf(Error);
		expect(error).not.toBeInstanceOf(NotLaneMetroError);
		expect(metro.isProcessRunning(pid)).toBe(true);
		return (error as Error).message;
	}

	it("signals the lane's own Metro: its port on the command line, its app directory as its cwd", async () => {
		// lsof reports the directory with symlinks resolved (/var is /private/var).
		const { metro, pid } = supervisor(
			METRO_COMMAND,
			realpathSync(root),
			lsofIdentity(root)
		);
		const exited = once(holder, 'exit');
		await metro.stop(pid, 8_100, root);
		expect((await exited)[1]).toBe('SIGTERM');
	});

	it("signals the lane's own Metro through an app directory that is a symlink", async () => {
		// stat(2) follows the symlink, as the kernel did to give Metro its
		// working directory, which lsof reports as the symlink's target.
		const target = path.join(root, 'checkout');
		const appDirectory = path.join(root, 'app');
		await mkdir(target);
		await symlink(target, appDirectory);
		const { metro, pid } = supervisor(
			METRO_COMMAND,
			realpathSync(target),
			lsofIdentity(target)
		);
		const exited = once(holder, 'exit');
		await metro.stop(pid, 8_100, appDirectory);
		expect((await exited)[1]).toBe('SIGTERM');
	});

	// Of what lsof prints here, only the working directory's name depends on
	// its locale (see processCwd). ps and the listening-socket lsof run as
	// they always did.
	it('runs the working-directory lsof in the C locale, and no other command', async () => {
		const pid = holder.pid as number;
		const calls: Array<[string, SimulatorCommandOptions | undefined]> = [];
		const metro = createMetroSupervisor({
			probe: async () => ({
				ok: true,
				text: async () => 'packager-status:running',
			}),
			runCommand: async (executable, args, options) => {
				calls.push([[executable, ...args].join(' '), options]);
				let stdout = `p${pid}\nf23\n`;
				if (executable === '/bin/ps') stdout = `${METRO_COMMAND}\n`;
				else if (args.includes('cwd')) {
					stdout = `p${pid}\nfcwd\n${lsofIdentity(root)}n${realpathSync(root)}\n`;
				}
				return { stdout, stderr: '', exitCode: 0 };
			},
		});
		expect(await metro.isHealthy(8_100, pid)).toBe(true);
		const exited = once(holder, 'exit');
		await metro.stop(pid, 8_100, root);
		expect((await exited)[1]).toBe('SIGTERM');
		const bounds = { timeoutMs: 3_000, maxOutputBytes: 64 * 1024 };
		// -w keeps the warning -b prints for every mount out of the output cap.
		expect(calls).toEqual([
			[
				`/usr/sbin/lsof -b -w -a -p ${pid} -iTCP@127.0.0.1:8100 -sTCP:LISTEN -n -P -Fp`,
				bounds,
			],
			[
				`/bin/ps -p ${pid} -o command=`,
				{ timeoutMs: 5_000, maxOutputBytes: 64 * 1024 },
			],
			[
				`/usr/sbin/lsof -b -w -a -p ${pid} -d cwd -FDin`,
				{ ...bounds, environment: { LC_ALL: 'C' } },
			],
		]);
	});

	it("refuses an Expo on the lane's port serving from elsewhere, failing closed and signalling nothing", async () => {
		const { metro, pid } = supervisor(
			METRO_COMMAND,
			'/Users/dev/app-feature-b',
			lsofIdentity(ELSEWHERE)
		);
		const error = await metro.stop(pid, 8_100, root).then(
			() => undefined,
			(caught: unknown) => caught
		);
		// Another worktree's Metro, or this lane's own: no proof the lane's is gone.
		expect(error).toBeInstanceOf(Error);
		expect(error).not.toBeInstanceOf(NotLaneMetroError);
		expect((error as Error).message).toContain(
			'serving from /Users/dev/app-feature-b'
		);
		expect(metro.isProcessRunning(pid)).toBe(true);
	});

	it("refuses a directory on another device that has the app directory's inode", async () => {
		// Each volume numbers its own inodes: every APFS volume's root is inode 2.
		const { dev, ino } = statSync(root, { bigint: true });
		const { metro, pid } = supervisor(
			METRO_COMMAND,
			'/Volumes/Other/app',
			`D0x${(BigInt.asUintN(32, dev) ^ 1n).toString(16)}\ni${ino}\n`
		);
		const error = await metro.stop(pid, 8_100, root).then(
			() => undefined,
			(caught: unknown) => caught
		);
		expect(error).toBeInstanceOf(Error);
		expect(error).not.toBeInstanceOf(NotLaneMetroError);
		expect((error as Error).message).toContain(
			'serving from /Volumes/Other/app, not'
		);
		expect(metro.isProcessRunning(pid)).toBe(true);
	});

	// Another worktree's directory beside the lane's, or one inside it: lsof's
	// path begins with the lane's, but is not it.
	it.each(['app-feature', 'app/ios'])(
		"refuses an Expo serving from %s, whose path merely starts with the lane's",
		async (other) => {
			expect(await refusalFor(other)).toContain(
				`serving from ${realpathSync(root)}/${other}, not`
			);
		}
	);

	it('keeps refusing once the worktree moved under the running Metro, never reading it as gone', async () => {
		const appDirectory = path.join(root, 'app');
		const moved = path.join(root, 'app-renamed');
		await mkdir(appDirectory);
		await rename(appDirectory, moved);
		// lsof reports a moved working directory under its new path.
		const { metro, pid } = supervisor(
			METRO_COMMAND,
			realpathSync(moved),
			lsofIdentity(moved)
		);
		const error = await metro.stop(pid, 8_100, appDirectory).then(
			() => undefined,
			(caught: unknown) => caught
		);
		expect(error).toBeInstanceOf(Error);
		expect(error).not.toBeInstanceOf(NotLaneMetroError);
		expect((error as Error).message).toContain(realpathSync(moved));
		expect((error as Error).message).toMatch(/moved or renamed/);
		expect(metro.isProcessRunning(pid)).toBe(true);
	});

	it.each([
		['the device and inode it had', DELETED_IDENTITY],
		['no device or inode', ''],
	])(
		"signals the lane's own Metro after its app directory was deleted under it, lsof printing %s",
		async (_identity, identity) => {
			// lsof keeps printing a working directory deleted under the process,
			// and stat(2) then fails with ENOENT, leaving no device and inode to
			// compare: only the app directory as given can match. It is given
			// resolved, as lsof prints it, and does not exist.
			const appDirectory = path.join(realpathSync(root), 'gone');
			const { metro, pid } = supervisor(METRO_COMMAND, appDirectory, identity);
			const exited = once(holder, 'exit');
			await metro.stop(pid, 8_100, appDirectory);
			expect((await exited)[1]).toBe('SIGTERM');
		}
	);

	it('refuses a reused PID that is no Metro at all without asking lsof', async () => {
		const { metro, asked, pid } = supervisor('/bin/sleep 30');
		await expect(metro.stop(pid, 8_100, root)).rejects.toBeInstanceOf(
			NotLaneMetroError
		);
		expect(asked).toEqual(['/bin/ps']);
		expect(metro.isProcessRunning(pid)).toBe(true);
	});

	it("kills the lane's own Metro when forced, after the same identity proof", async () => {
		const { metro, pid, asked } = supervisor(
			METRO_COMMAND,
			realpathSync(root),
			lsofIdentity(root)
		);
		const exited = once(holder, 'exit');
		await metro.stop(pid, 8_100, root, { force: true });
		expect((await exited)[1]).toBe('SIGKILL');
		expect(asked).toEqual(['/bin/ps', '/usr/sbin/lsof']);
	});

	it('refuses to force a reused PID that is no Metro at all', async () => {
		const { metro, pid } = supervisor('/bin/sleep 30');
		await expect(
			metro.stop(pid, 8_100, root, { force: true })
		).rejects.toBeInstanceOf(NotLaneMetroError);
		expect(metro.isProcessRunning(pid)).toBe(true);
		expect(holder.signalCode).toBeNull();
	});

	it('fails closed when the process cannot be inspected', async () => {
		const { metro, pid } = supervisor(METRO_COMMAND);
		const error = await metro.stop(pid, 8_100, root).then(
			() => undefined,
			(caught: unknown) => caught
		);
		expect(error).toBeInstanceOf(Error);
		expect(error).not.toBeInstanceOf(NotLaneMetroError);
		expect((error as Error).message).toMatch(/^Could not inspect process/);
		expect(metro.isProcessRunning(pid)).toBe(true);
	});

	it('has nothing to stop once the process exited while it was inspected', async () => {
		const pid = holder.pid as number;
		const metro = createMetroSupervisor({
			runCommand: async () => {
				holder.kill('SIGKILL');
				await once(holder, 'exit');
				throw new SimulatorCommandError('ps failed with exit code 1.', {
					kind: 'failed',
					exitCode: 1,
				});
			},
		});
		await expect(metro.stop(pid, 8_100, root)).resolves.toBeUndefined();
	});

	// Reports lsof 4.91 does not print. Each names the lane's own app
	// directory, so reading one loosely would signal its Metro.
	it.each([
		[
			'no device or inode',
			(report: string) => report.replace(/^[Di].*\n/gm, ''),
		],
		['no inode', (report: string) => report.replace(/^i.*\n/m, '')],
		['no device', (report: string) => report.replace(/^D.*\n/m, '')],
		[
			'its device in decimal',
			(report: string) =>
				report.replace(
					/^D0x([0-9a-f]+)$/m,
					(_line, hex: string) => `D${BigInt(`0x${hex}`)}`
				),
		],
		[
			"another process's number",
			(report: string) => report.replace(/^p\d+/, 'p1'),
		],
		['a second working directory', (report: string) => `${report}fcwd\nn/\n`],
	])(
		'fails closed on a working directory lsof reports with %s',
		async (_label, mangle) => {
			const pid = holder.pid as number;
			const report = mangle(
				`p${pid}\nfcwd\n${lsofIdentity(root)}n${realpathSync(root)}\n`
			);
			const metro = createMetroSupervisor({
				runCommand: async (executable) => ({
					stdout: executable === '/bin/ps' ? `${METRO_COMMAND}\n` : report,
					stderr: '',
					exitCode: 0,
				}),
			});
			const error = await metro.stop(pid, 8_100, root).then(
				() => undefined,
				(caught: unknown) => caught
			);
			expect(error).toBeInstanceOf(Error);
			expect(error).not.toBeInstanceOf(NotLaneMetroError);
			expect((error as Error).message).toMatch(/^Could not inspect process/);
			expect(metro.isProcessRunning(pid)).toBe(true);
		}
	);

	it.skipIf(process.getuid?.() === 0)(
		'fails closed when the app directory cannot be checked, never reading it as gone',
		async () => {
			const locked = path.join(realpathSync(root), 'locked');
			const appDirectory = path.join(locked, 'app');
			await mkdir(appDirectory, { recursive: true });
			const { metro, pid } = supervisor(
				METRO_COMMAND,
				appDirectory,
				lsofIdentity(appDirectory)
			);
			// stat(2) of the app directory now fails with EACCES, not ENOENT.
			await chmod(locked, 0o000);
			try {
				const error = await metro.stop(pid, 8_100, appDirectory).then(
					() => undefined,
					(caught: unknown) => caught
				);
				expect(error).toBeInstanceOf(Error);
				expect(error).not.toBeInstanceOf(NotLaneMetroError);
				expect((error as Error).message).toMatch(
					/^Could not inspect process \d+ to confirm it is this lane's Metro \(EACCES/
				);
				expect(metro.isProcessRunning(pid)).toBe(true);
			} finally {
				await chmod(locked, 0o755);
			}
		}
	);

	// lsof prints the byte 0x01 as ^A, as it prints a caret and an A, and
	// U+001C and a tab as ^\\t, as it prints a caret, a backslash and a t. An
	// app directory deleted and made again under its running Metro leaves that
	// Metro in the old directory, which lsof prints under the same path.
	it.each([
		['a control byte where the lane has a caret', 'a^Ab', 'a\u0001b', 'a^Ab'],
		[
			'U+001C and a tab where the lane has a caret, a backslash and a t',
			'a^\\t',
			'a\u001c\t',
			String.raw`a^\\t`,
		],
		['the app directory made again', 'app', undefined, 'app'],
	])(
		"refuses a Metro in another directory that lsof prints like the lane's: %s",
		async (_label, lane, other, printed) => {
			await mkdir(path.join(root, lane));
			let identity = DELETED_IDENTITY;
			if (other !== undefined) {
				await mkdir(path.join(root, other));
				identity = lsofIdentity(path.join(root, other));
			}
			const { metro, pid } = supervisor(
				METRO_COMMAND,
				`${realpathSync(root)}/${printed}`,
				identity
			);
			// The app directory given as lsof prints it, and through /var's symlink.
			for (const parent of [realpathSync(root), root]) {
				const appDirectory = path.join(parent, lane);
				const error = await metro.stop(pid, 8_100, appDirectory).then(
					() => undefined,
					(caught: unknown) => caught
				);
				expect(error).toBeInstanceOf(Error);
				expect(error).not.toBeInstanceOf(NotLaneMetroError);
				// Its backslash shows doubled, as lsof prints it.
				expect((error as Error).message).toContain(
					`serving from another directory than this lane's ${appDirectory.replaceAll('\\', '\\\\')}, though lsof prints its path the same; refusing to stop it. If the app directory was recreated`
				);
				expect(metro.isProcessRunning(pid)).toBe(true);
			}
		}
	);

	// Once the app directory is gone, only lsof's path is left to go by, and
	// lsof prints each of these as it prints another path (see above).
	it.each([
		['a caret and an A', 'a^Ab', 'a^Ab'],
		['an escape character', 'a\u001bb', 'a^[b'],
		['U+001C before a tab', 'a\u001c\t', String.raw`a^\\t`],
	])(
		'fails closed on a deleted app directory whose path holds %s',
		async (_label, name, printed) => {
			const { metro, pid } = supervisor(
				METRO_COMMAND,
				`${realpathSync(root)}/${printed}`,
				DELETED_IDENTITY
			);
			const error = await metro
				.stop(pid, 8_100, path.join(realpathSync(root), name))
				.then(
					() => undefined,
					(caught: unknown) => caught
				);
			expect(error).toBeInstanceOf(Error);
			expect(error).not.toBeInstanceOf(NotLaneMetroError);
			expect((error as Error).message).toMatch(
				/^Could not inspect process \d+ to confirm it is this lane's Metro \(the app directory is gone/
			);
			expect(metro.isProcessRunning(pid)).toBe(true);
		}
	);

	// What lsof 4.91 printed for these directories, in the C locale processCwd
	// runs it in, and with LANG=en_US.UTF-8, which still escapes a character
	// it cannot print, such as a soft hyphen.
	// An app directory that exists matches by device and inode whatever lsof
	// prints, so these are deleted: only the path lsof printed can match them.
	it.each([
		['À faire', 'the C locale', String.raw`\xc3\x80 faire`],
		['À faire', 'a UTF-8 locale', 'À faire'],
		[
			'Разработка',
			'the C locale',
			String.raw`\xd0\xa0\xd0\xb0\xd0\xb7\xd1\x80\xd0\xb0\xd0\xb1\xd0\xbe\xd1\x82\xd0\xba\xd0\xb0`,
		],
		['Разработка', 'a UTF-8 locale', 'Разработка'],
		[
			'Раз\u00adработка',
			'the C locale',
			String.raw`\xd0\xa0\xd0\xb0\xd0\xb7\xc2\xad\xd1\x80\xd0\xb0\xd0\xb1\xd0\xbe\xd1\x82\xd0\xba\xd0\xb0`,
		],
		['Раз\u00adработка', 'a UTF-8 locale', String.raw`Раз\xc2\xadработка`],
	])(
		"signals the lane's own Metro after %s was deleted, its cwd as lsof prints it in %s",
		async (name, _locale, printed) => {
			const { metro, pid } = supervisor(
				METRO_COMMAND,
				`${realpathSync(root)}/${printed}`,
				DELETED_IDENTITY
			);
			const exited = once(holder, 'exit');
			await metro.stop(pid, 8_100, path.join(realpathSync(root), name));
			expect((await exited)[1]).toBe('SIGTERM');
		}
	);

	it("reads a backslash and control bytes in a deleted app directory's path as lsof prints them", async () => {
		// A backslash, the five control bytes lsof names (\b \t \n \f \r) and
		// DEL. lsof doubles the backslash.
		const appDirectory = path.join(
			realpathSync(root),
			'back\\slash \b\t\n\f\r\x7f'
		);
		const { metro, pid } = supervisor(
			METRO_COMMAND,
			`${realpathSync(root)}/${String.raw`back\\slash \b\t\n\f\r\x7f`}`,
			DELETED_IDENTITY
		);
		const exited = once(holder, 'exit');
		await metro.stop(pid, 8_100, appDirectory);
		expect((await exited)[1]).toBe('SIGTERM');
	});

	it('matches an app directory given in another Unicode normalization than the disk holds', async () => {
		const onDisk = path.join(root, 'À faire'.normalize('NFC'));
		await mkdir(onDisk);
		// lsof spells the name as the disk stores it, and stat(2) finds the
		// directory in either normalization.
		const { metro, pid } = supervisor(
			METRO_COMMAND,
			`${realpathSync(root)}/${String.raw`\xc3\x80 faire`}`,
			lsofIdentity(onDisk)
		);
		const exited = once(holder, 'exit');
		await metro.stop(pid, 8_100, path.join(root, 'À faire'.normalize('NFD')));
		expect((await exited)[1]).toBe('SIGTERM');
	});

	it("refuses a directory whose name only spells out the escapes of the lane's", async () => {
		// The lane's app directory is gone, so only lsof's path is compared.
		const appDirectory = path.join(realpathSync(root), 'À faire');
		// lsof doubles a backslash: this directory is named `\xc3\x80 faire`.
		const other = path.join(root, String.raw`\xc3\x80 faire`);
		await mkdir(other);
		const { metro, pid } = supervisor(
			METRO_COMMAND,
			`${realpathSync(root)}/${String.raw`\\xc3\\x80 faire`}`,
			lsofIdentity(other)
		);
		const error = await metro.stop(pid, 8_100, appDirectory).then(
			() => undefined,
			(caught: unknown) => caught
		);
		expect(error).toBeInstanceOf(Error);
		expect(error).not.toBeInstanceOf(NotLaneMetroError);
		// Shown doubled, as lsof prints it, every backslash starts an escape.
		expect((error as Error).message).toContain(
			String.raw`serving from ${realpathSync(root)}/\\xc3\\x80 faire, not`
		);
		expect(metro.isProcessRunning(pid)).toBe(true);
	});

	// The lane's own path shows in the same escapes as the one lsof printed,
	// so a lane named with the escapes lsof prints for another directory's
	// name reads apart from it, and an invisible character in it shows too.
	it.each([
		[
			'a lane named with the escapes of a zero-width no-break space',
			String.raw`a\xef\xbb\xbfpp`,
			'a\ufeffpp',
			String.raw`a\xef\xbb\xbfpp`,
			String.raw`a\\xef\\xbb\\xbfpp`,
		],
		[
			'a lane named with a zero-width no-break space',
			'a\ufeffpp',
			String.raw`a\xef\xbb\xbfpp`,
			String.raw`a\\xef\\xbb\\xbfpp`,
			String.raw`a\xef\xbb\xbfpp`,
		],
		[
			'a lane named with the escape of a tab',
			String.raw`a\tb`,
			'a\tb',
			String.raw`a\tb`,
			String.raw`a\\tb`,
		],
	])(
		'shows the two paths of a refusal apart for %s',
		async (_label, lane, other, printed, shownLane) => {
			const appDirectory = path.join(realpathSync(root), lane);
			await mkdir(appDirectory);
			await mkdir(path.join(root, other));
			const { metro, pid } = supervisor(
				METRO_COMMAND,
				`${realpathSync(root)}/${printed}`,
				lsofIdentity(path.join(root, other))
			);
			const error = await metro.stop(pid, 8_100, appDirectory).then(
				() => undefined,
				(caught: unknown) => caught
			);
			expect(error).toBeInstanceOf(Error);
			expect(error).not.toBeInstanceOf(NotLaneMetroError);
			expect((error as Error).message).toContain(
				`serving from ${realpathSync(root)}/${printed}, not from this lane's ${realpathSync(root)}/${shownLane};`
			);
			expect((error as Error).message).not.toMatch(UNSAFE);
			expect(metro.isProcessRunning(pid)).toBe(true);
		}
	);

	it('names the directory a refused Metro serves from as it is, not in escapes', async () => {
		const appDirectory = path.join(root, 'Разработка');
		const moved = path.join(root, 'Разработка-old');
		await mkdir(appDirectory);
		await rename(appDirectory, moved);
		const { metro, pid } = supervisor(
			METRO_COMMAND,
			`${realpathSync(root)}/${String.raw`\xd0\xa0\xd0\xb0\xd0\xb7\xd1\x80\xd0\xb0\xd0\xb1\xd0\xbe\xd1\x82\xd0\xba\xd0\xb0-old`}`,
			lsofIdentity(moved)
		);
		const error = await metro.stop(pid, 8_100, appDirectory).then(
			() => undefined,
			(caught: unknown) => caught
		);
		expect(error).toBeInstanceOf(Error);
		expect(error).not.toBeInstanceOf(NotLaneMetroError);
		expect((error as Error).message).toContain(
			`serving from ${realpathSync(moved)}, not from this lane's ${appDirectory};`
		);
		expect(metro.isProcessRunning(pid)).toBe(true);
	});

	// What lsof 4.91 printed for these names in the C locale and in the UTF-8
	// locales measured (en_US, ru_RU, ja_JP and C.UTF-8). Both escape these
	// controls and format characters. Of the two, only the C locale escapes
	// the separators and the other default-ignorables (see the next test), and
	// every other non-ASCII byte too, so the letters and the override form one
	// run of escapes.
	it.each([
		[
			'a right-to-left override',
			'the C and UTF-8 locales',
			String.raw`evil\xe2\x80\xaetxt.app`,
		],
		[
			'a right-to-left override among letters',
			'a UTF-8 locale',
			String.raw`Раз\xe2\x80\xaeработка`,
		],
		[
			'a right-to-left override among letters',
			'the C locale',
			String.raw`\xd0\xa0\xd0\xb0\xd0\xb7\xe2\x80\xae\xd1\x80\xd0\xb0\xd0\xb1\xd0\xbe\xd1\x82\xd0\xba\xd0\xb0`,
		],
		[
			'bidi isolates',
			'the C and UTF-8 locales',
			String.raw`a\xe2\x81\xa6b\xe2\x81\xa9c`,
		],
		[
			'a zero-width space',
			'the C and UTF-8 locales',
			String.raw`zw\xe2\x80\x8bsp`,
		],
		[
			'C1 controls',
			'the C and UTF-8 locales',
			String.raw`ne\xc2\x85l c1\xc2\x9b31m`,
		],
		// A format character that is not also a default-ignorable.
		[
			'an interlinear annotation anchor',
			'the C and UTF-8 locales',
			String.raw`app\xef\xbf\xb9`,
		],
		// Read back with its leading U+FEFF dropped, a run shows app or Раз.
		[
			'a zero-width no-break space',
			'the C and UTF-8 locales',
			String.raw`a\xef\xbb\xbfpp`,
		],
		[
			'a zero-width no-break space before letters',
			'a UTF-8 locale',
			String.raw`\xef\xbb\xbfРаз`,
		],
		[
			'a zero-width no-break space before letters',
			'the C locale',
			String.raw`\xef\xbb\xbf\xd0\xa0\xd0\xb0\xd0\xb7`,
		],
		[
			'line and paragraph separators',
			'the C locale',
			String.raw`ls\xe2\x80\xa8x ps\xe2\x80\xa9x`,
		],
		// Read back, each of these siblings of the lane's app shows as app.
		['a combining grapheme joiner', 'the C locale', String.raw`app\xcd\x8f`],
		['a Hangul filler', 'the C locale', String.raw`app\xe3\x85\xa4`],
		['a variation selector', 'the C locale', String.raw`app\xf3\xa0\x84\x80`],
		// With lsof's doubled backslash shown single, both read a^\t.
		['U+001C and a tab', 'the C and UTF-8 locales', String.raw`a^\\t`],
		['a caret and a tab', 'the C and UTF-8 locales', String.raw`a^\t`],
		// lsof printed the byte before this one raw, which the runner read
		// back as U+FFFD. Decoded on its own, the \x80 would read as U+FFFD too,
		// as a sibling app<U+0081> does.
		[
			'a byte that is no character of its own',
			'fr_FR.ISO8859-1',
			`app\ufffd${String.raw`\x80`}`,
		],
	])(
		"keeps %s escaped in a refused Metro's path as lsof prints it in %s",
		async (_label, _locale, printed) => {
			const message = await refusalFor(printed);
			expect(message).toContain(
				`serving from ${realpathSync(root)}/${printed}, not`
			);
			expect(message).not.toMatch(UNSAFE);
		}
	);

	// What lsof 4.91 printed raw. A UTF-8 locale prints the separators and the
	// other default-ignorables as they are. A single-byte locale prints each
	// byte of some characters as a letter of its own, which the runner's UTF-8
	// decoding turns back into the character: ru_RU.CP866 does so for a
	// right-to-left override, ru_RU.ISO8859-5 for an interlinear annotation
	// anchor, and kk_KZ.PT154 for C1 controls. The message escapes them as the
	// C locale does.
	it.each([
		[
			'the line and paragraph separators',
			'a UTF-8 locale',
			'ls\u2028x ps\u2029x',
			String.raw`ls\xe2\x80\xa8x ps\xe2\x80\xa9x`,
		],
		[
			'C1 controls',
			'kk_KZ.PT154',
			'ne\u0085l c1\u009b31m',
			String.raw`ne\xc2\x85l c1\xc2\x9b31m`,
		],
		[
			'a right-to-left override',
			'ru_RU.CP866',
			'app\u202etxt.exe',
			String.raw`app\xe2\x80\xaetxt.exe`,
		],
		[
			'an interlinear annotation anchor',
			'ru_RU.ISO8859-5',
			'app\ufff9',
			String.raw`app\xef\xbf\xb9`,
		],
		[
			'a combining grapheme joiner',
			'a UTF-8 locale',
			'app\u034f',
			String.raw`app\xcd\x8f`,
		],
		[
			'a Hangul filler',
			'a UTF-8 locale',
			'app\u3164',
			String.raw`app\xe3\x85\xa4`,
		],
		[
			'a variation selector',
			'a UTF-8 locale',
			'app\u{e0100}',
			String.raw`app\xf3\xa0\x84\x80`,
		],
	])(
		'escapes %s, which lsof prints raw in %s',
		async (_label, _locale, printed, shown) => {
			const message = await refusalFor(printed);
			expect(message).toContain(
				`serving from ${realpathSync(root)}/${shown}, not`
			);
			expect(message).not.toMatch(UNSAFE);
		}
	);

	// lsof's ^\ for U+001C ends in a backslash. Read as one escape, it leaves
	// the next \x, after any doubled backslashes, to start a run of bytes,
	// while a caret before a doubled backslash is a caret of its own. Each
	// reads the same in both locales.
	it.each([
		[
			'U+001C between letters',
			'the C locale',
			String.raw`\xd0\xa0^\\xd0\xb0`,
			String.raw`Р^\а`,
		],
		[
			'U+001C between letters',
			'a UTF-8 locale',
			String.raw`Р^\а`,
			String.raw`Р^\а`,
		],
		[
			'a caret and a backslash before a letter',
			'the C locale',
			String.raw`^\\\xd0\xb0`,
			String.raw`^\\а`,
		],
		[
			'a caret and a backslash before a letter',
			'a UTF-8 locale',
			String.raw`^\\а`,
			String.raw`^\\а`,
		],
		[
			'U+001C and two backslashes before a letter',
			'the C locale',
			String.raw`^\\\\\\xd0\xb0`,
			String.raw`^\\\\\а`,
		],
		[
			'U+001C and two backslashes before a letter',
			'a UTF-8 locale',
			String.raw`^\\\\\а`,
			String.raw`^\\\\\а`,
		],
	])(
		"reads %s back from lsof's escapes in a refused Metro's path in %s",
		async (_label, _locale, printed, shown) => {
			const message = await refusalFor(printed);
			expect(message).toContain(
				`serving from ${realpathSync(root)}/${shown}, not`
			);
			expect(message).not.toMatch(UNSAFE);
		}
	);

	describe.runIf(process.platform === 'darwin')('with the real lsof', () => {
		afterEach(() => {
			vi.unstubAllEnvs();
		});

		// Only ps is answered: lsof runs for real, through the runner.
		const metro = createMetroSupervisor({
			runCommand: (executable, args, options) =>
				executable === '/bin/ps'
					? Promise.resolve({
							stdout: `${METRO_COMMAND}\n`,
							stderr: '',
							exitCode: 0,
						})
					: runSimulatorCommand(executable, args, options),
		});

		/**
		 * Runs `check` on a stand-in Metro working in `directory`, then kills
		 * whatever is left of it.
		 */
		async function withMetroIn(
			directory: string,
			check: (standIn: ChildProcess, pid: number) => Promise<void>
		): Promise<void> {
			const standIn = spawn('/bin/sleep', ['30'], {
				cwd: directory,
				detached: true,
				stdio: 'ignore',
			});
			await once(standIn, 'spawn');
			try {
				await check(standIn, standIn.pid as number);
			} finally {
				if (standIn.exitCode === null && standIn.signalCode === null) {
					standIn.kill('SIGKILL');
				}
			}
		}

		/** Stopping `pid` for `appDirectory` refuses with a plain error. */
		async function expectRefusal(
			pid: number,
			appDirectory: string,
			message: string
		): Promise<void> {
			const error = await metro.stop(pid, 8_100, appDirectory).then(
				() => undefined,
				(caught: unknown) => caught
			);
			expect(error).toBeInstanceOf(Error);
			expect(error).not.toBeInstanceOf(NotLaneMetroError);
			expect((error as Error).message).toContain(message);
			expect(metro.isProcessRunning(pid)).toBe(true);
		}

		// lsof runs in the C locale whatever the desktop's own: none when it
		// was launched from the Dock or Finder, or its terminal's.
		it.each([
			['the C locale', undefined],
			['a UTF-8 locale', 'en_US.UTF-8'],
		])(
			"signals the lane's own Metro in non-ASCII worktrees with the desktop in %s",
			async (_locale, lang) => {
				vi.stubEnv('LANG', lang);
				vi.stubEnv('LC_ALL', undefined);
				for (const name of ['À faire', 'Разработка']) {
					const appDirectory = path.join(root, name);
					await mkdir(appDirectory);
					await withMetroIn(appDirectory, async (lanesMetro, pid) => {
						const exited = once(lanesMetro, 'exit');
						await metro.stop(pid, 8_100, appDirectory);
						expect((await exited)[1]).toBe('SIGTERM');
					});
				}
			}
		);

		// lsof prints both directories as a^Ab: a caret and an A, or the byte
		// 0x01. Their inodes tell them apart.
		it.each([
			['the C locale', undefined],
			['a UTF-8 locale', 'en_US.UTF-8'],
		])(
			"tells the lane's own Metro from one in a directory lsof prints alike, with the desktop in %s",
			async (_locale, lang) => {
				vi.stubEnv('LANG', lang);
				vi.stubEnv('LC_ALL', undefined);
				const appDirectory = path.join(root, 'a^Ab');
				const other = path.join(root, 'a\u0001b');
				await mkdir(appDirectory);
				await mkdir(other);
				await withMetroIn(other, async (_othersMetro, pid) => {
					// Given as lsof prints it, and through /var's symlink.
					for (const given of [
						path.join(realpathSync(root), 'a^Ab'),
						appDirectory,
					]) {
						await expectRefusal(
							pid,
							given,
							`serving from another directory than this lane's ${given}, though lsof prints its path the same;`
						);
					}
				});
				await withMetroIn(appDirectory, async (lanesMetro, pid) => {
					const exited = once(lanesMetro, 'exit');
					await metro.stop(pid, 8_100, appDirectory);
					expect((await exited)[1]).toBe('SIGTERM');
				});
			}
		);

		// In the desktop's legacy locale, lsof printed some bytes of a name raw
		// (see processCwd): in ja_JP.SJIS another worktree's `Á\t` read as a
		// gone lane's `Á` and tab, and in fr_FR.ISO8859-1 `Á` showed as U+FFFD
		// and \x81.
		it.each([
			['ja_JP.SJIS', 'Á\\t', 'Á\t', String.raw`Á\\t`, String.raw`Á\t`],
			['fr_FR.ISO8859-1', 'Á', 'ā', 'Á', 'ā'],
		])(
			"refuses another worktree's Metro for a gone app directory, naming both directories, with the desktop in %s",
			async (lang, other, lane, shownOther, shownLane) => {
				vi.stubEnv('LANG', lang);
				vi.stubEnv('LC_ALL', undefined);
				await mkdir(path.join(root, other));
				await withMetroIn(path.join(root, other), async (_othersMetro, pid) => {
					await expectRefusal(
						pid,
						path.join(realpathSync(root), lane),
						`serving from ${realpathSync(root)}/${shownOther}, not from this lane's ${realpathSync(root)}/${shownLane};`
					);
				});
			}
		);

		// -b makes lsof warn on stderr about every mount it avoids, some 400
		// bytes each, and the runner counts stderr toward the same cap as
		// stdout: about 160 mounts would fill the real 64 KB. Under a cap this
		// Mac's own mounts' warnings exceed, the probe still has to fit.
		it("proves the lane's own Metro under an output cap the mount warnings of -b would exceed", async () => {
			const capped = createMetroSupervisor({
				runCommand: (executable, args, options) =>
					executable === '/bin/ps'
						? Promise.resolve({
								stdout: `${METRO_COMMAND}\n`,
								stderr: '',
								exitCode: 0,
							})
						: runSimulatorCommand(executable, args, {
								...options,
								maxOutputBytes: 2_048,
							}),
			});
			const appDirectory = path.join(root, 'app');
			await mkdir(appDirectory);
			await withMetroIn(appDirectory, async (lanesMetro, pid) => {
				expect(await capped.verifyOwnership(pid, 8_100, appDirectory)).toBe(
					true
				);
				const exited = once(lanesMetro, 'exit');
				await capped.stop(pid, 8_100, appDirectory);
				expect((await exited)[1]).toBe('SIGTERM');
			});
		});

		it("keeps refusing a moved worktree's Metro, also once a directory is made at its old path", async () => {
			const appDirectory = path.join(root, 'app');
			const moved = path.join(root, 'app-moved');
			await mkdir(appDirectory);
			await withMetroIn(appDirectory, async (_lanesMetro, pid) => {
				await rename(appDirectory, moved);
				// lsof reports the working directory under its new path.
				const refusal = `serving from ${realpathSync(moved)}, not from this lane's ${appDirectory}; refusing to stop it. If the worktree was moved or renamed`;
				await expectRefusal(pid, appDirectory, refusal);
				await mkdir(appDirectory);
				await expectRefusal(pid, appDirectory, refusal);
			});
		});

		// Through the data volume's firmlink, which lsof prints as /private/var
		// and realpath(3) keeps. A TMPDIR on another volume has no such path.
		it.runIf(existsSync(`/System/Volumes/Data${realpathSync(os.tmpdir())}`))(
			"signals the lane's own Metro whose app directory is spelled unlike anything lsof prints",
			async () => {
				const appDirectory = `/System/Volumes/Data${realpathSync(root)}`;
				await withMetroIn(root, async (lanesMetro, pid) => {
					const exited = once(lanesMetro, 'exit');
					await metro.stop(pid, 8_100, appDirectory);
					expect((await exited)[1]).toBe('SIGTERM');
				});
			}
		);

		// lsof prints both numbers unsigned, while Node's stat reads them as
		// signed 64-bit integers, which a JavaScript number cannot hold exactly.
		it.each([
			['/dev', 'a device number with its high bit set, as devfs has'],
			['/System/Volumes/Data', 'an inode above 2^53, as the data volume has'],
		])('matches a working directory in %s, which has %s', async (directory) => {
			await withMetroIn(directory, async (standIn, pid) => {
				const exited = once(standIn, 'exit');
				await metro.stop(pid, 8_100, directory);
				expect((await exited)[1]).toBe('SIGTERM');
			});
		});
	});
});

describe('laneEnvProblem', () => {
	it('passes public values, and names a refused variable without echoing its value', () => {
		expect(laneEnvProblem(undefined)).toBeUndefined();
		expect(
			laneEnvProblem({
				EXPO_PUBLIC_SUPABASE_URL: 'http://127.0.0.1:21734',
				EXPO_PUBLIC_SUPABASE_PUBLISHABLE_KEY: 'sb_publishable_example',
			})
		).toBeUndefined();
		const secret = laneEnvProblem({ EXPO_PUBLIC_KEY: 'sb_secret_x1' });
		expect(secret).toMatch(/EXPO_PUBLIC_KEY holds a secret key/);
		expect(secret).not.toContain('sb_secret_x1');
		expect(laneEnvProblem({ SUPABASE_SERVICE_ROLE_KEY: 'x' })).toMatch(
			/names a credential/
		);
	});

	it('refuses a control character in a value by name, keeping tabs and line breaks', () => {
		// A NUL would fail the spawn after the Simulator booted, and Node's
		// error quotes the value.
		for (const value of [
			'pk_example_value\u0000tail',
			'pk_example_value\u001btail',
			'pk_example_value\u007ftail',
			'pk_example_value\u0085tail',
		]) {
			const problem = laneEnvProblem({ EXPO_PUBLIC_EXAMPLE_KEY: value });
			expect(problem).toBe(
				'Lane variable EXPO_PUBLIC_EXAMPLE_KEY holds a control character other than a tab or a line break, and Metro takes text only.'
			);
			expect(problem).not.toContain('pk_example_value');
		}
		expect(
			laneEnvProblem({
				EXAMPLE_CERTIFICATE: 'line one\nline two\r\n\tindented',
			})
		).toBeUndefined();
	});
});

describe('Metro health', () => {
	it.each(['127.0.0.1', '::1'])(
		'respects a port already held on %s',
		async (host) => {
			const server = createServer();
			server.listen(0, host);
			try {
				await once(server, 'listening');
				const { port } = server.address() as AddressInfo;
				const metro = createMetroSupervisor();
				expect(await metro.isPortFree(port)).toBe(false);
			} finally {
				server.close();
			}
		}
	);

	it('checks only the exact launch address, without redirects or fallback listeners', async () => {
		const urls: string[] = [];
		const metro = createMetroSupervisor({
			probe: async (url, { redirect }) => {
				urls.push(`${redirect} ${url}`);
				if (url.includes('127.0.0.1')) throw new Error('no listener');
				return ANSWERS();
			},
			runCommand: async () => ({
				stdout: 'p4242\nf23\n',
				stderr: '',
				exitCode: 0,
			}),
		});
		expect(await metro.isHealthy(8_100, 4_242)).toBe(false);
		expect(urls).toEqual(['error http://127.0.0.1:8100/status']);
	});

	const ANSWERS = async () => ({
		ok: true,
		text: async () => 'packager-status:running',
	});

	function probe(
		lsof: (args: readonly string[]) => Promise<SimulatorCommandResult>,
		answers: typeof ANSWERS = ANSWERS
	) {
		const commands: Array<{ executable: string; args: readonly string[] }> = [];
		const metro = createMetroSupervisor({
			probe: answers,
			runCommand: async (executable, args) => {
				commands.push({ executable, args });
				return lsof(args);
			},
		});
		return { metro, commands };
	}

	it("counts only when the lane's own Metro process listens on the port", async () => {
		const { metro, commands } = probe(async () => ({
			stdout: 'p4242\nf23\n',
			stderr: '',
			exitCode: 0,
		}));
		expect(await metro.isHealthy(8_100, 4_242)).toBe(true);
		expect(commands).toEqual([
			{
				executable: '/usr/sbin/lsof',
				args: [
					'-b',
					'-w',
					'-a',
					'-p',
					'4242',
					'-iTCP@127.0.0.1:8100',
					'-sTCP:LISTEN',
					'-n',
					'-P',
					'-Fp',
				],
			},
		]);
	});

	it("does not count another worktree's packager answering on the lane's port", async () => {
		// lsof exits 1 when the process has no listener there.
		const { metro } = probe(async () => {
			throw new SimulatorCommandError('lsof failed with exit code 1.', {
				kind: 'failed',
				exitCode: 1,
			});
		});
		expect(await metro.isHealthy(8_100, 4_242)).toBe(false);
		const { metro: other } = probe(async () => ({
			stdout: 'p31337\nf9\n',
			stderr: '',
			exitCode: 0,
		}));
		expect(await other.isHealthy(8_100, 4_242)).toBe(false);
	});

	it('fails closed when lsof cannot run', async () => {
		const { metro } = probe(async () => {
			throw new SimulatorCommandError('lsof timed out.', { kind: 'timeout' });
		});
		expect(await metro.isHealthy(8_100, 4_242)).toBe(false);
	});

	it('asks lsof nothing while no packager answers', async () => {
		const { metro, commands } = probe(
			async () => ({ stdout: 'p4242\n', stderr: '', exitCode: 0 }),
			async () => {
				throw new Error('connect ECONNREFUSED 127.0.0.1:8100');
			}
		);
		expect(await metro.isHealthy(8_100, 4_242)).toBe(false);
		expect(commands).toEqual([]);
	});
});

describe('Metro log tail', () => {
	let root: string;

	beforeEach(async () => {
		root = await mkdtemp(path.join(os.tmpdir(), 'rndevtools-metro-log-'));
	});

	afterEach(async () => {
		await rm(root, { recursive: true, force: true });
	});

	it('starts a cut tail at a whole line, so no half-secret leads it', async () => {
		const file = path.join(root, 'lane.log');
		await writeFile(
			file,
			'SECRET_KEY=sb_secret_abcdefghijklmnop\nline two\nline three\n'
		);
		const { readLogTail } = createMetroSupervisor();
		// The last 30 characters begin inside the secret's value, past its name.
		expect(await readLogTail(file, 30)).toBe('line two\nline three\n');
		expect(await readLogTail(file, 4_096)).toBe(
			'SECRET_KEY=sb_secret_abcdefghijklmnop\nline two\nline three\n'
		);
	});

	it('keeps a tail that is all one line', async () => {
		const file = path.join(root, 'lane.log');
		await writeFile(file, `${'a'.repeat(40)}\n`);
		const { readLogTail } = createMetroSupervisor();
		expect(await readLogTail(file, 11)).toBe('aaaaaaaaaa\n');
	});

	it('drops the partial first line of a log longer than the read window', async () => {
		const file = path.join(root, 'lane.log');
		await writeFile(file, `password=${'x'.repeat(256 * 1024)}\nlast line\n`);
		const { readLogTail } = createMetroSupervisor();
		expect(await readLogTail(file, 512 * 1024)).toBe('last line\n');
	});

	it('reads a missing log as empty', async () => {
		const { readLogTail } = createMetroSupervisor();
		expect(await readLogTail(path.join(root, 'absent.log'), 1_024)).toBe('');
	});
});

describe('Metro log notes', () => {
	let root: string;

	beforeEach(async () => {
		root = await mkdtemp(path.join(os.tmpdir(), 'rndevtools-metro-note-'));
	});

	afterEach(async () => {
		await rm(root, { recursive: true, force: true });
	});

	it("appends a note after Metro's output as one line marked as the desktop's", async () => {
		const file = path.join(root, 'lane.log');
		await writeFile(file, 'Starting Metro Bundler\n');
		const { appendLogNote, readLogTail } = createMetroSupervisor();
		await appendLogNote(file, 'first\nsecond\r\n\tthird\u2028fourth ');
		await appendLogNote(file, 'x'.repeat(5_000));
		expect(await readLogTail(file, 16 * 1024)).toBe(
			`Starting Metro Bundler\n[RN Devtools] first second third fourth\n[RN Devtools] ${'x'.repeat(4_096)}\n`
		);
	});

	it('creates a log that is gone readable by its owner alone', async () => {
		const file = path.join(root, 'absent.log');
		const { appendLogNote, readLogTail } = createMetroSupervisor();
		await appendLogNote(file, 'note');
		expect(await readLogTail(file, 1_024)).toBe('[RN Devtools] note\n');
		expect(statSync(file).mode & 0o777).toBe(0o600);
	});
});
