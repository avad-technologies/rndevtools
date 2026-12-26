import type { IpcMainInvokeEvent } from 'electron';
import { describe, expect, it, vi } from 'vitest';
import type {
	CleanupSimulator,
	SimulatorDeletionProtectionRequest,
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
const protection = { udids: [UDID], protectedFromDeletion: true };

function setup(assertTrustedRenderer: () => void = () => undefined) {
	const inventory = vi.fn(async () => ({ simulators: [SIMULATOR] }));
	const setProtection = vi.fn(
		async ({ protectedFromDeletion }: SimulatorDeletionProtectionRequest) => ({
			simulators: [{ ...SIMULATOR, protectedFromDeletion }],
		})
	);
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
		setProtection,
		deletion,
		confirmDelete,
		ipc: createSimulatorCleanupIpcHandlers({
			assertTrustedRenderer,
			service: { inventory, delete: deletion, setProtection },
			confirmDelete,
		}),
	};
}

describe('Simulator cleanup IPC', () => {
	it('forwards validated protection requests and returns only the cleanup inventory', async () => {
		const { ipc, setProtection, deletion, confirmDelete } = setup();
		expect(await ipc.setProtection(event, protection)).toEqual({
			simulators: [{ ...SIMULATOR, protectedFromDeletion: true }],
		});
		expect(setProtection).toHaveBeenCalledExactlyOnceWith(protection);
		expect(deletion).not.toHaveBeenCalled();
		expect(confirmDelete).not.toHaveBeenCalled();
		setProtection.mockResolvedValueOnce({
			simulators: [
				{ ...SIMULATOR, protectedFromDeletion: true, udid: 'invalid' },
			],
		});
		await expect(ipc.setProtection(event, protection)).rejects.toThrow();
	});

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
		const { deletion, ipc, setProtection } = setup();
		for (const request of [undefined, { udids: [] }, { udids: ['all'] }]) {
			await expect(ipc.deleteSimulators(event, request)).rejects.toThrow();
			await expect(ipc.setProtection(event, request)).rejects.toThrow();
		}
		await expect(
			ipc.setProtection(event, { ...protection, protectedFromDeletion: 0 })
		).rejects.toThrow();
		expect(setProtection).not.toHaveBeenCalled();
		expect(deletion).not.toHaveBeenCalled();
	});

	it('rejects untrusted renderers', async () => {
		const { deletion, inventory, ipc, setProtection } = setup(() => {
			throw new Error('Untrusted renderer');
		});
		await expect(ipc.getInventory(event)).rejects.toThrow('Untrusted renderer');
		await expect(ipc.setProtection(event, protection)).rejects.toThrow(
			'Untrusted renderer'
		);
		await expect(
			ipc.deleteSimulators(event, { udids: [UDID] })
		).rejects.toThrow('Untrusted renderer');
		expect(inventory).not.toHaveBeenCalled();
		expect(setProtection).not.toHaveBeenCalled();
		expect(deletion).not.toHaveBeenCalled();
	});
});
