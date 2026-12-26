import { mkdir, mkdtemp, rm, symlink, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { readDisabledServices } from './slimming-overrides';

const UDID = 'AAAAAAAA-BBBB-CCCC-DDDD-EEEEEEEEEEEE';
let root = '';
let file = '';

beforeEach(async () => {
	root = await mkdtemp(path.join(tmpdir(), 'rndevtools-overrides-'));
	const directory = path.join(
		root,
		`com.apple.CoreSimulator.SimDevice.${UDID}`
	);
	await mkdir(directory);
	file = path.join(directory, 'disabled.plist');
});

afterEach(async () => {
	await rm(root, { force: true, recursive: true });
});

function plist(entries: Record<string, boolean>): string {
	return `<?xml version="1.0" encoding="UTF-8"?>
<!DOCTYPE plist PUBLIC "-//Apple//DTD PLIST 1.0//EN" "http://www.apple.com/DTDs/PropertyList-1.0.dtd">
<plist version="1.0">
<dict>
${Object.entries(entries)
	.map(([label, off]) => `\t<key>${label}</key>\n\t<${off}/>`)
	.join('\n')}
</dict>
</plist>
`;
}

describe('readDisabledServices', () => {
	it('returns only the services that are off', async () => {
		await writeFile(
			file,
			plist({
				'com.example.on': false,
				'com.example.off': true,
				'com.example.also-off': true,
			})
		);
		expect(await readDisabledServices(UDID.toLowerCase(), root)).toEqual(
			new Set(['com.example.off', 'com.example.also-off'])
		);
	});

	it('reads a cleared directory as no overrides', async () => {
		expect(await readDisabledServices(UDID, root)).toEqual(new Set());
		await rm(path.dirname(file), { recursive: true });
		expect(await readDisabledServices(UDID, root)).toEqual(new Set());
	});

	it('accepts both empty dictionary forms and explicitly enabled services', async () => {
		for (const text of [
			plist({}),
			'<plist version="1.0"><dict/></plist>',
			plist({ 'com.example.on': false }),
		]) {
			await writeFile(file, text);
			expect(await readDisabledServices(UDID, root)).toEqual(new Set());
		}
	});

	it('never reports cleared overrides from a partial or malformed dictionary', async () => {
		for (const text of [
			'<plist version="1.0"><dict>',
			plist({ 'com.example.off': true }).replace('</plist>', ''),
			'<plist><array/></plist>',
			'<plist><dict><key>com.example.off</key></dict></plist>',
			'<plist><dict><key>com.example.off</key><integer>1</integer></dict></plist>',
			'<plist><dict><key>x</key><false/><key>x</key><true/></dict></plist>',
			plist({ 'com.example.off': true }).replace('<true/>', '<true/><bogus/>'),
			`${plist({})}trailing data`,
		]) {
			await writeFile(file, text);
			expect(await readDisabledServices(UDID, root)).toBeUndefined();
		}
	});

	it('claims nothing about what it cannot understand', async () => {
		await writeFile(file, 'bplist00');
		expect(await readDisabledServices(UDID, root)).toBeUndefined();
		await writeFile(file, plist({}).padEnd(1024 * 1024 + 1));
		expect(await readDisabledServices(UDID, root)).toBeUndefined();
		await rm(file);
		await writeFile(path.join(root, 'elsewhere'), plist({}));
		await symlink(path.join(root, 'elsewhere'), file);
		expect(await readDisabledServices(UDID, root)).toBeUndefined();
		expect(await readDisabledServices('../elsewhere', root)).toBeUndefined();
	});
});
