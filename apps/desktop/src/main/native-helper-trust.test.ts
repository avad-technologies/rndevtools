import { createHash } from 'node:crypto';
import {
	chmod,
	mkdtemp,
	realpath,
	rm,
	symlink,
	writeFile,
} from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { verifyAgentCli, verifySimulatorHelper } from './native-helper-trust';

const directories: string[] = [];

async function fixture() {
	const directory = await mkdtemp(
		path.join(tmpdir(), 'rndevtools-helper-trust-')
	);
	directories.push(directory);
	const executable = path.join(directory, 'rndevtools-sim-helper');
	const nativeHost = path.join(directory, 'rndevtools-native-host');
	const cli = path.join(directory, 'rndevtools');
	await writeFile(executable, 'simulator helper');
	await writeFile(nativeHost, 'native helper');
	await writeFile(cli, 'agent cli');
	await chmod(executable, 0o755);
	await chmod(nativeHost, 0o755);
	await chmod(cli, 0o755);
	const entry = (name: string, body: string) => ({
		name,
		file: name,
		sha256: createHash('sha256').update(body).digest('hex'),
		size: Buffer.byteLength(body),
	});
	const manifest = {
		schemaVersion: 1,
		platform: 'darwin',
		architecture: 'arm64',
		appVersion: '0.1.0',
		buildCommit: 'a'.repeat(40),
		protocolVersion: 2,
		compatibilityMatrixVersion: '2026-09-03-v2',
		catalog: {
			version: 'simslim-v0.16.0-364ace33-rndevtools.1-presets.3',
			upstreamRepository: 'https://github.com/MobAI-App/simslim',
			upstreamCommit: '364ace333750c62980e13365a8abc1c98fd2135b',
			patchSet: 'rndevtools.1',
			upstreamSourceManifestSha256:
				'eaef517f10003175de281c725eabd0d83c8a6ae14b896fa4b0c5ea268bda2673',
			patchSha256:
				'25f6b0cd7dd7592495c5343d1dc17d73cfbbf3650cb627676533157f70b9a59f',
			vendoredSourceManifestSha256:
				'cdc109bdd20840b12afb762103e5a1a3616483078307eede11410c1b46fc83fc',
		},
		helpers: {
			simulator: entry('rndevtools-sim-helper', 'simulator helper'),
			nativeHost: entry('rndevtools-native-host', 'native helper'),
			cli: entry('rndevtools', 'agent cli'),
		},
	};
	await writeFile(
		path.join(directory, 'manifest.json'),
		JSON.stringify(manifest)
	);
	return { directory, executable };
}

afterEach(async () => {
	await Promise.all(
		directories.splice(0).map((directory) => rm(directory, { recursive: true }))
	);
});

describe('native helper trust', () => {
	it('verifies manifest identity, digest, executable type, and signature', async () => {
		const { directory, executable } = await fixture();
		const canonicalExecutable = await realpath(executable);
		const signatureVerifier = vi.fn(async () => undefined);
		await expect(
			verifySimulatorHelper({
				resourceDirectory: directory,
				appVersion: '0.1.0',
				architecture: 'arm64',
				platform: 'darwin',
				signatureVerifier,
			})
		).resolves.toMatchObject({ executablePath: canonicalExecutable });
		expect(signatureVerifier).toHaveBeenCalledWith(canonicalExecutable);
	});

	it('independently verifies the bundled local agent CLI', async () => {
		const { directory } = await fixture();
		const canonicalCli = await realpath(path.join(directory, 'rndevtools'));
		const signatureVerifier = vi.fn(async () => undefined);
		await expect(
			verifyAgentCli({
				resourceDirectory: directory,
				appVersion: '0.1.0',
				architecture: 'arm64',
				platform: 'darwin',
				signatureVerifier,
			})
		).resolves.toMatchObject({ executablePath: canonicalCli });
		expect(signatureVerifier).toHaveBeenCalledWith(canonicalCli);
	});

	it('rejects digest changes before invoking a helper', async () => {
		const { directory, executable } = await fixture();
		await writeFile(executable, 'changed helper');
		const signatureVerifier = vi.fn(async () => undefined);
		await expect(
			verifySimulatorHelper({
				resourceDirectory: directory,
				appVersion: '0.1.0',
				architecture: 'arm64',
				platform: 'darwin',
				signatureVerifier,
			})
		).rejects.toMatchObject({ kind: 'untrusted' });
		expect(signatureVerifier).not.toHaveBeenCalled();
	});

	it('rejects symbolic-link helper substitution', async () => {
		const { directory, executable } = await fixture();
		await rm(executable);
		await symlink('/usr/bin/true', executable);
		await expect(
			verifySimulatorHelper({
				resourceDirectory: directory,
				appVersion: '0.1.0',
				architecture: 'arm64',
				platform: 'darwin',
				signatureVerifier: async () => undefined,
			})
		).rejects.toMatchObject({ kind: 'untrusted' });
	});
});
