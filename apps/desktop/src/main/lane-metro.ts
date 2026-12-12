import { type SpawnOptions, spawn } from 'node:child_process';
import { closeSync, openSync } from 'node:fs';
import { appendFile, open, realpath, stat } from 'node:fs/promises';
import { createServer } from 'node:net';
import path from 'node:path';
import { setTimeout as wait } from 'node:timers/promises';
import { parseEnv } from 'node:util';
import {
	MAX_METRO_ENV_VALUE_LENGTH,
	METRO_ENV_NAME,
} from '../shared/lane-protocol';
import { METRO_RESERVED_ENV_NAMES } from '../shared/supabase-protocol';
import { childEnvironmentStrip } from './agent-harness-env';
import {
	findNodeDirectory,
	NODE_LOOKUP_MESSAGE,
	projectNodeDirectory,
	resolveExpoBinary,
	resolveToolPath,
	type ToolPathResolver,
} from './lane-tool-path';
import { laneFileProblem, readWorktreeLaneConfig } from './lane-worktree';
import { runSimulatorCommand } from './simulator-command-runner';
import {
	readBoundedText,
	STATIC_READ_LIMIT_BYTES,
} from './supabase/bounded-read';

const METRO_PROBE_TIMEOUT_MS = 750;
const METRO_LOG_TAIL_BYTES = 256 * 1024;
const MAX_LOG_NOTE_LENGTH = 4 * 1024;
const LSOF_PATH = '/usr/sbin/lsof';
const OWNER_PROBE_TIMEOUT_MS = 3_000;
const OWNER_PROBE_MAX_OUTPUT_BYTES = 64 * 1024;
/** How long the ps that reads a Metro's command line may take. */
const COMMAND_PROBE_TIMEOUT_MS = 5_000;
/**
 * The longest one ownership proof (verifyMetroOwnership) can take before it
 * gives up: its ps for the command line, then its lsof for the working
 * directory, each run into its timeout. Normally it takes milliseconds.
 */
export const METRO_OWNERSHIP_PROOF_TIMEOUT_MS =
	COMMAND_PROBE_TIMEOUT_MS + OWNER_PROBE_TIMEOUT_MS;
const MAX_LANE_ENV_ENTRIES = 32;

/**
 * What Metro and native planning must not inherit from the desktop. Metro inlines
 * EXPO_PUBLIC_* into every lane's dev bundle, and SUPABASE_*, PG* and
 * RNDEVTOOLS_* would point a worktree's tooling at whatever backend or agent
 * session the desktop happened to be launched from. A lane gets such values
 * only from its app's declared envNames, its environment's metroEnv, or its own
 * laneEnv. The variables of
 * that agent session itself, and whatever the desktop's
 * RNDEVTOOLS_CHILD_ENV_STRIP names, go too (see agent-harness-env.ts).
 */
const STRIPPED_INHERITED_ENV = /^(?:EXPO_PUBLIC_|SUPABASE_|PG|RNDEVTOOLS_)/;

/**
 * A laneEnv entry named like a credential is refused whatever its value, as
 * is a value that is a Supabase secret key or a URL with a password in it:
 * Metro inlines EXPO_PUBLIC_* values into the app bundle and hands the rest
 * to app.config.js, and neither is a place for a secret.
 */
const SECRET_ENV_NAME =
	/(?:SECRET|SERVICE_ROLE|PASSWORD|PASSWD|PRIVATE_KEY|ROOT_KEY|DB_URL|DATABASE_URL)/;
const SECRET_ENV_VALUE = /sb_secret_|:\/\/[^/\s:@]+:[^/\s@]+@/;
const PROJECT_CREDENTIAL_NAME = /(?:^|_)(?:ACCESS_TOKEN|AUTH_TOKEN)(?:_|$)/;
/**
 * A control character other than a tab or a line break. Node refuses a NUL
 * in a spawn's environment only once the Simulator has booted, and its
 * message quotes the value; a multi-line value, such as a certificate a
 * dotenv file holds in double quotes, is text.
 */
const CONTROL_CHARACTER = /(?![\t\n\r])\p{Cc}/u;
/** The error codes Node and libuv give, which never carry a value. */
const SPAWN_ERROR_CODE = /^[A-Z0-9_]{1,64}$/;

/**
 * The names @expo/env 2.4.3 refuses to load from any .env file on macOS
 * (isIgnoredEnvKey, build/constants.js), for a lane loads .env.local in its
 * place: each changes how Node, a shell, git, or a package manager runs, or
 * where it looks. Expo's lowercase and underscore-led names cannot be
 * declared at all, and PYTHONNOUSERSITE is the name Expo's list misspells.
 */
const DOTENV_REFUSED_ENV_NAMES: ReadonlySet<string> = new Set([
	'EXPO_NO_DOTENV',
	'EXPO_UNSAFE_DOTENV_KEYS',
	'LD_PRELOAD',
	'LD_LIBRARY_PATH',
	'LD_AUDIT',
	'SSLKEYLOGFILE',
	'NODE_PATH',
	'NODE_OPTIONS',
	'NODE_EXTRA_CA_CERTS',
	'NODE_TLS_REJECT_UNAUTHORIZED',
	'NODE_COMPILE_CACHE',
	'NPM_CONFIG_NODE_OPTIONS',
	'NODE_REPL_EXTERNAL_MODULE',
	'BUN_RUNTIME_TRANSPILER_CACHE_PATH',
	'BASH_ENV',
	'ENV',
	'ZDOTDIR',
	'IFS',
	'CDPATH',
	'PROMPT_COMMAND',
	'SHELLOPTS',
	'BASHOPTS',
	'GIT_SSH',
	'GIT_SSH_COMMAND',
	'GPG_TTY',
	'SSH_ASKPASS',
	'GIT_ASKPASS',
	'GIT_EXEC_PATH',
	'PERL5OPT',
	'PERL5LIB',
	'PERLLIB',
	'PYTHONSTARTUP',
	'PYTHONPATH',
	'PYTHONHOME',
	'PYTHONINSPECT',
	'PYTHONUSERBASE',
	'PYTHONEXECUTABLE',
	'PYTHONSAFEPATH',
	'PYTHONNOUSERSITE',
	'RUBYOPT',
	'RUBYLIB',
	'BUNDLE_GEMFILE',
	'RUBYSHELL',
	'RUBYPATH',
	'GEM_HOME',
	'GEM_PATH',
	'BUNDLE_PATH',
	'JAVA_TOOL_OPTIONS',
	'JDK_JAVA_OPTIONS',
	'CLASSPATH',
	'HOME',
	'USERPROFILE',
	'HOMEDRIVE',
	'HOMEPATH',
	'TMPDIR',
	'TMP',
	'TEMP',
	'USER',
	'SHELL',
	'PATH',
	'PATHEXT',
	'LANG',
	'PWD',
	'OLDPWD',
	'TERMINFO',
	'SYSTEMROOT',
	'EDITOR',
	'VISUAL',
	'PAGER',
	'MANPAGER',
	'XDG_RUNTIME_DIR',
	'XDG_STATE_HOME',
	'XDG_DATA_HOME',
	'XDG_CONFIG_DIRS',
	'XDG_CACHE_HOME',
	'XDG_CONFIG_HOME',
	'XDG_BIN_HOME',
	'DIRENV_DIR',
	'DIRENV_FILE',
	'DIRENV_WATCHES',
	'DIRENV_DIFF',
	'NPM_CONFIG_REGISTRY',
	'NPM_CONFIG_PREFIX',
	'NPM_CONFIG_USERCONFIG',
	'NPM_CONFIG_GLOBALCONFIG',
	'NPM_CONFIG_CACHE',
	'YARN_REGISTRY',
	'YARN_CACHE_FOLDER',
	'YARN_GLOBAL_FOLDER',
	'PNPM_HOME',
	'BUN_INSTALL',
	'BUN_INSTALL_BIN',
	'COCOAPODS_HOME',
	'CMAKE_HOME',
]);
/** Every macOS dynamic-loader variable, which @expo/env refuses as a prefix. */
const DOTENV_REFUSED_ENV_PREFIX = 'DYLD_';
/**
 * Names Expo CLI 57 reads only from the environment it started with
 * (getOriginalEnvValue), and OPENSSL_CONF, which Node reads as it starts:
 * @expo/env would load them from an .env file to no effect, but a lane
 * hands them to Metro's process, where they take effect.
 */
const STARTUP_ONLY_ENV_NAMES: ReadonlySet<string> = new Set([
	'EXPO_OVERRIDE_METRO_CONFIG',
	'EXPO_PACKAGER_PROXY_URL',
	'EXPO_UNIVERSE_DIR',
	'EXPO_UNSTABLE_MCP_SERVER',
	'OPENSSL_CONF',
]);

export function stripProjectVariable(name: string): boolean {
	return (
		STRIPPED_INHERITED_ENV.test(name) ||
		SECRET_ENV_NAME.test(name) ||
		PROJECT_CREDENTIAL_NAME.test(name)
	);
}

// envNames selects app inputs. It cannot change which Node or shell runs,
// inject preload scripts, or replace RN Devtools' own process settings.
const PROCESS_CONTROL_NAME =
	/^(?:PATH|HOME|SHELL|ENV|BASH_ENV|CI|ZDOTDIR|OPENSSL_CONF|EXPO_PACKAGER_PROXY_URL|REACT_NATIVE_PACKAGER_HOSTNAME|RCT_METRO_PORT|EXPO_OVERRIDE_METRO_CONFIG|EXPO_UNSTABLE_MCP_SERVER|EXPO_UNIVERSE_DIR|NODE_.*|LD_.*|DYLD_.*|RNDEVTOOLS_.*|EXPO_NO_.*)$/;

export type MetroLaunchInput = {
	worktreePath: string;
	port: number;
	logPath: string;
	/** Environment selected in JavaScript; never changes the native build. */
	metroEnv?: Readonly<Record<string, string>>;
	/**
	 * This lane's own variables, such as its local backend's URL and
	 * publishable key, applied over metroEnv. A launch input only: lanes.json
	 * and LaneState never carry it, because a value may be a key.
	 */
	laneEnv?: Readonly<Record<string, string>>;
	maxWorkers?: number;
	/** Advertise the emulator loopback alias in Expo manifests. */
	androidEmulator?: boolean;
};

export type MetroSupervisorPort = {
	isPortFree: (port: number) => Promise<boolean>;
	/**
	 * Checks the environment, Node and Expo CLI before the lane service
	 * boots a device or stops a running Metro to replace it.
	 */
	checkStart: (input: MetroEnvironmentInput) => Promise<void>;
	start: (input: MetroLaunchInput) => Promise<number>;
	/**
	 * Whether the Metro at `pid` is serving `port`: a packager answers there
	 * and that very process holds the listening socket.
	 */
	isHealthy: (port: number, pid: number) => Promise<boolean>;
	isProcessRunning: (pid: number) => boolean;
	/** Proves command and cwd identity without signalling; false only once gone. */
	verifyOwnership: (
		pid: number,
		port: number,
		appDirectory: string
	) => Promise<boolean>;
	/**
	 * Stops the Metro at `pid` only if it is the one serving `port` from
	 * `appDirectory`. Throws NotLaneMetroError, signalling nothing, once `pid`
	 * is proven to be some other process, and a plain error, signalling
	 * nothing either, when it cannot tell whether `pid` is the lane's Metro.
	 * It sends SIGTERM, or SIGKILL with `force` for a Metro that outlived its
	 * SIGTERM; either goes only after that same proof.
	 */
	stop: (
		pid: number,
		port: number,
		appDirectory: string,
		options?: { force?: boolean }
	) => Promise<void>;
	readLogTail: (logPath: string, maxCharacters: number) => Promise<string>;
	/**
	 * Adds `note` to the end of a lane's Metro log as one line marked as the
	 * desktop's: what the desktop did for the lane that Metro cannot report.
	 */
	appendLogNote: (logPath: string, note: string) => Promise<void>;
};

/**
 * The PID a lane recorded now names some other process: its command line is
 * no Expo or Metro on the lane's port. PIDs get reused, so the lane's own
 * Metro is gone. Nothing was signalled.
 */
export class NotLaneMetroError extends Error {
	constructor(message: string) {
		super(message);
		this.name = 'NotLaneMetroError';
	}
}

type MetroEnvironmentInput = Pick<
	MetroLaunchInput,
	'worktreePath' | 'metroEnv' | 'laneEnv'
> & {
	/**
	 * Names a `required` lane's local backend may set, for a preflight before
	 * its values exist: an app may not list one in lane.envNames, as it may
	 * not list a laneEnv name at the spawn.
	 */
	backendEnvNames?: readonly string[];
};

/** The layers above the app's own that set a name, which then is theirs. */
type DeclaredNameOwners = {
	metroEnv: ReadonlySet<string>;
	backend: ReadonlySet<string>;
};

type CommandRunner = typeof runSimulatorCommand;

/** What a Metro start needs from the child it spawned. */
type MetroChild = {
	readonly pid?: number | undefined;
	unref: () => void;
	once: (event: 'spawn', listener: () => void) => unknown;
	on: {
		(event: 'error', listener: (error: Error) => void): unknown;
		(
			event: 'exit',
			listener: (code: number | null, signal: NodeJS.Signals | null) => void
		): unknown;
	};
};

export type MetroExit = {
	logPath?: string;
	pid: number;
	port: number;
	startedAt: number;
	code: number | null;
	signal: NodeJS.Signals | null;
};

type MetroSpawn = (
	command: string,
	args: readonly string[],
	options: SpawnOptions
) => MetroChild;

type PackagerProbe = (
	url: string,
	init: { signal: AbortSignal; redirect: 'error' }
) => Promise<{ ok: boolean; text: () => Promise<string> }>;

/**
 * The command-line half of proving a PID is still the Metro this lane
 * started before signalling it: Expo or Metro, with the `--port <n>` the lane
 * itself passed at launch. The app directory is not on the command line (a
 * pnpm workspace hoists `.bin/expo` far from the app), so stopping also
 * checks the process's working directory. PIDs get reused; without this a
 * stale lease could kill an unrelated process.
 */
export function isLaneMetroCommand(commandLine: string, port: number): boolean {
	// A worktree named expo-demo or a script called metro-inspector is
	// not the CLI. Match the server subcommand on the shim or its target.
	const server =
		/(?:^|[\s/])(?:expo(?:\/bin\/cli(?:\.js)?)?\s+start|metro(?:\/src\/cli\.js)?\s+serve)\s+/i.exec(
			commandLine
		);
	if (!server) return false;
	const args = commandLine.slice(server.index + server[0].length);
	const match = /(?:^|\s)--port(?:=|\s+)(\d+)(?:\s|$)/.exec(args);
	return match !== null && Number(match[1]) === port;
}

function isLoopbackFree(
	port: number,
	host: '127.0.0.1' | '::1'
): Promise<boolean> {
	return new Promise((resolve) => {
		const server = createServer();
		server.unref();
		server.once('error', (error: NodeJS.ErrnoException) => {
			// A host without IPv6 can still run Expo on IPv4.
			resolve(
				host === '::1' &&
					(error.code === 'EAFNOSUPPORT' || error.code === 'EADDRNOTAVAIL')
			);
		});
		server.listen({ port, host, exclusive: true }, () => {
			server.close(() => resolve(true));
		});
	});
}

/** Other tools may reach localhost over IPv6 even when Expo binds IPv4. */
async function isPortFree(port: number): Promise<boolean> {
	return (
		(await isLoopbackFree(port, '127.0.0.1')) && isLoopbackFree(port, '::1')
	);
}

function isProcessRunning(pid: number): boolean {
	try {
		process.kill(pid, 0);
		return true;
	} catch (error) {
		// EPERM means the process exists but belongs to another user.
		return (error as NodeJS.ErrnoException).code === 'EPERM';
	}
}

/**
 * Why a lane's own variables may not reach Metro, or undefined when they
 * may. The reason names a variable only once its name is known to be well
 * formed, and never echoes a value. The lane service asks before a spawn so a
 * backend's variables it would refuse never fail the spawn itself.
 */
export function laneEnvProblem(
	laneEnv: Readonly<Record<string, string>> | undefined
): string | undefined {
	const entries = Object.entries(laneEnv ?? {});
	if (entries.length > MAX_LANE_ENV_ENTRIES) {
		return `At most ${MAX_LANE_ENV_ENTRIES} lane variables can reach Metro.`;
	}
	for (const [name, value] of entries) {
		if (!METRO_ENV_NAME.test(name)) {
			return 'A lane variable name must be uppercase letters, digits, and underscores, at most 64 characters.';
		}
		if (SECRET_ENV_NAME.test(name)) {
			return `Lane variable ${name} names a credential, and credentials never reach Metro.`;
		}
		if (
			typeof value !== 'string' ||
			value.length > MAX_METRO_ENV_VALUE_LENGTH
		) {
			return `Lane variable ${name} must be a string of at most ${MAX_METRO_ENV_VALUE_LENGTH} characters.`;
		}
		if (CONTROL_CHARACTER.test(value)) {
			return `Lane variable ${name} holds a control character other than a tab or a line break, and Metro takes text only.`;
		}
		if (SECRET_ENV_VALUE.test(value)) {
			return `Lane variable ${name} holds a secret key or a URL with a password, and those never reach Metro.`;
		}
	}
	return undefined;
}

/** A lane's own variables, checked before they reach Metro. */
function checkedLaneEnv(
	laneEnv: Readonly<Record<string, string>> | undefined
): Record<string, string> {
	const problem = laneEnvProblem(laneEnv);
	if (problem) throw new Error(problem);
	return Object.fromEntries(Object.entries(laneEnv ?? {}));
}

/**
 * Why a name the app lists in lane.envNames cannot be loaded from its
 * .env.local, or undefined when it can. Asked of every name before the file
 * is read, so a refused name is never reported as missing from it. A name a
 * layer above the app's sets is that layer's alone: Expo's dev bundle reads
 * EXPO_PUBLIC_* from the app's .env files over Metro's environment, so the
 * app would see the file's value and the lane would report the other. The
 * names the local backend sets are refused once every name has passed
 * these, all in one refusal, as the lane's backend refusal
 * (BackendOwnedNameError).
 */
function declaredNameProblem(
	name: string,
	stripped: (name: string) => boolean,
	owners: DeclaredNameOwners
): string | undefined {
	const refused = (reason: string, remedy = 'Remove it from lane.envNames.') =>
		`.rndevtools.json lane.envNames lists ${name}, which ${reason}. ${remedy}`;
	if (METRO_RESERVED_ENV_NAMES.includes(name)) {
		return refused("RN Devtools sets on every lane's Metro");
	}
	if (
		DOTENV_REFUSED_ENV_NAMES.has(name) ||
		name.startsWith(DOTENV_REFUSED_ENV_PREFIX)
	) {
		return refused('Expo refuses to load from .env files');
	}
	if (STARTUP_ONLY_ENV_NAMES.has(name)) {
		return refused(
			'Expo CLI or Node reads only as it starts, never from an .env file'
		);
	}
	if (SECRET_ENV_NAME.test(name) || PROJECT_CREDENTIAL_NAME.test(name)) {
		return refused('names a credential, and credentials never reach Metro');
	}
	if (stripped(name) || PROCESS_CONTROL_NAME.test(name)) {
		return refused("RN Devtools keeps out of every lane's Metro");
	}
	if (owners.metroEnv.has(name)) {
		return refused("the lane's environment sets in metroEnv");
	}
	return undefined;
}

/**
 * Why a `required` lane's app may not list `names`, which its local backend
 * sets: the preflight's word, which the lane service gives as well for a
 * lane whose Metro runs and so needs no preflight.
 */
export function backendOwnedNameProblem(names: readonly string[]): string {
	const one = names.length === 1;
	return `.rndevtools.json lane.envNames lists ${names.join(', ')}, which the local backend sets when it serves a lane. To use the local backend, remove ${one ? 'it' : 'them'} from lane.envNames and from the app's .env files; to keep the app's ${one ? 'value' : 'values'}, start the lane with backend auto or off.`;
}

/**
 * The preflight's refusal of a name the local backend sets, in its words.
 * The lane service gives it as the lane's backend refusal, so whoever
 * asked is told that the choice is the user's.
 */
export class BackendOwnedNameError extends Error {
	readonly envNames: readonly string[];

	constructor(names: readonly string[]) {
		super(backendOwnedNameProblem(names));
		this.envNames = names;
	}
}

/** Explicit inputs for both Metro and the worktree's Expo fingerprint. */
export async function readProjectEnv(
	appDirectory: string,
	stripped: (name: string) => boolean,
	owners: DeclaredNameOwners = { metroEnv: new Set(), backend: new Set() }
): Promise<Record<string, string>> {
	const { envNames } = await readWorktreeLaneConfig(appDirectory);
	if (!envNames) return {};
	for (const name of envNames) {
		const problem = declaredNameProblem(name, stripped, owners);
		if (problem) throw new Error(problem);
	}
	const owned = envNames.filter((name) => owners.backend.has(name));
	if (owned.length > 0) throw new BackendOwnedNameError(owned);
	const file = await readBoundedText(
		path.join(appDirectory, '.env.local'),
		STATIC_READ_LIMIT_BYTES,
		{ noFollow: true }
	);
	if (file.status === 'missing') {
		throw new Error(
			`Populate the app worktree’s .env.local with its declared lane variables: ${envNames.join(', ')}. RN Devtools requires a regular file of at most 256 KiB.`
		);
	}
	if (file.status !== 'ok') {
		throw new Error(
			laneFileProblem(
				'.env.local',
				file,
				'256 KiB',
				' for the variables .rndevtools.json lists in lane.envNames'
			)
		);
	}
	// Reject controls before parsing. Some Node versions truncate at a NUL.
	if (CONTROL_CHARACTER.test(file.text)) {
		throw new Error(
			"The app's .env.local contains a control character. Use a plain text file."
		);
	}
	// An editor may save the file with a byte order mark. Expo's own loader
	// reads past it; parseEnv would take it into the first name.
	const parsed = parseEnv(file.text.replace(/^\uFEFF/, ''));
	const entries = envNames.map((name) => [name, parsed[name] ?? ''] as const);
	const missing = entries
		.filter(([, value]) => !value.trim())
		.map(([name]) => name);
	if (missing.length > 0) {
		throw new Error(
			`App .env.local is missing lane variables: ${missing.join(', ')}. Set them there, or remove them from lane.envNames in .rndevtools.json.`
		);
	}
	return checkedLaneEnv(Object.fromEntries(entries));
}

/**
 * Metro's environment, in this order: the desktop's own environment without
 * the variables a lane must not inherit (STRIPPED_INHERITED_ENV and
 * `stripped`), the app's declared variables, the environment's metroEnv,
 * the lane's checked laneEnv, then the fixed keys every lane needs, which
 * nothing overrides. A declared name is never one a later layer sets
 * (declaredNameProblem). CI is omitted from all layers so development
 * watchers stay enabled. Node is resolved against the resulting PATH before
 * launch.
 */
function metroEnvironment(
	inherited: NodeJS.ProcessEnv,
	projectEnv: Record<string, string>,
	metroEnv: MetroEnvironmentInput['metroEnv'],
	laneEnv: Record<string, string>,
	stripped: (name: string) => boolean
): NodeJS.ProcessEnv {
	const base: NodeJS.ProcessEnv = {};
	for (const [name, value] of Object.entries(inherited)) {
		if (value !== undefined && !stripProjectVariable(name) && !stripped(name)) {
			base[name] = value;
		}
	}
	const environment: NodeJS.ProcessEnv = {
		...base,
		...projectEnv,
		...metroEnv,
		...laneEnv,
		NODE_ENV: 'development',
		EXPO_NO_DOTENV: '1',
		EXPO_NO_INTERACTIVE: '1',
		// Every launch URL and QR code the CLI emits gets the automation
		// parameters, so agents see the app rather than the launcher sheet.
		EXPO_NO_DEV_MENU: '1',
		// Expo advertises every dev server over Bonjour unless CI is set, and
		// lanes unset CI below. A lane's dev client is sent its own Metro's URL
		// and a --localhost Metro serves nobody else, yet the advert tells the
		// network the app's name, slug, bundle identifiers and Expo username,
		// and lists every lane's server in each lane's dev launcher. In
		// @expo/cli 57.0.28 this switch defaults to on outside a WebContainer
		// and is read with getenv's boolish, which takes true, false, 1 or 0
		// (build/src/utils/env.js:276-277); off, announceAsync returns before
		// advertising (build/src/start/server/Bonjour.js:70).
		EXPO_UNSTABLE_BONJOUR: '0',
		// `--localhost` binds whatever "localhost" resolves to; Node's verbatim
		// DNS order picks [::1] on macOS while the dev client rewrites its
		// packager host to 127.0.0.1. Force IPv4 so the app can actually reach
		// its own Metro, after whatever inherited options survived stripping.
		NODE_OPTIONS: [base.NODE_OPTIONS, '--dns-result-order=ipv4first']
			.filter(Boolean)
			.join(' '),
	};
	// Expo's CI mode disables Metro watchers and Fast Refresh. Detached stdio
	// and the noninteractive flags keep this a background development server.
	delete environment.CI;
	// Expo uses these to rewrite the manifest's bundle URL even with
	// --localhost and --port. A lane always loads from its own listener.
	delete environment.EXPO_PACKAGER_PROXY_URL;
	delete environment.REACT_NATIVE_PACKAGER_HOSTNAME;
	return environment;
}

async function resolveMetroEnvironment(
	input: MetroEnvironmentInput,
	inherited: NodeJS.ProcessEnv,
	toolPath: ToolPathResolver
): Promise<NodeJS.ProcessEnv> {
	// Validate before asking the login shell to run its startup files.
	const laneEnv = checkedLaneEnv(input.laneEnv);
	const stripped = childEnvironmentStrip(inherited);
	const projectEnv = await readProjectEnv(input.worktreePath, stripped, {
		metroEnv: new Set(Object.keys(input.metroEnv ?? {})),
		backend: new Set([
			...(input.backendEnvNames ?? []),
			...Object.keys(laneEnv),
		]),
	});
	const env = metroEnvironment(
		inherited,
		projectEnv,
		input.metroEnv,
		laneEnv,
		stripped
	);
	const explicitPath = laneEnv.PATH ?? input.metroEnv?.PATH;
	const searchPath = explicitPath ?? env.PATH;
	const projectNode =
		explicitPath === undefined
			? projectNodeDirectory(input.worktreePath)
			: undefined;
	// Respect an explicitly configured PATH. Otherwise, a workspace's pinned
	// Node can run Expo without waiting for shell discovery.
	env.PATH = projectNode
		? [projectNode, searchPath ?? '/usr/bin:/bin:/usr/sbin:/sbin'].join(
				path.delimiter
			)
		: (explicitPath ?? (await toolPath(searchPath)));
	if (!findNodeDirectory(env.PATH)) throw new Error(NODE_LOOKUP_MESSAGE);
	return env;
}

/**
 * Resolves once the child runs. A spawn that fails (an Expo CLI without its
 * execute bit, an app directory that is gone) is reported on the child's
 * 'error' event after spawn() returned; listening turns it into this start's
 * error instead of an uncaught exception in main. The listener stays: no one
 * else holds a detached Metro's child object.
 */
function spawned(child: MetroChild): Promise<void> {
	return new Promise((resolve, reject) => {
		child.once('spawn', () => resolve());
		child.on('error', reject);
	});
}

/**
 * Metro is detached so it survives the desktop app and so one lane's crash
 * cannot take down the main process. Its output goes to a per-lane log file
 * that the renderer and the agent CLI can tail.
 */
async function startMetro(
	input: MetroLaunchInput,
	spawnProcess: MetroSpawn,
	inherited: NodeJS.ProcessEnv,
	toolPath: ToolPathResolver,
	onExit?: (event: MetroExit) => void
): Promise<number> {
	const expoBinary = resolveExpoBinary(input.worktreePath);
	const env = await resolveMetroEnvironment(input, inherited, toolPath);
	env.RCT_METRO_PORT = String(input.port);
	if (input.androidEmulator)
		env.EXPO_PACKAGER_PROXY_URL = `http://10.0.2.2:${input.port}`;
	const log = openSync(input.logPath, 'a', 0o600);
	try {
		let child: MetroChild;
		try {
			child = spawnProcess(
				expoBinary,
				[
					'start',
					'--dev-client',
					'--localhost',
					'--port',
					String(input.port),
					'--max-workers',
					String(input.maxWorkers ?? 2),
				],
				{
					cwd: input.worktreePath,
					detached: true,
					stdio: ['ignore', log, log],
					env,
				}
			);
		} catch (error) {
			// Node refuses some spawns before it creates a process, and its
			// message then quotes the environment value it refused. Only the
			// code is kept, and not the error, so no value reaches a receipt.
			const code = (error as NodeJS.ErrnoException | undefined)?.code;
			throw new Error(
				`Metro could not start: Node refused to spawn it${
					typeof code === 'string' && SPAWN_ERROR_CODE.test(code)
						? ` (${code})`
						: ''
				}.`
			);
		}
		const startedAt = Date.now();
		child.on('exit', (code, signal) => {
			if (child.pid)
				onExit?.({
					pid: child.pid,
					logPath: input.logPath,
					port: input.port,
					startedAt,
					code,
					signal,
				});
		});
		child.unref();
		try {
			await spawned(child);
		} catch (error) {
			throw new Error(`Metro could not start: ${(error as Error).message}`, {
				cause: error,
			});
		}
		if (!child.pid) throw new Error('Metro did not return a process id.');
		return child.pid;
	} finally {
		closeSync(log);
	}
}

/**
 * Check the exact address in the launch URL. A second packager listening on
 * ::1 at the same port, or a redirect, cannot vouch for this lane's Metro.
 */
async function packagerAnswers(
	port: number,
	probe: PackagerProbe
): Promise<boolean> {
	try {
		const response = await probe(`http://127.0.0.1:${port}/status`, {
			signal: AbortSignal.timeout(METRO_PROBE_TIMEOUT_MS),
			redirect: 'error',
		});
		return (
			response.ok &&
			(await response.text()).trim() === 'packager-status:running'
		);
	} catch {
		return false;
	}
}

/**
 * Avoid unrelated mount stat/readlink calls that can block lsof past the
 * ownership deadline (-b); incomplete reports still fail closed. -b warns on
 * stderr about every mount it avoids, which the runner counts toward the
 * output cap, so -w drops those warnings.
 * Whether `pid` itself holds a listening TCP socket on `port`. Expo serves
 * Metro from the CLI process the lane spawned, so the lane's PID is the
 * listener. lsof exits 1 when the process has no such socket; that, and any
 * failure to run it, reads as "not this lane's Metro".
 */
async function listensOn(
	pid: number,
	port: number,
	runCommand: CommandRunner
): Promise<boolean> {
	try {
		const result = await runCommand(
			LSOF_PATH,
			[
				'-b',
				'-w',
				'-a',
				'-p',
				String(pid),
				`-iTCP@127.0.0.1:${port}`,
				'-sTCP:LISTEN',
				'-n',
				'-P',
				'-Fp',
			],
			{
				timeoutMs: OWNER_PROBE_TIMEOUT_MS,
				maxOutputBytes: OWNER_PROBE_MAX_OUTPUT_BYTES,
			}
		);
		return result.stdout.split('\n').includes(`p${pid}`);
	} catch {
		return false;
	}
}

/**
 * A packager answering on a lane's port is not enough to call the lane
 * ready. After a port race, or with a Metro started by hand, another
 * worktree's packager can answer there, and a dev client sent to it would
 * load the wrong branch. The answer counts only when the lane's own Metro
 * owns the socket; ownership that cannot be proven fails closed.
 */
async function isMetroHealthy(
	port: number,
	pid: number,
	probe: PackagerProbe,
	runCommand: CommandRunner
): Promise<boolean> {
	if (!(await packagerAnswers(port, probe))) return false;
	return listensOn(pid, port, runCommand);
}

/** A directory's device and inode, both unsigned, as lsof prints them. */
type DirectoryIdentity = { device: bigint; inode: bigint };

/** What lsof reports about a process's working directory. */
type ProcessCwd = {
	/** Its path as lsof printed it, in lsof's escapes (see printsPath). */
	printed: string;
	/** Its device and inode; undefined unless lsof printed both. */
	identity: DirectoryIdentity | undefined;
};

/**
 * lsof's -F report on a process's working directory. lsof 4.91 prints the
 * process, the descriptor, then the device in hexadecimal, the inode in
 * decimal and the name, in that order whatever order -F names them in.
 */
const LSOF_CWD_REPORT =
	/^p(\d+)\nfcwd\n(?:D0x([0-9a-f]{1,8})\n)?(?:i(\d{1,20})\n)?n([^\n]+)\n$/;

/**
 * -b skips potentially blocking mount stat/readlink calls, and -w keeps its
 * warning about each mount out of the output cap. The report still must
 * carry the cwd's device and inode, checked against the app directory.
 * The working directory lsof reports for `pid`: its device and inode, and
 * its path as lsof prints it, which the kernel resolved, free of symlinks and
 * spelling each name as the disk stores it. Any other report fails. lsof
 * runs in the C locale whatever the desktop's, so it escapes every non-ASCII
 * byte. A legacy locale prints some bytes raw: in ja_JP.SJIS the backslash
 * of `Á\t` is the second byte of a character, so the path reads as `Á` and
 * a tab, and in fr_FR.ISO8859-1 `Á` and `ā` both read as U+FFFD and `\x81`.
 */
async function processCwd(
	pid: number,
	runCommand: CommandRunner
): Promise<ProcessCwd> {
	const result = await runCommand(
		LSOF_PATH,
		['-b', '-w', '-a', '-p', String(pid), '-d', 'cwd', '-FDin'],
		{
			timeoutMs: OWNER_PROBE_TIMEOUT_MS,
			maxOutputBytes: OWNER_PROBE_MAX_OUTPUT_BYTES,
			environment: { LC_ALL: 'C' },
		}
	);
	const [, reported, device, inode, printed] =
		LSOF_CWD_REPORT.exec(result.stdout) ?? [];
	if (reported !== String(pid) || printed === undefined) {
		throw new Error(`lsof reported no working directory for process ${pid}.`);
	}
	return {
		printed,
		identity:
			device === undefined || inode === undefined
				? undefined
				: { device: BigInt(`0x${device}`), inode: BigInt(inode) },
	};
}

const LSOF_CONTROL_ESCAPES: ReadonlyMap<number, string> = new Map([
	[0x08, '\\b'],
	[0x09, '\\t'],
	[0x0a, '\\n'],
	[0x0c, '\\f'],
	[0x0d, '\\r'],
]);

/**
 * How lsof prints a byte of a name: printable ASCII as itself, except the
 * backslash, which it doubles; a control byte as \b \t \n \f \r, or ^@ to ^_
 * for the others; and every other byte, DEL included, as \xNN. (It prints
 * 0xff as ^?, but no UTF-8 path holds that byte.) A non-ASCII character its
 * locale can print comes out whole instead (see printsPath).
 */
function lsofPrintedByte(byte: number): string {
	if (byte === 0x5c) return '\\\\';
	if (byte >= 0x20 && byte < 0x7f) return String.fromCharCode(byte);
	const control = LSOF_CONTROL_ESCAPES.get(byte);
	if (control !== undefined) return control;
	if (byte < 0x20) return `^${String.fromCharCode(byte | 0x40)}`;
	return `\\x${byte.toString(16).padStart(2, '0')}`;
}

/**
 * Whether `printed`, a path as lsof printed it, is `candidate`. lsof prints a
 * character as it is only when its locale can print it, and otherwise
 * escapes each of its bytes. processCwd runs it in the C locale, which
 * escapes every non-ASCII byte: `À faire` is `\xc3\x80 faire`. A UTF-8 locale
 * prints most characters as they are, but still escapes the ones it cannot
 * print, such as a soft hyphen or a zero-width joiner. The text is read
 * against a candidate rather than decoded on its own because lsof prints a
 * caret as it is: its `^A` is a caret and an A, or the control byte 0x01.
 */
function printsPath(printed: string, candidate: string): boolean {
	let at = 0;
	for (const character of candidate) {
		// Every escape is ASCII, so a non-ASCII character printed as it is
		// cannot be part of one.
		if (
			(character.codePointAt(0) ?? 0) > 0x7f &&
			printed.startsWith(character, at)
		) {
			at += character.length;
			continue;
		}
		for (const byte of Buffer.from(character, 'utf8')) {
			const expected = lsofPrintedByte(byte);
			if (!printed.startsWith(expected, at)) return false;
			at += expected.length;
		}
	}
	return at === printed.length;
}

/**
 * Decodes a run of escaped bytes. It fails on bytes that are no whole
 * character (fatal), which then stay escaped: a single-byte locale can print
 * some bytes of a character raw, which the runner reads back as U+FFFD, and
 * escape the rest. It keeps a leading U+FEFF (ignoreBOM): by default the
 * decoder drops it unseen, and `a\xef\xbb\xbfpp` would read as `app`.
 */
const UTF8 = new TextDecoder('utf-8', { fatal: true, ignoreBOM: true });

/**
 * What a message may not show as it is: controls, format characters such as
 * the bidi overrides and isolates, line and paragraph separators, and the
 * other default-ignorable code points, which render as nothing, such as the
 * combining grapheme joiner, variation selectors and Hangul fillers. Any of
 * them can make a path read as another one.
 */
const UNSAFE_IN_MESSAGE =
	/[\p{Cc}\p{Cf}\p{Zl}\p{Zp}\p{Default_Ignorable_Code_Point}]/u;

/**
 * A path lsof printed, for a message: each run of non-ASCII bytes it escaped
 * read back as UTF-8, and the rest as lsof printed it, a doubled backslash
 * included. Every backslash then starts an escape or ends lsof's `^\` for
 * U+001C, and paths lsof prints apart never read alike. That holds because
 * processCwd runs lsof in the C locale (a UTF-8 one would do too), never in
 * a legacy locale, which can print a backslash or a lone byte raw. `^\` is
 * read as one escape wherever that lets the next `\x`, after any doubled
 * backslashes, start a run: `\xd0\xa0^\\xd0\xb0` is Р, U+001C and а, and
 * `^\\\\xd0\xb0` is U+001C, a backslash and а. Control bytes stay escaped,
 * a run holding a character UNSAFE_IN_MESSAGE names stays escaped whole, and
 * such a character lsof printed raw is escaped as lsof escapes it in the C
 * locale. A UTF-8 locale prints the separators, the combining grapheme
 * joiner, variation selectors and Hangul fillers raw, and a single-byte
 * locale can print each byte of a character as a letter of its own, which
 * the runner reads back as UTF-8: ru_RU.CP866 does so for a bidi override,
 * kk_KZ.PT154 for C1 controls.
 */
function readableLsofPath(printed: string): string {
	return printed.replace(
		/\\\\|\^\\(?=(?:\\\\)*\\x[89a-f][0-9a-f])|(?:\\x[89a-f][0-9a-f])+|[\p{Cc}\p{Cf}\p{Zl}\p{Zp}\p{Default_Ignorable_Code_Point}]/gu,
		(match) => {
			if (match === '\\\\' || match === '^\\') return match;
			if (!match.startsWith('\\x')) {
				return Array.from(Buffer.from(match, 'utf8'), lsofPrintedByte).join('');
			}
			try {
				const decoded = UTF8.decode(
					Buffer.from(match.replaceAll('\\x', ''), 'hex')
				);
				return UNSAFE_IN_MESSAGE.test(decoded) ? match : decoded;
			} catch {
				return match;
			}
		}
	);
}

/**
 * A path for a message, shown as readableLsofPath shows what lsof prints for
 * it in the C locale, so that the lane's own path reads in the same escapes
 * as the one lsof printed beside it: a lane named `a\xef\xbb\xbfpp` shows as
 * `a\\xef\\xbb\\xbfpp`, apart from a directory named a, U+FEFF and pp.
 */
function readablePath(directory: string): string {
	return readableLsofPath(
		Array.from(Buffer.from(directory, 'utf8'), lsofPrintedByte).join('')
	);
}

/**
 * The device and inode of `directory`, as lsof prints a working directory's,
 * or undefined when it is gone (ENOENT). stat(2) resolves the path as the
 * kernel resolved Metro's working directory, through symlinks, letter case
 * and Unicode normalization alike, so its realpath has the same two numbers.
 * A dev_t is 32 bits and lsof prints it unsigned, while Node reads both
 * numbers as signed 64-bit ones: devfs's device, whose high bit is set, reads
 * as negative.
 */
async function directoryIdentity(
	directory: string
): Promise<DirectoryIdentity | undefined> {
	try {
		const { dev, ino } = await stat(directory, { bigint: true });
		return { device: BigInt.asUintN(32, dev), inode: BigInt.asUintN(64, ino) };
	} catch (error) {
		if ((error as NodeJS.ErrnoException).code === 'ENOENT') return undefined;
		throw error;
	}
}

/**
 * A caret escape lsof prints for a control byte from 0x01 to 0x1f other than
 * \b \t \n \f and \r. Each but one is also how it prints a caret followed by
 * that letter or sign: `^A` is 0x01, or a caret and an A. lsof doubles a
 * backslash, so `^\` for 0x1c only begins how it prints a caret and a
 * backslash, `^\\`: `^\\t` is 0x1c and a tab, or a caret, a backslash and a t.
 */
const LSOF_CARET_ESCAPE = /\^[A-GKN-Z[\\\]^_]/;

/**
 * Whether the working directory lsof reported is `appDirectory`: the same
 * device and inode, which no spelling can stand in for, since lsof prints
 * some paths alike (see LSOF_CARET_ESCAPE). Only an app directory that is
 * gone leaves nothing to compare. lsof keeps printing a working directory
 * deleted under its process, so then the path lsof printed must be the app
 * directory as given, with no caret escape that another path prints alike.
 * Throws when it cannot tell.
 */
async function isAppDirectory(
	cwd: ProcessCwd,
	appDirectory: string
): Promise<boolean> {
	const resolved = path.resolve(appDirectory);
	const identity = await directoryIdentity(resolved);
	if (identity === undefined) {
		if (!printsPath(cwd.printed, resolved)) return false;
		if (LSOF_CARET_ESCAPE.test(cwd.printed)) {
			throw new Error(
				"the app directory is gone, and the path lsof printed could be another directory's: lsof prints a control byte as a caret and a letter or sign."
			);
		}
		return true;
	}
	if (cwd.identity === undefined) {
		throw new Error(
			'lsof printed no device and inode for its working directory.'
		);
	}
	return (
		cwd.identity.device === identity.device &&
		cwd.identity.inode === identity.inode
	);
}

/**
 * Whether `printed`, a path lsof printed, reads as `appDirectory`, as given
 * or as its realpath: the kernel spells each name in the path lsof reports as
 * the disk stores it, and so does realpath(3).
 */
async function readsAsAppDirectory(
	printed: string,
	appDirectory: string
): Promise<boolean> {
	const resolved = path.resolve(appDirectory);
	if (printsPath(printed, resolved)) return true;
	try {
		return printsPath(printed, await realpath(resolved));
	} catch {
		return false;
	}
}

/**
 * Proves a Metro belongs to this lane, for adoption and before signalling.
 * PIDs are recycled, so it must still be an Expo or Metro serving the lane's
 * port (its command line carries the `--port` the lane passed) from the
 * lane's app directory (its working directory, by device and inode: Expo and
 * Metro never change it). A PID whose command line is anything else is left
 * alone and throws NotLaneMetroError. One that cannot be inspected fails
 * closed, and so does an Expo or Metro on the port serving from elsewhere:
 * that may be another worktree's, but also the lane's own after its worktree
 * was moved or renamed, which lsof then reports under the new path, or after
 * its app directory was recreated.
 */
async function verifyMetroOwnership(
	pid: number,
	port: number,
	appDirectory: string,
	runCommand: CommandRunner
): Promise<boolean> {
	if (!isProcessRunning(pid)) return false;
	let cwd: ProcessCwd | undefined;
	let servesHere = false;
	try {
		const result = await runCommand(
			'/bin/ps',
			['-p', String(pid), '-o', 'command='],
			{ timeoutMs: COMMAND_PROBE_TIMEOUT_MS, maxOutputBytes: 64 * 1024 }
		);
		if (isLaneMetroCommand(result.stdout, port)) {
			cwd = await processCwd(pid, runCommand);
			servesHere = await isAppDirectory(cwd, appDirectory);
		}
	} catch (error) {
		// A process that exited while it was inspected has nothing to stop.
		if (!isProcessRunning(pid)) return false;
		// Otherwise the PID cannot be proven to be ours. Fail closed and say
		// so: the lane keeps its lease and the operator can stop Metro by hand.
		throw new Error(
			`Could not inspect process ${pid} to confirm it is this lane's Metro (${(error as Error).message}); refusing to stop it. Stop the Metro on port ${port} manually, then stop the lane again.`
		);
	}
	if (cwd === undefined) {
		throw new NotLaneMetroError(
			`Process ${pid} is no longer the Metro serving port ${port}; refusing to stop it.`
		);
	}
	if (!servesHere) {
		// Not proof the lane's Metro is gone, so the lane keeps its lease.
		const lanePath = readablePath(appDirectory);
		throw new Error(
			(await readsAsAppDirectory(cwd.printed, appDirectory))
				? `Process ${pid} is an Expo or Metro on port ${port} serving from another directory than this lane's ${lanePath}, though lsof prints its path the same; refusing to stop it. If the app directory was recreated, it is likely this lane's Metro: stop it manually, then stop the lane again.`
				: `Process ${pid} is an Expo or Metro on port ${port} serving from ${readableLsofPath(cwd.printed)}, not from this lane's ${lanePath}; refusing to stop it. If the worktree was moved or renamed, it is likely this lane's Metro: stop it manually, then stop the lane again.`
		);
	}
	return true;
}

/** Signals only after the same identity proof adoption uses. */
async function stopMetro(
	pid: number,
	port: number,
	appDirectory: string,
	runCommand: CommandRunner,
	force = false
): Promise<void> {
	if (!(await verifyMetroOwnership(pid, port, appDirectory, runCommand)))
		return;
	const signal = force ? 'SIGKILL' : 'SIGTERM';
	try {
		process.kill(-pid, signal);
	} catch {
		process.kill(pid, signal);
	}
}

/**
 * The end of a lane's Metro log. A tail that starts mid-file starts at the
 * next whole line when one follows: a line cut at its head can begin inside
 * a secret whose name was cut off, which no redactor can recognise
 * afterwards. A tail that is all one line is returned as it is.
 */
export async function readLogTail(
	logPath: string,
	maxCharacters: number
): Promise<string> {
	let handle: Awaited<ReturnType<typeof open>> | undefined;
	try {
		const info = await stat(logPath);
		const bytes = Math.min(info.size, METRO_LOG_TAIL_BYTES);
		handle = await open(logPath, 'r');
		const buffer = Buffer.alloc(bytes);
		await handle.read(buffer, 0, bytes, info.size - bytes);
		let text = buffer.toString('utf8');
		let cut = bytes < info.size;
		if (text.length > maxCharacters) {
			text = text.slice(-maxCharacters);
			cut = true;
		}
		const newline = cut ? text.indexOf('\n') : -1;
		return newline === -1 || newline === text.length - 1
			? text
			: text.slice(newline + 1);
	} catch (error) {
		if ((error as NodeJS.ErrnoException).code === 'ENOENT') return '';
		throw error;
	} finally {
		await handle?.close();
	}
}

/**
 * Appends a note to a lane's Metro log: one line, its line breaks and other
 * controls turned into spaces, cut to MAX_LOG_NOTE_LENGTH and marked as the
 * desktop's. Metro writes the log through a descriptor opened for appending,
 * as this one is, so neither overwrites the other. A log that is gone comes
 * back readable by its owner alone, as startMetro creates it.
 */
async function appendLogNote(logPath: string, note: string): Promise<void> {
	const line = note
		.replace(/[\p{Cc}\p{Zl}\p{Zp}]+/gu, ' ')
		.trim()
		.slice(0, MAX_LOG_NOTE_LENGTH);
	await appendFile(logPath, `[RN Devtools] ${line}\n`, { mode: 0o600 });
}

export function createMetroSupervisor({
	runCommand = runSimulatorCommand,
	spawnProcess = spawn,
	probe = fetch,
	environment = process.env,
	toolPath = resolveToolPath,
	onExit,
}: {
	/** The bounded runner `ps` and `lsof` go through. */
	runCommand?: CommandRunner;
	spawnProcess?: MetroSpawn;
	probe?: PackagerProbe;
	/** What a lane's Metro inherits before stripping: the desktop's own env. */
	environment?: NodeJS.ProcessEnv;
	/** The PATH Metro gets in place of the inherited one, so it finds Node. */
	toolPath?: ToolPathResolver;
	onExit?: (event: MetroExit) => void;
} = {}): MetroSupervisorPort {
	return {
		isPortFree,
		checkStart: async (input) => {
			resolveExpoBinary(input.worktreePath);
			await resolveMetroEnvironment(input, environment, toolPath);
		},
		start: (input) =>
			startMetro(input, spawnProcess, environment, toolPath, onExit),
		isHealthy: (port, pid) => isMetroHealthy(port, pid, probe, runCommand),
		isProcessRunning,
		verifyOwnership: (pid, port, appDirectory) =>
			verifyMetroOwnership(pid, port, appDirectory, runCommand),
		stop: (pid, port, appDirectory, options) =>
			stopMetro(pid, port, appDirectory, runCommand, options?.force === true),
		readLogTail,
		appendLogNote,
	};
}

export const metroSupervisor: MetroSupervisorPort = createMetroSupervisor();

/**
 * How long a lane stop waits for Metro to exit after SIGTERM before it kills
 * it. Expo CLI exits as soon as SIGTERM arrives: @expo/cli 57 registers
 * `process.on('SIGTERM', () => process.exit(0))` in build/bin/cli before it
 * runs a command, and Metro 0.84 adds no handler of its own. (The 4 s forced
 * exit in build/src/utils/exit.js, ensureProcessExitsAfterDelay, runs only
 * after `expo export`.) So this is a chosen margin for a main thread that is
 * busy when the signal lands, not a delay Expo asks for; a Metro still
 * running after it is stuck and is killed.
 */
export const METRO_STOP_GRACE_MS = 5_000;
/** How long a stop waits for a killed Metro to be gone. */
export const METRO_KILL_GRACE_MS = 2_000;

/** Release a lease only once the original process is gone. stop proves
 * command, port and cwd again before either signal, even after PID reuse. */
export async function stopOwnedMetro(
	metro: MetroSupervisorPort,
	pid: number,
	port: number,
	worktree: string,
	now: () => number = Date.now
) {
	for (const force of [false, true]) {
		try {
			await metro.stop(pid, port, worktree, force ? { force } : undefined);
		} catch (error) {
			if (error instanceof NotLaneMetroError || !metro.isProcessRunning(pid))
				return true;
			throw error;
		}
		const deadline =
			now() + (force ? METRO_KILL_GRACE_MS : METRO_STOP_GRACE_MS);
		while (metro.isProcessRunning(pid) && now() < deadline) await wait(100);
		if (!metro.isProcessRunning(pid)) return true;
	}
	return false;
}
