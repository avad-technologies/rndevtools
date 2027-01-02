import { useCallback, useEffect, useState } from 'react';
import {
	createRecipeDefinition,
	type RecipeLane,
} from '@/simulator/recipe-model';
import type {
	RecipeDefinition,
	RecipeStep,
} from '../../shared/recipe-protocol';

type DraftEntry = {
	recipe: RecipeDefinition;
	dirty: boolean;
	original?: RecipeDefinition;
};
const LIMIT = 12;
export function visualCheck(
	id: string,
	now: number,
	bundleIdentifier?: string
): RecipeDefinition {
	const recipe = createRecipeDefinition({
		id,
		now,
		name: 'Visual check · appearance and text size',
	});
	const ui = (
		name: string,
		value: 'large' | 'accessibility-extra-large' | 'light' | 'dark'
	): RecipeStep => ({
		id: name,
		kind: 'simulator',
		action: {
			operation: 'ui.update',
			setting:
				value === 'light' || value === 'dark' ? 'appearance' : 'content_size',
			value,
		},
	});
	const capture = (name: string): RecipeStep => ({
		id: name,
		name,
		kind: 'capture',
		format: 'png',
		mask: 'alpha',
	});
	const wait = (id: string): RecipeStep => ({
		id,
		kind: 'wait',
		durationMs: 1200,
	});
	const locale = (id: string, locale?: string): RecipeStep[] =>
		bundleIdentifier
			? [
					{
						id,
						kind: 'simulator',
						action: {
							operation: 'app.launch',
							bundleIdentifier,
							terminateRunning: true,
							arguments: [],
							...(locale
								? { locale, languages: [locale.split('_')[0] ?? 'en'] }
								: {}),
						},
					},
				]
			: [];
	return {
		...recipe,
		description:
			'Use a disposable target. Cleanup sets light appearance and Large text.' +
			(bundleIdentifier
				? ' Relaunches the app with French, then restores system locale.'
				: ''),
		steps: [
			ui('light', 'light'),
			ui('regular', 'large'),
			wait('settle'),
			capture('baseline'),
			ui('dark', 'dark'),
			ui('larger', 'accessibility-extra-large'),
			...locale('locale', 'fr_FR'),
			wait('render'),
			capture('variant'),
		],
		teardown: [
			ui('reset-theme', 'light'),
			ui('reset-size', 'large'),
			...locale('reset-locale'),
		],
	};
}
export function useRecipeEditor() {
	const [targetUdids, setTargetUdids] = useState<string[]>([]);
	const [drafts, setDrafts] = useState<Record<string, DraftEntry>>({});
	const [selectedRecipeId, setSelectedRecipeId] = useState<string | null>(null);
	const [selectedLane, setSelectedLane] = useState<RecipeLane>('steps');
	const [selectedStepId, setSelectedStepId] = useState<string | null>(null);
	const [localError, setLocalError] = useState<string | null>(null);
	const dirty = Object.values(drafts).some((entry) => entry.dirty);
	useEffect(() => {
		void window.rnDevtools?.setRecipeDirty?.(dirty).catch(() => {
			/* The browser unload guard still protects this window. */
		});
		if (!dirty) return;
		function warn(e: BeforeUnloadEvent) {
			e.preventDefault();
			e.returnValue = true;
		}
		window.addEventListener('beforeunload', warn);
		return () => window.removeEventListener('beforeunload', warn);
	}, [dirty]);
	const full = Object.values(drafts).filter((d) => d.dirty).length >= LIMIT;
	const create = useCallback(
		(recipe: RecipeDefinition) => {
			if (full) {
				setLocalError('Save or discard a draft before creating another.');
				return;
			}
			setDrafts((prev) => ({ ...prev, [recipe.id]: { recipe, dirty: true } }));
			setSelectedRecipeId(recipe.id);
			setSelectedLane('steps');
			setSelectedStepId(recipe.steps[0]?.id ?? null);
			setLocalError(null);
		},
		[full]
	);
	const addAssertion = (componentId: string, append: boolean) => {
		const current = selectedRecipeId ? drafts[selectedRecipeId] : undefined;
		const step: RecipeStep = {
			kind: 'assert',
			id: `assert-${crypto.randomUUID()}`,
			assertion: { condition: 'component.exists', componentId, expected: true },
		};
		if (append && current) {
			const id = current.recipe.id;
			setDrafts((prev) => ({
				...prev,
				[id]: {
					...current,
					dirty: true,
					recipe: { ...current.recipe, steps: [...current.recipe.steps, step] },
				},
			}));
			setSelectedLane('steps');
			setSelectedStepId(step.id);
		} else
			create({
				...createRecipeDefinition({
					id: `recipe-${crypto.randomUUID()}`,
					now: Date.now(),
					name: 'Component check',
				}),
				steps: [step],
			});
		window.location.hash = 'simulator/automation';
	};
	return {
		targetUdids,
		setTargetUdids,
		drafts,
		setDrafts,
		selectedRecipeId,
		setSelectedRecipeId,
		selectedLane,
		setSelectedLane,
		selectedStepId,
		setSelectedStepId,
		localError,
		setLocalError,
		full,
		create,
		addAssertion,
	};
}
