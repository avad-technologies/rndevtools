import { describe, expect, it } from 'vitest';
import type { RecipeDefinition, RecipeStep } from '../shared/recipe-protocol';
import {
	recipeNeedsBootedSimulator,
	recipeRequiresRunApproval,
} from './recipe-policy';

function recipe(
	step: RecipeStep,
	overrides: Partial<RecipeDefinition> = {}
): RecipeDefinition {
	return {
		formatVersion: 1,
		id: 'policy-test',
		name: 'Policy test',
		revision: 1,
		createdAt: 1,
		updatedAt: 1,
		defaultConcurrency: 1,
		steps: [step],
		teardown: [],
		...overrides,
	};
}

describe('recipe approval policy', () => {
	it('requires approval for restore-point restore and removal but not capture', () => {
		expect(
			recipeRequiresRunApproval(
				recipe({
					id: 'capture',
					kind: 'restore-point',
					operation: 'capture',
					saveAs: 'before',
				})
			)
		).toBe(false);
		for (const operation of ['restore', 'remove'] as const) {
			expect(
				recipeRequiresRunApproval(
					recipe({
						id: operation,
						kind: 'restore-point',
						operation,
						reference: 'before',
					})
				)
			).toBe(true);
		}
	});
});

describe('whether a recipe can start on a Simulator that is off', () => {
	const wait: RecipeStep = { id: 'wait', kind: 'wait', durationMs: 1_000 };
	const boot: RecipeStep = {
		id: 'boot',
		kind: 'simulator',
		action: { operation: 'device.boot' },
	};
	const shutdown: RecipeStep = {
		id: 'shutdown',
		kind: 'simulator',
		action: { operation: 'device.shutdown' },
	};
	const open: RecipeStep = {
		id: 'open',
		kind: 'simulator',
		action: { operation: 'url.open', url: 'exampleapp://home' },
	};
	const capture: RecipeStep = {
		id: 'capture',
		kind: 'capture',
		format: 'png',
		mask: 'alpha',
	};
	const slim: RecipeStep = {
		id: 'slim',
		kind: 'slimming.mutation',
		operation: 'restore',
	};
	const checkOff: RecipeStep = {
		id: 'check-off',
		kind: 'assert',
		assertion: { condition: 'simulator.state', expected: 'shutdown' },
	};
	const tap: RecipeStep = {
		id: 'tap',
		kind: 'semantic',
		action: { action: 'activate', componentId: 'save' },
	};

	it.each<[string, RecipeStep[], RecipeStep[], boolean]>([
		['opens a link', [open], [], true],
		['takes a screenshot after a pause', [wait, capture], [], true],
		['shuts it down only at the end', [open, shutdown], [shutdown], true],
		['boots it first', [wait, boot, open], [], false],
		['shuts it down first', [shutdown, boot, open], [], false],
		['only slims it', [slim], [], false],
		['only checks that it is off', [checkOff], [], false],
		// The app has to be connected before the first step runs.
		['boots it and then uses the app', [boot, tap], [], true],
		['boots it and cleans up in the app', [boot], [tap], true],
	])('one that %s', (_case, steps, teardown, expected) => {
		expect(recipeNeedsBootedSimulator(recipe(open, { steps, teardown }))).toBe(
			expected
		);
	});
});
