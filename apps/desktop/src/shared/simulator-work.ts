import type { RecipeState } from './recipe-protocol';
import type {
	SimulatorDevice,
	SimulatorJob,
	SimulatorState,
} from './simulator-protocol';
import type { SlimmingState } from './slimming-protocol';

// A screen resource may be polled in the background even when nobody is there.
export const PASSIVE_CAPTURE_ACTION_PREFIX = 'passive-capture-';

export function isPassiveCapture(job: SimulatorJob): boolean {
	return (
		job.kind === 'capture.screenshot' &&
		job.actionId.startsWith(PASSIVE_CAPTURE_ACTION_PREFIX)
	);
}

const ACTIVE_SIMULATOR_JOB_STATUSES = new Set<SimulatorJob['status']>([
	'queued',
	'preflight',
	'running',
	'verifying',
	'rolling-back',
]);
const ACTIVE_RECIPE_RUN_STATUSES = new Set<
	RecipeState['runs'][number]['status']
>(['queued', 'needs-approval', 'resolving', 'running', 'cancelling']);

export function isActiveSimulatorJob(job: SimulatorJob): boolean {
	return ACTIVE_SIMULATOR_JOB_STATUSES.has(job.status);
}

/** Upper-cased UDIDs with an unfinished Simulator job, recordings included. */
export function activeSimulatorJobUdids(
	state: Pick<SimulatorState, 'jobs'>,
	ignoreActionId?: string
): Set<string> {
	const udids = new Set<string>();
	for (const job of state.jobs) {
		if (!job.deviceUdid || !isActiveSimulatorJob(job)) continue;
		if (ignoreActionId !== undefined && job.actionId === ignoreActionId) {
			continue;
		}
		udids.add(job.deviceUdid.toUpperCase());
	}
	return udids;
}

/** Upper-cased UDIDs an unfinished Slimming job targets. */
export function activeSlimmingUdids(
	state: Pick<SlimmingState, 'jobs'> | undefined
): Set<string> {
	const udids = new Set<string>();
	if (!state) return udids;
	for (const job of state.jobs) {
		if (job.finishedAt !== undefined) continue;
		for (const target of job.targets) {
			udids.add(target.simulatorUdid.toUpperCase());
		}
	}
	return udids;
}

/** Upper-cased UDIDs an unfinished Recipe run targets. */
export function activeRecipeUdids(
	state: Pick<RecipeState, 'runs'> | undefined
): Set<string> {
	const udids = new Set<string>();
	if (!state) return udids;
	for (const run of state.runs) {
		if (
			run.finishedAt !== undefined ||
			!ACTIVE_RECIPE_RUN_STATUSES.has(run.status)
		) {
			continue;
		}
		for (const udid of run.targetUdids) {
			udids.add(udid.toUpperCase());
		}
	}
	return udids;
}

/** Duplicate names are common across iOS versions. Keep each target identifiable. */
export function simulatorDisplayNames(
	devices: readonly Pick<SimulatorDevice, 'name' | 'udid'>[]
): Map<string, string> {
	const seen = new Set<string>();
	const duplicates = new Set<string>();
	for (const { name } of devices) {
		if (seen.has(name)) duplicates.add(name);
		seen.add(name);
	}
	return new Map(
		devices.map(({ name, udid }) => [
			udid.toUpperCase(),
			duplicates.has(name) ? `${name} · ${udid.slice(0, 8)}` : name,
		])
	);
}
