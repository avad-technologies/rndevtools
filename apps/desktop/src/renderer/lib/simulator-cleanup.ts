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
		typeof candidate.deleteSimulators === 'function'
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
	const latestLook = useRef(0);

	const reload = useCallback(async () => {
		if (!bridge) return;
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

	const deleteSimulators = useCallback(
		async (udids: readonly string[]) => {
			if (!bridge) return undefined;
			setIsDeleting(true);
			setError(null);
			try {
				const result = await bridge.deleteSimulators({ udids: [...udids] });
				// A look that began before the last deletion ended is out of date.
				latestLook.current += 1;
				setIsLoading(false);
				setInventory(result.inventory ?? undefined);
				setError(
					result.inventory
						? null
						: 'Could not refresh the list. Refresh to see which Simulators remain.'
				);
				return result;
			} catch (caught) {
				setError(errorText(caught));
				return undefined;
			} finally {
				setIsDeleting(false);
			}
		},
		[bridge]
	);

	return {
		isAvailable: bridge !== undefined,
		inventory,
		error,
		isLoading,
		isDeleting,
		reload,
		deleteSimulators,
	};
}
