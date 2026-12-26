import type { RecipeDefinition, RecipeStep } from '../shared/recipe-protocol';

/** How many steps of each privileged kind a recipe has, teardown included. */
export type RecipeApprovalCounts = {
	mutations: number;
	sensitiveResets: number;
	restorePointChanges: number;
};

export function recipeApprovalCounts(
	recipe: RecipeDefinition
): RecipeApprovalCounts {
	const steps = [...recipe.steps, ...recipe.teardown];
	return {
		mutations: steps.filter((step) => step.kind === 'slimming.mutation').length,
		sensitiveResets: steps.filter(
			(step) =>
				step.kind === 'simulator' &&
				(step.action.operation === 'keychain.reset' ||
					(step.action.operation === 'privacy.update' &&
						step.action.privacyOperation === 'reset'))
		).length,
		restorePointChanges: steps.filter(
			(step) =>
				step.kind === 'restore-point' &&
				(step.operation === 'restore' || step.operation === 'remove')
		).length,
	};
}

export function recipeRequiresRunApproval(recipe: RecipeDefinition): boolean {
	return Object.values(recipeApprovalCounts(recipe)).some((count) => count > 0);
}

function needsConnectedDevice(step: RecipeStep): boolean {
	if (
		['semantic', 'network', 'camera', 'wait-for', 'restore-point'].includes(
			step.kind
		)
	) {
		return true;
	}
	return (
		step.kind === 'assert' &&
		step.assertion.condition !== 'simulator.state' &&
		!(step.assertion.condition === 'connected' && !step.assertion.expected)
	);
}

/** Whether a run fails before its first step unless the app is connected. */
export function recipeNeedsConnectedApp({
	steps,
	teardown,
}: RecipeDefinition): boolean {
	return [...steps, ...teardown].some(needsConnectedDevice);
}

/**
 * Whether a run cannot start on a Simulator that is off: it needs the app, or
 * the first thing it does to the Simulator is not to boot it or shut it down.
 * Slimming works on one that is off.
 */
export function recipeNeedsBootedSimulator(recipe: RecipeDefinition): boolean {
	if (recipeNeedsConnectedApp(recipe)) return true;
	const first = recipe.steps.find(
		({ kind }) => kind === 'simulator' || kind === 'capture'
	);
	return (
		first !== undefined &&
		!(
			first.kind === 'simulator' &&
			(first.action.operation === 'device.boot' ||
				first.action.operation === 'device.shutdown')
		)
	);
}
