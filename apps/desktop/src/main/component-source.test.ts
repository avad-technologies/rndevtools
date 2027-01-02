import { mkdir, mkdtemp, rm, symlink, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { expect, it } from 'vitest';
import { createDemoDevice } from '../shared/demo-data';
import type { LaneView } from '../shared/lane-protocol';
import { sourceSelectionSchema } from '../shared/protocol';
import { componentSource } from './component-source';

it('accepts only current registered source within the exact checkout', async () => {
	const root = await mkdtemp(path.join(tmpdir(), 'desktop-source-'));
	try {
		const worktreePath = path.join(root, 'my project');
		await mkdir(worktreePath);
		await writeFile(path.join(worktreePath, 'index.tsx'), '');
		await writeFile(path.join(root, 'outside.ts'), '');
		await symlink(
			path.join(root, 'outside.ts'),
			path.join(worktreePath, 'alias.ts')
		);
		const d = createDemoDevice();
		d.status = 'online';
		const target = d.tools.components[0];
		if (!target) throw Error('fixture');
		const bundleIdentifier = 'com.example.test',
			simulatorUdid = '5c097f0d-cbe3-4f03-9658-756e64d50cdb';
		Object.assign(d.info, { bundleIdentifier, simulatorUdid });
		const lane: LaneView = {
			id: `lane-${simulatorUdid}`,
			branch: 'main',
			worktreePath,
			bundleIdentifier,
			simulatorUdid,
			metro: 'ready',
			port: 8081,
			environment: 'dev',
			startedAt: 1,
			logPath: '/tmp/log',
		};
		const state = {
			lanes: [lane],
			worktrees: [
				{
					path: worktreePath,
					repositoryRoot: root,
					laneId: lane.id,
					branch: 'main',
					dirty: false,
				},
			],
		};
		const selection = {
			deviceId: d.info.id,
			componentId: target.id,
			index: 0,
			connectedAt: d.connectedAt,
			sequence: d.sequence,
		};
		expect(
			sourceSelectionSchema.safeParse({ ...selection, path: 'index.tsx' })
				.success
		).toBe(false);
		const resolve = () => componentSource(selection, [d], state);
		for (const file of [
			'alias.ts',
			'../outside.ts',
			'/etc/file.ts',
			'hello\n.ts',
			'.env',
			'foo.command',
			'file.ts?abc',
			'x%2f.ts',
		]) {
			target.sourceFiles = [file];
			expect(await resolve()).toBeUndefined();
		}
		target.sourceFiles = ['index.tsx'];
		expect((await resolve())?.uri).toMatch(
			/^vscode:\/\/file.*my%20project\/index.tsx$/
		);
		const confirmed = await resolve();
		d.sequence++;
		expect(await resolve()).toBeUndefined();
		expect(
			await componentSource(selection, [d], state, confirmed?.uri)
		).toEqual(confirmed);
		expect(
			await componentSource(selection, [d], state, 'vscode://file/other.ts')
		).toBeUndefined();
		d.sequence--;
		d.info.bundleIdentifier = 'com.example.wrong';
		expect(await resolve()).toBeUndefined();
		d.info.bundleIdentifier = bundleIdentifier;
		d.connectedAt++;
		expect(await resolve()).toBeUndefined();
	} finally {
		await rm(root, { force: true, recursive: true });
	}
});
