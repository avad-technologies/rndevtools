import { useCallback, useEffect, useRef, useState } from 'react';
import { errorText } from '@/lib/runtime-action';
import type {
	SimulatorCleanupBridge,
	SimulatorCleanupInventory,
	SimulatorDeletionResult,
} from '../../shared/simulator-cleanup-protocol';

function resolveBridge(): SimulatorCleanupBridge | undefined {
	if (typeof window === 'undefined') return undefined;
	const candidate = window.rnDevtools as
		| Partial<SimulatorCleanupBridge>
		| undefined;
	return typeof candidate?.getSimulatorCleanup === 'function' &&
		typeof candidate.deleteSimulators === 'function' &&
		typeof candidate.setSimulatorDeletionProtection === 'function'
		? (candidate as SimulatorCleanupBridge)
		: undefined;
}

export type SimulatorCleanup = {
	/** False in a browser, which has no Simulators to clean up. */
	isAvailable: boolean;
	/** Undefined until the first look has ended. */
	inventory: SimulatorCleanupInventory | undefined;
	error: string | null;
	isLoading: boolean;
	isDeleting: boolean;
	isSaving: boolean;
	setProtection: (
		udids: readonly string[],
		protectedFromDeletion: boolean
	) => Promise<boolean>;
	reload: () => Promise<void>;
	/** Asks, then deletes; undefined when the request itself failed. */
	deleteSimulators: (
		udids: readonly string[]
	) => Promise<SimulatorDeletionResult | undefined>;
};

/** Every Simulator with its last use and size, read again once `watched` changes. */
export function useSimulatorCleanup(watched: string): SimulatorCleanup {
	const [bridge] = useState(resolveBridge);
	const [inventory, setInventory] = useState<SimulatorCleanupInventory>();
	const [error, setError] = useState<string | null>(null);
	const [isLoading, setIsLoading] = useState(false);
	const [isDeleting, setIsDeleting] = useState(false);
	const [isSaving, setIsSaving] = useState(false);
	const latestLook = useRef(0);
	const writing = useRef(false);
	const needsReload = useRef(false);

	const reload = useCallback(async () => {
		if (!bridge) return;
		if (writing.current) {
			needsReload.current = true;
			return;
		}
		latestLook.current += 1;
		const look = latestLook.current;
		setIsLoading(true);
		try {
			const next = await bridge.getSimulatorCleanup();
			if (look !== latestLook.current) return;
			setInventory(next);
			setError(null);
		} catch (caught) {
			if (look === latestLook.current) setError(errorText(caught));
		} finally {
			if (look === latestLook.current) setIsLoading(false);
		}
	}, [bridge]);

	// `watched` says when a new look is due.
	useEffect(() => {
		void reload();
	}, [reload, watched]);

	// Collapse changes observed during a batch into one refresh. A response
	// from before a lock change must never replace the updated inventory.
	const finishWrite = useCallback(() => {
		writing.current = false;
		setIsSaving(false);
		setIsDeleting(false);
		if (needsReload.current) {
			needsReload.current = false;
			void reload();
		}
	}, [reload]);

	const setProtection = useCallback(
		async (udids: readonly string[], protectedFromDeletion: boolean) => {
			if (!bridge || writing.current) return false;
			writing.current = true;
			latestLook.current += 1;
			setIsLoading(false);
			setIsSaving(true);
			setError(null);
			try {
				const next = await bridge.setSimulatorDeletionProtection({
					udids: [...udids],
					protectedFromDeletion,
				});
				setInventory(next);
				return true;
			} catch (caught) {
				// A write can succeed even when the follow-up inventory fails.
				setInventory(undefined);
				setError(errorText(caught));
				return false;
			} finally {
				finishWrite();
			}
		},
		[bridge, finishWrite]
	);

	const deleteSimulators = useCallback(
		async (udids: readonly string[]) => {
			if (!bridge || writing.current) return undefined;
			writing.current = true;
			latestLook.current += 1;
			setIsLoading(false);
			setIsDeleting(true);
			setError(null);
			try {
				const result = await bridge.deleteSimulators({ udids: [...udids] });
				setInventory(result.inventory ?? undefined);
				setError(
					result.inventory
						? null
						: 'Could not refresh the list. Refresh to see which Simulators remain.'
				);
				return result;
			} catch (caught) {
				// A write can succeed even when the follow-up inventory fails.
				setInventory(undefined);
				setError(errorText(caught));
				return undefined;
			} finally {
				finishWrite();
			}
		},
		[bridge, finishWrite]
	);

	return {
		isAvailable: bridge !== undefined,
		inventory,
		error,
		isLoading,
		isDeleting,
		isSaving,
		setProtection,
		reload,
		deleteSimulators,
	};
}
