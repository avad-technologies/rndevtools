import type { IpcMainInvokeEvent } from 'electron';
import { describe, expect, it, vi } from 'vitest';
import type {
	CleanupSimulator,
	SimulatorDeletionRequest,
} from '../shared/simulator-cleanup-protocol';
import { createSimulatorCleanupIpcHandlers } from './simulator-cleanup-ipc';

const UDID = '11111111-2222-3333-4444-555555555555';
const event = { sender: { id: 9 } } as unknown as IpcMainInvokeEvent;
const SIMULATOR: CleanupSimulator = {
	udid: UDID,
	name: 'Example Phone',
	family: 'phone',
	runtimeName: 'iOS 26.0',
};

function setup(assertTrustedRenderer: () => void = () => undefined) {
	const inventory = vi.fn(async () => ({ simulators: [SIMULATOR] }));
	const deletion = vi.fn(
		async (
			{ udids }: SimulatorDeletionRequest,
			confirm: (simulators: readonly CleanupSimulator[]) => Promise<boolean>
		) => {
			const confirmed = await confirm([SIMULATOR]);
			return {
				confirmed,
				deleted: confirmed ? udids : [],
				failed: [],
				inventory: { simulators: [] },
			};
		}
	);
	const confirmDelete = vi.fn(async () => true);
	return {
		inventory,
		deletion,
		confirmDelete,
		ipc: createSimulatorCleanupIpcHandlers({
			assertTrustedRenderer,
			service: { inventory, delete: deletion },
			confirmDelete,
		}),
	};
}

describe('Simulator cleanup IPC', () => {
	it('lists Simulators, and deletes only what main had confirmed', async () => {
		const { confirmDelete, ipc } = setup();
		expect(await ipc.getInventory(event)).toEqual({ simulators: [SIMULATOR] });
		expect(await ipc.deleteSimulators(event, { udids: [UDID] })).toMatchObject({
			confirmed: true,
			deleted: [UDID],
		});
		expect(confirmDelete).toHaveBeenCalledExactlyOnceWith(event, [SIMULATOR]);

		confirmDelete.mockResolvedValueOnce(false);
		expect(await ipc.deleteSimulators(event, { udids: [UDID] })).toMatchObject({
			confirmed: false,
			deleted: [],
		});
	});

	it('rejects malformed requests before anything is looked up', async () => {
		const { deletion, ipc } = setup();
		for (const request of [undefined, { udids: [] }, { udids: ['all'] }]) {
			await expect(ipc.deleteSimulators(event, request)).rejects.toThrow();
		}
		expect(deletion).not.toHaveBeenCalled();
	});

	it('rejects untrusted renderers', async () => {
		const { deletion, inventory, ipc } = setup(() => {
			throw new Error('Untrusted renderer');
		});
		await expect(ipc.getInventory(event)).rejects.toThrow('Untrusted renderer');
		await expect(
			ipc.deleteSimulators(event, { udids: [UDID] })
		).rejects.toThrow('Untrusted renderer');
		expect(inventory).not.toHaveBeenCalled();
		expect(deletion).not.toHaveBeenCalled();
	});
});
