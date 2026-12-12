import { createHash } from 'node:crypto';
import { mkdir, mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type { UpdateState } from '../shared/update-protocol';
import {
	downloadUpdate,
	installationDirectory,
	installDesktopRelease,
} from './desktop-install';
import { DesktopUpdater } from './desktop-updater';

const release = {
	version: '1.0.1',
	url: 'https://github.com/avad-technologies/rndevtools/releases/download/desktop-v1.0.1/RN-Devtools-1.0.1-arm64.dmg',
	size: 3,
	sha256: createHash('sha256').update('dmg').digest('hex'),
};
const available = { status: 'available', version: release.version };
const hour = 60 * 60 * 1000;

describe('desktop update lifecycle', () => {
	const publish = vi.fn<(state: UpdateState) => void>();
	const lookup = vi.fn(async () => release);
	const install = vi.fn<typeof installDesktopRelease>();
	let updater: DesktopUpdater;
	beforeEach(() => {
		vi.useFakeTimers();
		updater = new DesktopUpdater('1.0.0', publish, lookup, install);
	});
	afterEach(() => {
		updater.stop();
		vi.useRealTimers();
		vi.resetAllMocks();
	});

	it('checks again on long-running desktops and tolerates a transient outage', async () => {
		const confirm = vi.fn();
		await updater.request(confirm);
		expect(confirm).not.toHaveBeenCalled();
		await updater.check();
		expect(updater.state).toEqual(available);
		lookup.mockRejectedValueOnce(new Error('Offline'));
		await vi.advanceTimersByTimeAsync(6 * hour);
		expect(updater.state).toEqual(available);
		await vi.advanceTimersByTimeAsync(hour);
		expect(lookup).toHaveBeenCalledTimes(3);
		updater.stop();
		await vi.advanceTimersByTimeAsync(6 * hour);
		expect(lookup).toHaveBeenCalledTimes(3);
	});

	it('confirms in main, ignores repeated presses and keeps the offer on cancel', async () => {
		await updater.check();
		const confirm = vi.fn(async () => false);
		await Promise.all([updater.request(confirm), updater.request(confirm)]);
		expect(confirm).toHaveBeenCalledExactlyOnceWith('1.0.1');
		expect(install).not.toHaveBeenCalled();
		expect(updater.state).toEqual(available);
	});

	it('reports bounded progress, allows retry, and never passes raw failures to the renderer', async () => {
		await updater.check();
		const yes = async () => true;
		install
			.mockRejectedValueOnce(new Error('private error'))
			.mockImplementationOnce(async (selected, progress, installing) => {
				expect(selected).toEqual(release);
				progress(64);
				installing();
				throw new Error('/private/path');
			});
		expect(await updater.request(yes)).toEqual({
			status: 'failed',
			version: '1.0.1',
			step: 'download',
		});
		expect(await updater.request(yes)).toEqual({
			status: 'failed',
			version: '1.0.1',
			step: 'install',
		});
		expect(publish).toHaveBeenCalledWith({
			status: 'downloading',
			version: '1.0.1',
			percent: 64,
		});
		expect(publish).toHaveBeenCalledWith({
			status: 'installing',
			version: '1.0.1',
		});
		expect(JSON.stringify(publish.mock.calls)).not.toContain('private');
		await updater.request(yes);
		expect(updater.state).toEqual({ status: 'idle' });
	});

	it('does not start the installer if shutdown wins the confirmation race', async () => {
		await updater.check();
		const pending = updater.request(async () => true);
		updater.stop();
		await pending;
		expect(install).not.toHaveBeenCalled();
	});
});

describe('macOS update handoff', () => {
	let root: string;
	const signal = new AbortController().signal;
	beforeEach(async () => {
		root = await mkdtemp(join(tmpdir(), 'update test '));
	});
	afterEach(async () => {
		vi.unstubAllGlobals();
		vi.unstubAllEnvs();
		await rm(root, { recursive: true, force: true });
	});

	it('targets the current installation only', () => {
		const suffix = 'RN Devtools.app/Contents/Resources';
		expect(installationDirectory(join(root, suffix))).toBe(root);
		expect(
			installationDirectory(join('/Volumes/Disk', suffix))
		).toBeUndefined();
		expect(
			installationDirectory(join('/private/AppTranslocation/id/d', suffix))
		).toBeUndefined();
		expect(
			installationDirectory('/Applications/Other.app/Contents/Resources')
		).toBeUndefined();
	});

	it('streams the GitHub asset and verifies the exact length and digest', async () => {
		const asset = 'https://release-assets.githubusercontent.com/release';
		const request = vi
			.fn<typeof fetch>()
			.mockResolvedValueOnce(Response.redirect(asset))
			.mockResolvedValueOnce(new Response('dmg'));
		const file = join(root, 'update.dmg');
		const progress = vi.fn();
		await downloadUpdate(release, file, progress, signal, request);
		expect(request).toHaveBeenLastCalledWith(
			new URL(asset),
			expect.objectContaining({ credentials: 'omit', redirect: 'manual' })
		);
		expect(progress).toHaveBeenLastCalledWith(100);
		expect(await readFile(file, 'utf8')).toBe('dmg');
	});

	it('rejects foreign redirects, truncated or oversized files and mismatched hashes', async () => {
		for (const [index, response] of [
			Response.redirect('https://example.com/dmg'),
			new Response('dm'),
			new Response('dmgx'),
			new Response('bad'),
			new Response(null, { status: 404 }),
		].entries()) {
			const request = vi.fn(async () => response);
			await expect(
				downloadUpdate(
					release,
					join(root, String(index)),
					vi.fn(),
					signal,
					request
				)
			).rejects.toThrow();
			expect(request).toHaveBeenCalledTimes(1);
		}
	});

	it.skipIf(process.platform === 'win32')(
		'hands off only the staged files and exact parent, outside the app and without setup overrides',
		async () => {
			const resources = join(root, 'RN Devtools.app/Contents/Resources');
			const scripts = join(resources, 'updater');
			await mkdir(scripts, { recursive: true });
			await writeFile(join(scripts, 'setup-macos-state.js'), 'state');
			await writeFile(
				join(scripts, 'setup-macos.sh'),
				`
			set -eu
			[[ "$1" == --update-only && "$2" == 1.0.1 && "$3" == --applications-dir && "$5" == --dmg && "$#" == 6 ]]
			[[ "$PWD" != "$4"/* && -z "${'$'}{RNDEVTOOLS_SETUP_LOCK-}" && -f ./setup-macos-state.js ]]
			cat "$6" > "$4/received"
		`
			);
			vi.stubEnv('RNDEVTOOLS_SETUP_LOCK', 'inherited');
			vi.stubGlobal('fetch', async () => new Response('dmg'));
			const installing = vi.fn();
			await installDesktopRelease(
				release,
				vi.fn(),
				installing,
				signal,
				resources
			);
			expect(installing).toHaveBeenCalledOnce();
			expect(await readFile(join(root, 'received'), 'utf8')).toBe('dmg');
		}
	);
});
