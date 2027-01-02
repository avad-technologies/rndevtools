import { useEffect, useState } from 'react';
import { sessionKey, useDesktopRuntime } from '@/state/desktop-runtime';
import { useLaneRuntime } from '@/state/lane-runtime';
import type { LaneState, LaneView } from '../../shared/lane-protocol';
import type { DeviceSession } from '../../shared/protocol';

export function matchesLane(device: DeviceSession, lane: LaneView) {
	return (
		(device.info.platform === 'ios' || device.info.platform === 'simulator') &&
		!!lane.bundleIdentifier &&
		device.info.bundleIdentifier === lane.bundleIdentifier &&
		device.info.simulatorUdid?.toUpperCase() ===
			lane.simulatorUdid.toUpperCase()
	);
}
export function identityFor(
	device: DeviceSession,
	state: Pick<LaneState, 'lanes' | 'worktrees'>
) {
	const info = device.info;
	const matches = state.lanes.filter((l) => matchesLane(device, l));
	const lane = matches.length === 1 ? matches[0] : undefined;
	const repo =
		lane &&
		state.worktrees.find(
			(w) => w.path === lane.worktreePath && w.laneId === lane.id
		)?.repositoryRoot;
	const scope =
		repo && info.bundleIdentifier && lane
			? JSON.stringify([
					repo,
					info.bundleIdentifier,
					lane.environment,
					info.variant ?? null,
				])
			: null;
	return {
		lane,
		scope,
		name:
			info.display?.shortName ??
			info.bundleIdentifier?.split('.').at(-1) ??
			info.name,
		environment: info.display?.environment ?? info.variant ?? lane?.environment,
	};
}

const memory = new Map<string, string>();
function read(key: string, persist: boolean) {
	if (memory.has(key)) return memory.get(key);
	if (persist)
		try {
			return localStorage.getItem(key) ?? undefined;
		} catch {}
	return undefined;
}
// Never persist unscoped settings, search strings, device ids or absolute paths.
export function useInspectionPreference(
	feature: 'restore' | 'network' | 'display'
) {
	const { selectedDevice: device } = useDesktopRuntime();
	const { state } = useLaneRuntime();
	const scope = device ? identityFor(device, state).scope : null;
	const [digest, setDigest] = useState<{ scope: string; hash: string } | null>(
		null
	);
	useEffect(() => {
		if (!scope) return;
		let current = true;
		void crypto.subtle
			.digest('SHA-256', new TextEncoder().encode(scope))
			.then((bytes) => {
				if (current)
					setDigest({
						scope,
						hash: Array.from(new Uint8Array(bytes), (n) =>
							n.toString(16).padStart(2, '0')
						).join(''),
					});
			})
			.catch(() => {
				if (current) setDigest({ scope, hash: '' });
			});
		return () => {
			current = false;
		};
	}, [scope]);
	const ready = !scope || digest?.scope === scope;
	const hash = digest?.scope === scope ? digest.hash : '';
	const key =
		'rndevtools.desktop.v1.' +
		feature +
		'.' +
		(hash || (device ? sessionKey(device) : 'none'));
	const [, refresh] = useState(0);
	function save(value: string) {
		if (!ready) return;
		if (memory.size >= 60) memory.delete(memory.keys().next().value ?? '');
		memory.set(key, value);
		if (hash)
			try {
				localStorage.setItem(key, value);
			} catch {
				refresh((n) => n + 1);
				return false;
			}
		refresh((n) => n + 1);
		return !!hash;
	}
	return {
		key,
		ready,
		value: ready ? read(key, !!hash) : undefined,
		persistent: !!hash,
		save,
	};
}
