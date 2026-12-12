import { z } from 'zod';

const REPOSITORY = 'avad-technologies/rndevtools';
const MAX_FEED_BYTES = 2 * 1024 * 1024;
const VERSION = /^(?:0|[1-9]\d{0,8})\.(?:0|[1-9]\d{0,8})\.(?:0|[1-9]\d{0,8})$/;
const releaseSchema = z.object({
	tag_name: z.string().max(40),
	draft: z.literal(false),
	prerelease: z.boolean(),
	assets: z.array(z.unknown()).max(100),
});
const assetSchema = z.object({
	name: z.string(),
	browser_download_url: z.string(),
	state: z.literal('uploaded'),
	size: z
		.int()
		.positive()
		.max(512 * 1024 * 1024),
	digest: z.string().regex(/^sha256:[a-f0-9]{64}$/),
});

export type DesktopRelease = {
	version: string;
	url: string;
	size: number;
	sha256: string;
};

function desktopRelease(value: unknown): DesktopRelease | undefined {
	const release = releaseSchema.safeParse(value);
	if (!release.success) return;
	const { tag_name: tag, prerelease, assets } = release.data;
	// Desktop previews use desktop-v tags. Plain v tags come from the
	// package release workflow and must have graduated from prerelease.
	const prefix = tag.startsWith('desktop-v') ? 'desktop-v' : 'v';
	if (!tag.startsWith(prefix) || (prefix === 'v' && prerelease)) return;
	const version = tag.slice(prefix.length);
	if (!VERSION.test(version)) return;
	const name = `RN-Devtools-${version}-arm64.dmg`;
	const url = `https://github.com/${REPOSITORY}/releases/download/${tag}/${name}`;
	for (const candidate of assets) {
		const asset = assetSchema.safeParse(candidate);
		if (
			asset.success &&
			asset.data.name === name &&
			asset.data.browser_download_url === url
		) {
			return {
				version,
				url,
				size: asset.data.size,
				sha256: asset.data.digest.slice('sha256:'.length),
			};
		}
	}
	return undefined;
}

/** GitHub's /latest skips the published desktop previews. */
export async function findDesktopRelease(
	currentVersion: string,
	request = fetch
): Promise<DesktopRelease | undefined> {
	if (!VERSION.test(currentVersion)) return;
	const response = await request(
		`https://api.github.com/repos/${REPOSITORY}/releases?per_page=30`,
		{
			credentials: 'omit',
			headers: {
				Accept: 'application/vnd.github+json',
				'User-Agent': 'RN-Devtools',
			},
			redirect: 'error',
			signal: AbortSignal.timeout(10_000),
		}
	);
	if (!response.ok || !response.body) {
		await response.body?.cancel();
		throw new Error('Could not check for RN Devtools releases.');
	}
	const chunks: Uint8Array[] = [];
	let bytes = 0;
	for await (const chunk of response.body) {
		bytes += chunk.byteLength;
		if (bytes > MAX_FEED_BYTES) throw new Error('Release list too large.');
		chunks.push(chunk);
	}
	const releases: unknown = JSON.parse(Buffer.concat(chunks).toString('utf8'));
	if (!Array.isArray(releases) || releases.length > 30) {
		throw new Error('Invalid release list.');
	}
	let latest: DesktopRelease | undefined;
	for (const entry of releases) {
		const release = desktopRelease(entry);
		const previous = latest?.version ?? currentVersion;
		if (
			release &&
			release.version.localeCompare(previous, 'en', { numeric: true }) > 0
		) {
			latest = release;
		}
	}
	return latest;
}
