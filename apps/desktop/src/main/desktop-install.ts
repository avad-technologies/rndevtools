import { spawn } from 'node:child_process';
import { createHash } from 'node:crypto';
import { createWriteStream } from 'node:fs';
import { access, constants, copyFile, mkdtemp, rm } from 'node:fs/promises';
import { homedir, tmpdir } from 'node:os';
import { basename, dirname, join, resolve } from 'node:path';
import { pipeline } from 'node:stream/promises';
import type { DesktopRelease } from './desktop-release';

export function installationDirectory(resources: string): string | undefined {
	const bundle = resolve(resources, '../..');
	if (
		basename(bundle) !== 'RN Devtools.app' ||
		bundle.startsWith('/Volumes/') ||
		bundle.includes('/AppTranslocation/')
	)
		return;
	return dirname(bundle);
}

export async function downloadUpdate(
	release: DesktopRelease,
	destination: string,
	progress: (percent: number) => void,
	signal: AbortSignal,
	request = fetch
): Promise<void> {
	// The release lookup has already matched the exact github.com asset URL.
	const options = {
		credentials: 'omit',
		redirect: 'manual',
		signal: AbortSignal.any([signal, AbortSignal.timeout(300_000)]),
	} as const;
	let response = await request(release.url, options);
	if (response.status === 302) {
		await response.body?.cancel();
		const redirect = new URL(response.headers.get('location') ?? '');
		if (
			redirect.origin !== 'https://release-assets.githubusercontent.com' ||
			redirect.username ||
			redirect.password
		)
			throw new Error('Unexpected asset host.');
		response = await request(redirect, options);
	}
	if (response.status !== 200 || !response.body) {
		await response.body?.cancel();
		throw new Error('Could not download the update.');
	}

	const hash = createHash('sha256');
	let written = 0;
	let last = 0;
	await pipeline(
		response.body,
		async function* (source) {
			for await (const chunk of source) {
				written += chunk.byteLength;
				if (written > release.size) throw new Error('Oversized update.');
				hash.update(chunk);
				yield chunk;
				const percent = Math.floor((written * 100) / release.size);
				if (percent !== last) progress(percent);
				last = percent;
			}
		},
		createWriteStream(destination, { flags: 'wx', mode: 0o600 }),
		{ signal: options.signal }
	);
	if (written !== release.size || hash.digest('hex') !== release.sha256) {
		throw new Error('The update did not match the release.');
	}
}

// setup-macos.sh snapshots lanes and asks the old app to quit only after
// verifying the signed, notarized candidate. Run outside the bundle with no
// pipes back to Electron so the swap and recovery can finish after we exit.
const runInstaller = `
/bin/bash ./setup-macos.sh --update-only "$1" --applications-dir "$2" --dmg "$PWD/release.dmg"
result=$?
/bin/rm -f ./setup-macos.sh ./setup-macos-state.js ./release.dmg
/bin/rmdir "$PWD"
if [ "$result" -ne 0 ] && ! /bin/kill -0 "$3" 2>/dev/null; then
  /usr/bin/osascript -e 'display alert "RN Devtools update needs attention" message "Reopen RN Devtools and check Lanes. The installer kept any unfinished recovery plan in .rndevtools-upgrade beside the app." as warning'
fi
exit "$result"
`;

export async function installDesktopRelease(
	release: DesktopRelease,
	progress: (percent: number) => void,
	installing: () => void,
	signal: AbortSignal,
	resources = process.resourcesPath
): Promise<void> {
	const parent = installationDirectory(resources);
	if (!parent) throw new Error('Unsupported installation.');
	await access(parent, constants.W_OK);
	const directory = await mkdtemp(join(tmpdir(), 'rndevtools-update-'));
	try {
		await downloadUpdate(
			release,
			join(directory, 'release.dmg'),
			progress,
			signal
		);
		for (const file of ['setup-macos.sh', 'setup-macos-state.js']) {
			await copyFile(join(resources, 'updater', file), join(directory, file));
		}
		signal.throwIfAborted();
		installing();
		await new Promise<void>((done, reject) => {
			const child = spawn(
				'/bin/bash',
				[
					'-c',
					runInstaller,
					'rndevtools-update',
					release.version,
					parent,
					String(process.pid),
				],
				{
					cwd: directory,
					detached: true,
					stdio: 'ignore',
					env: {
						HOME: homedir(),
						TMPDIR: tmpdir(),
						PATH: '/usr/bin:/bin:/usr/sbin:/sbin',
					},
				}
			);
			child.once('error', reject);
			child.once('exit', (code) => {
				if (code === 0) done();
				else reject(new Error('Update installation failed.'));
			});
			child.unref();
		});
	} finally {
		// On a successful restart the detached installer cleans up instead.
		await rm(directory, { recursive: true, force: true });
	}
}
