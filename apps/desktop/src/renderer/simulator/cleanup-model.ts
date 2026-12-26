import type { AgentState } from '../../shared/agent-protocol';
import type { RecipeState } from '../../shared/recipe-protocol';
import {
	type CleanupSimulator,
	MAX_CLEANUP_DELETIONS,
	type SimulatorDeletionResult,
	sameCleanupTarget,
	simulatorInUseText,
	simulatorLastUseText,
} from '../../shared/simulator-cleanup-protocol';
import type { SimulatorState } from '../../shared/simulator-protocol';
import {
	activeRecipeUdids,
	activeSimulatorJobUdids,
	activeSlimmingUdids,
} from '../../shared/simulator-work';
import type { SlimmingState } from '../../shared/slimming-protocol';

/**
 * Changes whenever a row may have to: a Simulator comes, goes, boots, shuts
 * down or is renamed, a lane or claim takes it or lets it go, or work on a
 * shut-down one begins or ends. Work on a running one is left out: that one has
 * to stay either way, and every screenshot would cost another look.
 */
export function cleanupWatchKey({
	simulator,
	holds,
	slimming,
	recipes,
}: {
	simulator: Pick<SimulatorState, 'devices' | 'jobs'>;
	holds: AgentState['holds'];
	slimming: Pick<SlimmingState, 'jobs'>;
	recipes: Pick<RecipeState, 'runs'>;
}): string {
	const { devices } = simulator;
	const working = new Set([
		...activeSimulatorJobUdids(simulator),
		...activeSlimmingUdids(slimming),
		...activeRecipeUdids(recipes),
	]);
	return JSON.stringify([
		devices.map(({ name, state, udid }) => [
			udid,
			name,
			state,
			state === 'shutdown' && working.has(udid.toUpperCase()),
		]),
		Object.entries(holds).map(([udid, { via }]) => [udid, via]),
	]);
}

export const CLEANUP_FILTERS = {
	all: 'All Simulators',
	suggested: 'Suggested',
	unavailable: 'Cannot boot',
	unused30: 'Unused 30+ days',
	unused60: 'Unused 60+ days',
	unused90: 'Unused 90+ days',
	paired: 'Paired',
	inUse: 'In use',
	protected: 'Protected',
} as const;

export type CleanupFilter = keyof typeof CLEANUP_FILTERS;

export function isCleanupSuggestion(row: CleanupSimulator): boolean {
	return Boolean(
		row.suggestion &&
			!row.inUse &&
			!row.protectedFromDeletion &&
			!row.pairedWith &&
			!row.pairedWithUdid
	);
}

/** Age filters only include devices with a known date. A missing runtime
 * can be worth reviewing even on a brand-new Simulator. */
export function filterCleanupRows(
	rows: readonly CleanupSimulator[],
	filter: CleanupFilter,
	query: string,
	now: number
): CleanupSimulator[] {
	const terms = query.toLowerCase().trim().split(/\s+/).filter(Boolean);
	return rows.filter((row) => {
		if (terms.length) {
			const text = [
				row.name,
				row.runtimeName,
				row.udid,
				row.pairedWith,
				row.pairedWithUdid,
			]
				.join(' ')
				.toLowerCase();
			if (!terms.every((term) => text.includes(term))) return false;
		}
		switch (filter) {
			case 'all':
				return true;
			case 'suggested':
				return isCleanupSuggestion(row);
			case 'unavailable':
				return row.isAvailable === false || row.suggestion === 'unavailable';
			case 'protected':
				return Boolean(row.protectedFromDeletion);
			case 'paired':
				return Boolean(row.pairedWith || row.pairedWithUdid);
			case 'inUse':
				return Boolean(
					row.inUse && row.inUse !== 'protected' && row.inUse !== 'paired'
				);
			default: {
				const at = row.lastUsedAt ?? row.createdAt;
				return (
					at !== undefined &&
					now - at >=
						{ unused30: 30, unused60: 60, unused90: 90 }[filter] * 86_400_000
				);
			}
		}
	});
}

/** Keep protected devices last even when looking for the largest targets. */
export function cleanupRows(
	simulators: readonly CleanupSimulator[],
	largestFirst = false
): CleanupSimulator[] {
	return simulators.toSorted(
		(left, right) =>
			Number(Boolean(left.inUse)) - Number(Boolean(right.inUse)) ||
			(largestFirst ? (right.sizeBytes ?? -1) - (left.sizeBytes ?? -1) : 0) ||
			Number(Boolean(right.suggestion)) - Number(Boolean(left.suggestion)) ||
			(left.lastUsedAt ?? left.createdAt ?? 0) -
				(right.lastUsedAt ?? right.createdAt ?? 0) ||
			left.name.localeCompare(right.name, undefined, { numeric: true })
	);
}

/**
 * Keep only unchanged selections across inventory updates. An old selection
 * must not silently come back when another session releases its device.
 */
export function retainedCleanupSelection(
	selected: readonly CleanupSimulator[],
	simulators: readonly CleanupSimulator[],
	unlocking = false
): CleanupSimulator[] {
	const current = new Map(simulators.map((row) => [row.udid, row]));
	return selected
		.flatMap((picked) => {
			const row = current.get(picked.udid);
			if (!row || !sameCleanupTarget(picked, row)) return [];
			if (unlocking)
				return picked.protectedFromDeletion && row.protectedFromDeletion
					? [row]
					: [];
			return !row.inUse &&
				!row.protectedFromDeletion &&
				!picked.protectedFromDeletion
				? [row]
				: [];
		})
		.slice(0, MAX_CLEANUP_DELETIONS);
}

export function cleanupLabel({
	inUse,
	protectedFromDeletion,
	suggestion,
}: CleanupSimulator):
	| { text: string; tone: 'default' | 'info' | 'warning' }
	| undefined {
	if (protectedFromDeletion) return { text: 'Protected', tone: 'info' };
	switch (inUse ?? suggestion) {
		case 'protected':
			return { text: 'Protected', tone: 'info' };
		case 'paired':
			return { text: 'Pair in use', tone: 'default' };
		case 'lane':
			return { text: 'Has a lane', tone: 'default' };
		case 'claim':
			return { text: 'Claimed', tone: 'default' };
		case 'busy':
			return { text: 'Busy', tone: 'default' };
		case 'running':
			return { text: 'Running', tone: 'default' };
		case 'unavailable':
			return { text: 'Cannot boot', tone: 'warning' };
		case 'never-used':
			return { text: 'Never used', tone: 'info' };
		case 'unused':
			return { text: 'Unused', tone: 'info' };
		case undefined:
			return undefined;
	}
}

/** What a row says under the name: its last use, or why it has to stay. */
export function cleanupDetail(
	{
		createdAt,
		inUse,
		lastUsedAt,
		pairedWith,
		isAvailable,
		suggestion,
	}: CleanupSimulator,
	now: number
): string {
	if (inUse !== undefined && inUse !== 'protected')
		return simulatorInUseText(inUse);
	return [
		isAvailable === false && suggestion !== 'unavailable'
			? 'Cannot boot'
			: undefined,
		simulatorLastUseText(lastUsedAt, now),
		createdAt === undefined
			? undefined
			: `created ${new Date(createdAt).toLocaleDateString(undefined, { dateStyle: 'medium' })}`,
		pairedWith === undefined ? undefined : `paired with ${pairedWith}`,
	]
		.filter((part) => part !== undefined)
		.join(' · ');
}

function simulators(count: number): string {
	return `${count} Simulator${count === 1 ? '' : 's'}`;
}

/** What came of a deletion; undefined for one the operator cancelled. */
export function deletionOutcome({
	confirmed,
	deleted,
	failed,
}: Pick<SimulatorDeletionResult, 'confirmed' | 'deleted' | 'failed'>):
	| { title: string; detail: string; failed: boolean }
	| undefined {
	if (!confirmed) return undefined;
	const done =
		deleted.length === 0 ? '' : `Deleted ${simulators(deleted.length)}.`;
	if (!done && failed.length === 0) {
		return {
			title: 'Selected Simulators are no longer present.',
			detail: '',
			failed: false,
		};
	}
	return failed.length === 0
		? { title: done, detail: '', failed: false }
		: {
				title: `${simulators(failed.length)} could not be deleted.`,
				detail: [done, ...failed.map(({ error, name }) => `${name}: ${error}`)]
					.filter(Boolean)
					.join(' '),
				failed: true,
			};
}
