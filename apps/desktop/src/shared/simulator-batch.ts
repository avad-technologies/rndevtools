import type { DeviceHold } from './device-hold';
import type { RecipeState } from './recipe-protocol';
import {
	type IdleSimulatorShutdownState,
	idleProtectionLabel,
} from './simulator-idle-shutdown-protocol';
import type { SimulatorState } from './simulator-protocol';
import {
	activeRecipeUdids,
	activeSimulatorJobUdids,
	activeSlimmingUdids,
} from './simulator-work';
import type { SlimmingState } from './slimming-protocol';

/**
 * Why Select multiple must leave each booted Simulator alone, by uppercase
 * UDID. Main checks the same policy again just before executing a queued
 * shutdown, excluding that shutdown's own job from the active work.
 */
export function batchShutdownBlockers({
	simulator,
	holds,
	lanes,
	slimming,
	recipes,
	idleShutdown,
	ignoreActionId,
}: {
	simulator: Pick<SimulatorState, 'jobs'>;
	holds: Iterable<Pick<DeviceHold, 'simulatorUdid' | 'via'>>;
	lanes: Iterable<{ simulatorUdid: string }>;
	slimming: Pick<SlimmingState, 'jobs'>;
	recipes: Pick<RecipeState, 'runs'>;
	idleShutdown: Pick<IdleSimulatorShutdownState, 'byDevice' | 'keepAwake'>;
	ignoreActionId?: string;
}): Map<string, string> {
	const blocked = new Map<string, string>();
	for (const udid of activeSimulatorJobUdids(simulator, ignoreActionId)) {
		blocked.set(udid, idleProtectionLabel('active-job'));
	}
	for (const udid of activeSlimmingUdids(slimming)) {
		blocked.set(udid, idleProtectionLabel('active-slimming'));
	}
	for (const udid of activeRecipeUdids(recipes)) {
		blocked.set(udid, idleProtectionLabel('active-recipe'));
	}
	for (const udid of idleShutdown.keepAwake) {
		blocked.set(udid.toUpperCase(), idleProtectionLabel('kept-awake'));
	}
	for (const status of Object.values(idleShutdown.byDevice)) {
		// Our own queued job can mask a snooze as "active-job".
		if (
			status.protectionReason === 'kept-awake' ||
			status.snoozedUntil !== undefined
		) {
			blocked.set(status.udid.toUpperCase(), idleProtectionLabel('kept-awake'));
		}
	}
	for (const { simulatorUdid, via } of holds) {
		blocked.set(
			simulatorUdid.toUpperCase(),
			via === 'lane' ? 'Has a lane' : 'Claimed'
		);
	}
	// Lane reservations can appear before the next agent snapshot.
	for (const { simulatorUdid } of lanes) {
		blocked.set(simulatorUdid.toUpperCase(), 'Has a lane');
	}
	return blocked;
}
