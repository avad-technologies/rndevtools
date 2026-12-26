import type { IpcMainInvokeEvent } from 'electron';
import {
	type CleanupSimulator,
	type SimulatorCleanupInventory,
	type SimulatorDeletionResult,
	simulatorCleanupInventorySchema,
	simulatorDeletionProtectionRequestSchema,
	simulatorDeletionRequestSchema,
	simulatorDeletionResultSchema,
} from '../shared/simulator-cleanup-protocol';
import type { SimulatorCleanupService } from './simulator-cleanup-service';

type SimulatorCleanupIpcDependencies = {
	assertTrustedRenderer: (event: IpcMainInvokeEvent) => void;
	service: Pick<
		SimulatorCleanupService,
		'delete' | 'inventory' | 'setProtection'
	>;
	/** Main's own dialog: the renderer cannot confirm for the operator. */
	confirmDelete: (
		event: IpcMainInvokeEvent,
		simulators: readonly CleanupSimulator[]
	) => Promise<boolean>;
};

export function createSimulatorCleanupIpcHandlers({
	assertTrustedRenderer,
	service,
	confirmDelete,
}: SimulatorCleanupIpcDependencies) {
	return {
		getInventory: async (
			event: IpcMainInvokeEvent
		): Promise<SimulatorCleanupInventory> => {
			assertTrustedRenderer(event);
			return simulatorCleanupInventorySchema.parse(await service.inventory());
		},
		setProtection: async (
			event: IpcMainInvokeEvent,
			value: unknown
		): Promise<SimulatorCleanupInventory> => {
			assertTrustedRenderer(event);
			return simulatorCleanupInventorySchema.parse(
				await service.setProtection(
					simulatorDeletionProtectionRequestSchema.parse(value)
				)
			);
		},
		deleteSimulators: async (
			event: IpcMainInvokeEvent,
			value: unknown
		): Promise<SimulatorDeletionResult> => {
			assertTrustedRenderer(event);
			return simulatorDeletionResultSchema.parse(
				await service.delete(
					simulatorDeletionRequestSchema.parse(value),
					(simulators) => confirmDelete(event, simulators)
				)
			);
		},
	};
}
