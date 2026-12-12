import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import {
	existsSync,
	mkdirSync,
	mkdtempSync,
	readFileSync,
	rmSync,
	writeFileSync,
} from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import installer from './setup-macos-state.js';

const {
	compareVersions,
	snapshotLanes,
	laneRecoveryCommand,
	laneRecoveryStatus: readStatus,
} = installer;

const lane = {
	id: 'lane-example',
	worktreePath: '/Users/example/project with spaces',
	appPath: '/Users/example/project with spaces/apps/mobile',
	branch: 'feature/example',
	simulatorUdid: 'C4534DDD-7F07-4EC9-AC50-EBA019A9D167',
	environment: 'staging',
	port: 8200,
	metro: 'ready',
	scheme: 'example',
	startedAt: 1,
	lastLaunchedAt: 1,
	agent: { kind: 'claude', sessionId: 'example', lastSeenAt: 1 },
	backendPolicy: 'required',
	backend: {
		status: 'ready',
		stackId: 'abcde123',
		apiUrl: 'http://127.0.0.1:20000',
	},
};

function receipt(lanes, branch = lane.branch) {
	return {
		ok: true,
		result: { lanes, worktrees: [{ path: lane.worktreePath, branch }] },
	};
}

function laneRecoveryStatus(saved, state, simulatorState = 'booted') {
	return readStatus(saved, state, {
		ok: true,
		result: {
			devices: [{ udid: lane.simulatorUdid, state: simulatorState }],
		},
	});
}

test('compares desktop releases numerically and orders prereleases', () => {
	assert.equal(compareVersions('0.2.10', '0.2.9'), 1);
	assert.equal(compareVersions('0.2.0', '0.2.1'), -1);
	assert.equal(compareVersions('0.2.1', '0.2.1'), 0);
	assert.equal(compareVersions('0.2.2-beta.10', '0.2.2-beta.9'), 1);
	assert.equal(compareVersions('0.2.2-beta.10', '0.2.2'), -1);
	assert.throws(() => compareVersions('0.2.1', 'unknown'), /three-part/);
});

test('recovers the original app, lease, backend policy, and owner', () => {
	const { lanes } = snapshotLanes(
		receipt([lane, { ...lane, metro: 'stopped' }]),
	);
	assert.equal(lanes.length, 1);
	const saved = lanes[0];
	assert.deepEqual(laneRecoveryCommand(saved), {
		operation: 'up',
		worktreePath: lane.appPath,
		udid: lane.simulatorUdid,
		preferredPort: 8200,
		environment: 'staging',
		launch: true,
		backend: 'required',
		agent: { kind: 'claude', sessionId: 'example' },
	});
	assert.equal(laneRecoveryStatus(saved, receipt([lane])), 'ready');
	assert.equal(
		laneRecoveryStatus(saved, receipt([{ ...lane, startedAt: 2 }])),
		'pending',
	);
	assert.equal(
		laneRecoveryStatus(saved, receipt([lane]), 'shutdown'),
		'pending',
	);
	assert.equal(
		laneRecoveryStatus(saved, receipt([{ ...lane, metro: 'stopped' }])),
		'pending',
	);
	assert.equal(
		laneRecoveryStatus(saved, receipt([{ ...lane, backend: undefined }])),
		'pending',
	);
	assert.equal(
		laneRecoveryStatus(
			saved,
			receipt([{ ...lane, backend: { ...lane.backend, status: 'starting' } }]),
		),
		'pending',
	);
});

test('refuses changed lane assignments and Supabase endpoints', () => {
	const [saved] = snapshotLanes(receipt([lane])).lanes;
	for (const modified of [
		{ ...lane, port: 8201 },
		{ ...lane, simulatorUdid: '6D018A30-746E-4AD4-A8D8-66B0F678FF41' },
		{ ...lane, appPath: undefined },
		{ ...lane, agent: undefined },
	]) {
		assert.throws(
			() => laneRecoveryStatus(saved, receipt([modified])),
			/changed its lease/,
		);
	}
	assert.throws(() => laneRecoveryStatus(saved, receipt([])), /missing/);
	assert.throws(
		() => laneRecoveryStatus(saved, receipt([lane], 'main')),
		/changed branches/,
	);
	assert.throws(
		() =>
			laneRecoveryStatus(
				saved,
				receipt([
					{ ...lane, backend: { ...lane.backend, stackId: 'abcde456' } },
				]),
			),
		/different Supabase stack/,
	);
	assert.throws(
		() =>
			laneRecoveryStatus(
				saved,
				receipt([
					{
						...lane,
						backend: { ...lane.backend, apiUrl: 'http://127.0.0.1:21000' },
					},
				]),
			),
		/different Supabase API URL/,
	);
});

test('keeps unlaunched desktop-owned lanes unlaunched with their backend off', () => {
	const original = {
		...lane,
		appPath: undefined,
		agent: undefined,
		lastLaunchedAt: undefined,
		backendPolicy: 'off',
		backend: undefined,
	};
	const [saved] = snapshotLanes(receipt([original])).lanes;
	assert.deepEqual(laneRecoveryCommand(saved), {
		operation: 'up',
		worktreePath: lane.worktreePath,
		udid: lane.simulatorUdid,
		preferredPort: 8200,
		environment: 'staging',
		launch: false,
		backend: 'off',
		agent: undefined,
	});
	assert.equal(laneRecoveryStatus(saved, receipt([original])), 'ready');
});

// Exercise the actual lock re-exec, transaction and CLI dispatch in a private
// directory. Stub platform tools in the test copy only. No desktop is opened.
function updateFixture(t) {
	const home = mkdtempSync(join(tmpdir(), 'desktop update '));
	t.after(() => rmSync(home, { recursive: true, force: true }));
	const directory = join(home, 'Applications');
	const app = join(directory, 'RN Devtools.app');
	const native = join(app, 'Contents/Resources/native');
	const cli = join(native, 'rndevtools');
	const script = join(home, 'setup-macos.sh');
	const dmg = join(home, 'update.dmg');
	const trace = join(home, 'trace');
	const source = readFileSync(
		new URL('./setup-macos.sh', import.meta.url),
		'utf8',
	);
	const mocks = `
mock_uname() { echo Darwin; }
mock_sysctl() { echo 1; }
mock_lockf() { shift 4; exec "$@"; }
mock_codesign() { echo "codesign $*" >> "$HOME/trace"; }
mock_spctl() { echo "spctl $*" >> "$HOME/trace"; [[ ! -f "$HOME/reject" ]]; }
mock_hdiutil() { echo "hdiutil $1" >> "$HOME/trace"; }
mock_ditto() { cp -R "$app" "$2"; echo "$CANDIDATE" > "$2/version"; }
mock_plutil() {
    case "$2" in
        CFBundleShortVersionString) if [[ "$8" == "$app/"* ]]; then echo 1.0.0; else echo "$CANDIDATE"; fi ;;
        lanes) echo 0 ;;
        *) return 1 ;;
    esac
}
mock_osascript() {
    echo "$4" >> "$HOME/trace"
    case "$4" in
        status)
            if [[ -f "$HOME/failed-start" && -f "$app/version" ]]; then return 1; fi
            echo running
            ;;
        compare) if [[ "$5" == 1.1.0 ]]; then echo 1; else echo 0; fi ;;
        quit) echo stopped ;;
        snapshot) echo '{"lanes":[]}' ;;
        *) return 1 ;;
    esac
}
`;
	const fixture = source
		.replace('exec /usr/bin/lockf', 'mock_lockf')
		.replaceAll(/\/usr\/s?bin\/(?!env\b|dirname\b|mktemp\b)(\w+)/g, 'mock_$1')
		.replace('(( EUID != 0 ))', 'true');
	writeFileSync(script, mocks + fixture);
	writeFileSync(dmg, '');
	mkdirSync(native, { recursive: true });
	writeFileSync(cli, '#!/bin/bash\necho "cli $1" >> "$HOME/trace"\n', {
		mode: 0o700,
	});
	return {
		home,
		app,
		run(candidate = '1.1.0', version = '1.1.0', ...extra) {
			writeFileSync(trace, '');
			const result = spawnSync(
				'/bin/bash',
				[
					script,
					'--update-only',
					version,
					'--applications-dir',
					directory,
					'--dmg',
					dmg,
					...extra,
				],
				{
					cwd: home,
					env: {
						HOME: home,
						TMPDIR: home,
						PATH: '/usr/bin:/bin',
						CANDIDATE: candidate,
					},
					encoding: 'utf8',
					timeout: 5000,
				},
			);
			return { ...result, trace: readFileSync(trace, 'utf8') };
		},
	};
}

test('desktop updates verify and replace the app without configuring agents', (t) => {
	const { app, run } = updateFixture(t);
	const result = run();
	assert.equal(result.status, 0, result.stderr);
	assert.equal(readFileSync(join(app, 'version'), 'utf8').trim(), '1.1.0');
	assert.match(result.trace, /codesign .*\.dmg\nspctl .*--type open/);
	assert.match(result.trace, /spctl .*--type execute/);
	assert.match(result.trace, /cli lane\nsnapshot\nquit/);
	assert.match(result.trace, /cli jobs/);
	assert.doesNotMatch(result.trace, /cli setup/);
});

test('desktop updates reject stale, mismatched and missing installs before quitting', (t) => {
	const { app, run } = updateFixture(t);
	for (const [result, message] of [
		[run('1.1.0', '1.1'), /three-part version/],
		[run('1.1.0', '1.1.0', '--agents', 'codex'), /cannot be combined/],
		[run('1.0.0', '1.0.0'), /must be newer/],
		[run('1.2.0'), /Expected 1\.1\.0/],
	]) {
		assert.equal(result.status, 1);
		assert.match(result.stderr, message);
		assert.doesNotMatch(result.trace, /quit|cli setup/);
		assert.equal(existsSync(join(app, 'version')), false);
	}
	rmSync(app, { recursive: true });
	assert.match(run().stderr, /existing signed RN Devtools installation/);
});

test('desktop updates keep the existing app after rejection or a failed restart', (t) => {
	const { app, home, run } = updateFixture(t);
	const reject = join(home, 'reject');
	writeFileSync(reject, '');
	const rejected = run();
	assert.equal(rejected.status, 1);
	assert.match(rejected.stderr, /Gatekeeper rejected/);
	assert.doesNotMatch(rejected.trace, /quit|cli setup/);
	rmSync(reject);
	writeFileSync(join(home, 'failed-start'), '');
	const rollback = run();
	assert.equal(rollback.status, 1);
	assert.match(rollback.stderr, /Reopened the previous RN Devtools/);
	assert.match(rollback.trace, /cli jobs/);
	assert.doesNotMatch(rollback.trace, /cli setup/);
	assert.equal(existsSync(join(app, 'version')), false);
});
