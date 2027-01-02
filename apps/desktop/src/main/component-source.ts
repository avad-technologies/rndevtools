import { realpath, stat } from 'node:fs/promises';
import path from 'node:path';
import { pathToFileURL } from 'node:url';
import type { LaneState } from '../shared/lane-protocol';
import type { DeviceSession, SourceSelection } from '../shared/protocol';

// The caller supplies only ids, a generation, sequence and an index. Even a
// registered app cannot choose a protocol, workspace, executable or argument.
export async function componentSource(
	selection: SourceSelection,
	devices: readonly DeviceSession[],
	state: Pick<LaneState, 'lanes' | 'worktrees'>,
	confirmedUri?: string
) {
	const device = devices.find(
		(d) =>
			d.info.id === selection.deviceId &&
			d.connectedAt === selection.connectedAt &&
			(d.sequence === selection.sequence ||
				(!!confirmedUri && d.sequence > selection.sequence)) &&
			d.status === 'online'
	);
	const info = device?.info;
	if (
		!device ||
		!info?.bundleIdentifier ||
		(info.platform !== 'ios' && info.platform !== 'simulator') ||
		!info.simulatorUdid
	)
		return;
	const matching = state.lanes.filter(
		(l) =>
			l.simulatorUdid.toUpperCase() === info.simulatorUdid?.toUpperCase() &&
			l.bundleIdentifier === info.bundleIdentifier
	);
	const lane = matching[0];
	if (
		matching.length !== 1 ||
		!lane ||
		!state.worktrees.some(
			(w) => w.laneId === lane.id && w.path === lane.worktreePath
		)
	)
		return;
	const targets = device.tools.components.filter(
		(c) => c.id === selection.componentId
	);
	const file = targets[0]?.sourceFiles[selection.index];
	if (
		targets.length !== 1 ||
		!file ||
		file.length > 512 ||
		!file
			.split('/')
			.every((segment) =>
				/^[a-zA-Z0-9_@()[\]-][a-zA-Z0-9_@().[\]-]*$/.test(segment)
			) ||
		!/\.[jt]sx?$/.test(file)
	)
		return;
	const root = await realpath(lane.worktreePath);
	const candidate = path.join(root, file);
	const actual = await realpath(candidate);
	if (
		actual !== candidate ||
		!actual.startsWith(root + path.sep) ||
		!(await stat(actual)).isFile()
	)
		return;
	const uri = `vscode://file${pathToFileURL(actual).pathname}`;
	if (confirmedUri && confirmedUri !== uri) return;
	return {
		file,
		branch: lane.branch,
		uri,
	};
}
