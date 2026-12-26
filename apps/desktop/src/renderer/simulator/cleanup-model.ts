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

/** The Simulators the cleanup suggests, as many as one deletion takes. */
export function suggestedCleanupUdids(
	rows: readonly CleanupSimulator[]
): string[] {
	return rows
		.filter(({ suggestion }) => suggestion !== undefined)
		.slice(0, MAX_CLEANUP_DELETIONS)
		.map(({ udid }) => udid);
}

/**
 * Keep only unchanged selections across inventory updates. An old selection
 * must not silently come back when another session releases its device.
 */
export function deletableSelection(
	selected: readonly CleanupSimulator[],
	simulators: readonly CleanupSimulator[]
): CleanupSimulator[] {
	const current = new Map(simulators.map((row) => [row.udid, row]));
	return selected
		.flatMap((picked) => {
			const row = current.get(picked.udid);
			return row && !row.inUse && sameCleanupTarget(picked, row) ? [row] : [];
		})
		.slice(0, MAX_CLEANUP_DELETIONS);
}

export function cleanupLabel({
	inUse,
	suggestion,
}: CleanupSimulator):
	| { text: string; tone: 'default' | 'info' | 'warning' }
	| undefined {
	switch (inUse ?? suggestion) {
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
	{ createdAt, inUse, lastUsedAt, pairedWith }: CleanupSimulator,
	now: number
): string {
	if (inUse !== undefined) return simulatorInUseText(inUse);
	return [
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
