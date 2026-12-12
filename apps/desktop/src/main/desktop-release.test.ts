import { describe, expect, it, vi } from 'vitest';
import { findDesktopRelease } from './desktop-release';

const sha256 = 'a'.repeat(64);

function preview(version: string, prefix = 'desktop-v') {
	const tag = `${prefix}${version}`;
	const name = `RN-Devtools-${version}-arm64.dmg`;
	return {
		tag_name: tag,
		draft: false,
		prerelease: true,
		assets: [
			{
				name,
				browser_download_url: `https://github.com/avad-technologies/rndevtools/releases/download/${tag}/${name}`,
				state: 'uploaded',
				size: 138_790_903,
				digest: `sha256:${sha256}`,
			},
		],
	};
}

describe('desktop release discovery', () => {
	it('finds the newest public desktop preview numerically without GitHub credentials', async () => {
		const request = vi.fn(async () =>
			Response.json([preview('0.2.9'), preview('0.10.0'), preview('0.3.0')])
		);
		await expect(findDesktopRelease('0.2.1', request)).resolves.toEqual({
			version: '0.10.0',
			url: 'https://github.com/avad-technologies/rndevtools/releases/download/desktop-v0.10.0/RN-Devtools-0.10.0-arm64.dmg',
			size: 138_790_903,
			sha256,
		});
		expect(request).toHaveBeenCalledWith(
			'https://api.github.com/repos/avad-technologies/rndevtools/releases?per_page=30',
			expect.objectContaining({
				credentials: 'omit',
				redirect: 'error',
				signal: expect.any(AbortSignal),
			})
		);
	});

	it('accepts stable workflow tags only with the matching macOS asset', async () => {
		const stable = { ...preview('1.0.0', 'v'), prerelease: false };
		const request = async () =>
			Response.json([
				preview('2.0.0', 'v'),
				{ ...preview('2.1.0', 'v'), prerelease: false, assets: [] },
				stable,
			]);
		expect((await findDesktopRelease('0.99.1', request))?.version).toBe(
			'1.0.0'
		);
	});

	it('ignores drafts, unsupported tags, downgrades and damaged or foreign assets', async () => {
		const release = preview('1.2.3');
		const request = async () =>
			Response.json([
				null,
				{},
				preview('0.2.0'),
				preview('0.2.1'),
				preview('1.0.0-local'),
				preview('1.0.0+build'),
				preview('01.0.0'),
				preview('2.0.0', 'other-v'),
				{ ...release, draft: true },
				{
					...release,
					assets: [
						...preview('1.2.4').assets,
						...[
							{ name: 'RN-Devtools-1.2.3-x64.dmg' },
							{ browser_download_url: 'https://example.com/file.dmg' },
							{ size: 0 },
							{ size: 1024 ** 3 },
							{ state: 'starter' },
							{ digest: null },
							{ digest: 'sha256:abcd' },
						].map((fields) => ({ ...release.assets[0], ...fields })),
					],
				},
			]);
		await expect(findDesktopRelease('0.2.1', request)).resolves.toBeUndefined();
	});

	it('avoids checking an unversioned development build', async () => {
		const request = vi.fn(async () => Response.json([]));
		await expect(
			findDesktopRelease('0.2.1-dev', request)
		).resolves.toBeUndefined();
		expect(request).not.toHaveBeenCalled();
	});

	it('distinguishes bad responses and oversized streams from no updates', async () => {
		for (const response of [
			new Response(null, { status: 403 }),
			Response.json({}),
			new Response(`[]${' '.repeat(2 * 1024 * 1024)}`),
		]) {
			await expect(
				findDesktopRelease('0.2.1', async () => response)
			).rejects.toThrow();
		}
	});
});
