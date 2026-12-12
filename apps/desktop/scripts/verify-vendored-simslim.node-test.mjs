import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import {
	cpSync,
	mkdtempSync,
	readFileSync,
	rmSync,
	symlinkSync,
	writeFileSync,
} from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { afterEach, test } from 'node:test';
import { fileURLToPath } from 'node:url';
import { verifyVendoredSimSlim } from './verify-vendored-simslim.mjs';

const scriptDirectory = path.dirname(fileURLToPath(import.meta.url));
const sourceHelper = path.resolve(
	scriptDirectory,
	'..',
	'native',
	'rndevtools-sim-helper'
);
const temporaryDirectories = [];

afterEach(() => {
	for (const directory of temporaryDirectories.splice(0)) {
		rmSync(directory, { force: true, recursive: true });
	}
});

test('accepts only the anchored reviewed SimSlim patch set', () => {
	assert.deepEqual(verifyVendoredSimSlim(sourceHelper), {
		upstreamVersion: 'v0.16.0',
		upstreamCommit: '364ace333750c62980e13365a8abc1c98fd2135b',
		patchSet: 'rndevtools.1',
		upstreamSourceManifestSha256:
			'eaef517f10003175de281c725eabd0d83c8a6ae14b896fa4b0c5ea268bda2673',
		patchSha256:
			'25f6b0cd7dd7592495c5343d1dc17d73cfbbf3650cb627676533157f70b9a59f',
		vendoredSourceManifestSha256:
			'cdc109bdd20840b12afb762103e5a1a3616483078307eede11410c1b46fc83fc',
		files: 24,
	});
});

test('rejects source tampering even when the checksum manifest is unchanged', () => {
	const helper = copyFixture();
	const clonePath = path.join(
		helper,
		'vendor/github.com/mobai-app/simslim/clone.go'
	);
	writeFileSync(clonePath, `${readFileSync(clonePath, 'utf8')}\n// tampered\n`);
	assert.throws(
		() => verifyVendoredSimSlim(helper),
		/Vendored SimSlim source checksum mismatch/
	);
});

test('the anchored patch reverses the final tree to the anchored upstream base', () => {
	const root = mkdtempSync(
		path.join(tmpdir(), 'rndevtools-simslim-derivation-')
	);
	temporaryDirectories.push(root);
	const finalSource = path.join(
		sourceHelper,
		'vendor/github.com/mobai-app/simslim'
	);
	const reconstructedBase = path.join(root, 'simslim');
	cpSync(finalSource, reconstructedBase, { recursive: true });
	const patchPath = path.join(
		sourceHelper,
		'RNDEVTOOLS_PATCHSET_rndevtools.1.patch'
	);
	const result = spawnSync('git', ['apply', '--reverse', patchPath], {
		cwd: reconstructedBase,
		encoding: 'utf8',
	});
	assert.equal(result.status, 0, result.stderr);
	for (const line of readFileSync(
		path.join(sourceHelper, 'UPSTREAM_SOURCE_SHA256SUMS'),
		'utf8'
	)
		.trim()
		.split('\n')) {
		const match = /^([a-f0-9]{64}) {2}([A-Za-z0-9_.-]+)$/.exec(line);
		assert.ok(match);
		const [, expected, file] = match;
		const actual = createHash('sha256')
			.update(readFileSync(path.join(reconstructedBase, file)))
			.digest('hex');
		assert.equal(actual, expected, file);
	}
});

test('rejects coordinated source and editable checksum-manifest tampering', () => {
	const helper = copyFixture();
	const clonePath = path.join(
		helper,
		'vendor/github.com/mobai-app/simslim/clone.go'
	);
	const checksumPath = path.join(helper, 'VENDORED_SOURCE_SHA256SUMS');
	writeFileSync(clonePath, `${readFileSync(clonePath, 'utf8')}\n// tampered\n`);
	writeFileSync(
		checksumPath,
		readFileSync(checksumPath, 'utf8').replace(
			/^[a-f0-9]{64}( {2}vendor\/github\.com\/mobai-app\/simslim\/clone\.go)$/m,
			`${'0'.repeat(64)}$1`
		)
	);
	assert.throws(
		() => verifyVendoredSimSlim(helper),
		/checksum manifest is not the reviewed rndevtools\.1 manifest/
	);
});

test('rejects a symbolic link in the vendored tree', () => {
	const helper = copyFixture();
	symlinkSync(
		'clone.go',
		path.join(helper, 'vendor/github.com/mobai-app/simslim/clone_link.go')
	);
	assert.throws(
		() => verifyVendoredSimSlim(helper),
		/^Error: Vendored SimSlim source contains a symbolic link: .*\/clone_link\.go$/
	);
});

function copyFixture() {
	const root = mkdtempSync(path.join(tmpdir(), 'rndevtools-vendored-simslim-'));
	temporaryDirectories.push(root);
	const helper = path.join(root, 'rndevtools-sim-helper');
	cpSync(sourceHelper, helper, { recursive: true });
	return helper;
}
