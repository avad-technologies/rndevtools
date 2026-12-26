import type { Stats } from 'node:fs';
import { stat } from 'node:fs/promises';
import path from 'node:path';
import { diagnosticErrorText } from '@rndevtools/core/redact';
import type { DeviceHold } from '../shared/device-hold';
import type { RecipeState } from '../shared/recipe-protocol';
import {
	type CleanupSimulator,
	type SimulatorCleanupInventory,
	type SimulatorDeletionRequest,
	type SimulatorDeletionResult,
	type SimulatorInUse,
	sameCleanupTarget,
	simulatorCleanupSuggestion,
	simulatorInUseText,
} from '../shared/simulator-cleanup-protocol';
import type { SimulatorState } from '../shared/simulator-protocol';
import {
	activeRecipeUdids,
	activeSimulatorJobUdids,
	activeSlimmingUdids,
} from '../shared/simulator-work';
import type { SlimmingState } from '../shared/slimming-protocol';
import type { SimctlDeviceRecord } from './simctl-provider';
import type {
	SimulatorCommandOptions,
	SimulatorCommandResult,
} from './simulator-command-runner';
import type { SimulatorMutationCoordinatorPort } from './simulator-mutation-coordinator';

const DELETE_TIMEOUT_MS = 120_000;
const MAX_ERROR_LENGTH = 1_024;

export type SimulatorCleanupDependencies = {
	simctl: {
		deviceRecords: (signal?: AbortSignal) => Promise<SimctlDeviceRecord[]>;
		runSimctl: (
			args: readonly string[],
			options?: SimulatorCommandOptions
		) => Promise<SimulatorCommandResult>;
	};
	simulator: {
		getState: () => SimulatorState;
		refresh: () => Promise<unknown>;
	};
	mutationCoordinator: Pick<
		SimulatorMutationCoordinatorPort,
		'tryRunExclusive'
	>;
	/** Lanes and claims, starting lanes included, by upper-cased UDID. */
	holds: () => ReadonlyMap<string, DeviceHold>;
	slimming: { getState: () => SlimmingState };
	recipes: { getState: () => RecipeState };
	onLog: (level: 'info' | 'warn', message: string) => void;
	createdAt?: (record: SimctlDeviceRecord) => Promise<number | undefined>;
	now?: () => number;
};

/** The directory CoreSimulator made for the device, or a file in it. */
async function deviceFileStats(
	{ dataPath, udid }: SimctlDeviceRecord,
	name = ''
): Promise<Stats | undefined> {
	if (!dataPath || !path.isAbsolute(dataPath)) return undefined;
	const directory = path.dirname(dataPath);
	if (path.basename(directory).toUpperCase() !== udid.toUpperCase()) {
		return undefined;
	}
	return stat(path.join(directory, name)).catch(() => undefined);
}

async function directoryCreatedAt(
	record: SimctlDeviceRecord
): Promise<number | undefined> {
	const birthtimeMs = (await deviceFileStats(record))?.birthtimeMs ?? 0;
	return birthtimeMs > 0 ? birthtimeMs : undefined;
}

/**
 * When the device last booted or shut down. An older Xcode tells only when it
 * booted, but CoreSimulator writes the device's `device.plist` at both.
 */
async function lastUse(
	record: SimctlDeviceRecord
): Promise<number | undefined> {
	const { lastBootedAt, lastUsedAt } = record;
	if (lastUsedAt !== undefined || lastBootedAt === undefined) {
		return lastUsedAt;
	}
	const written = await deviceFileStats(record, 'device.plist');
	return Math.max(lastBootedAt, written?.mtimeMs ?? 0);
}

function deviceFamily(
	deviceTypeIdentifier: string | undefined
): CleanupSimulator['family'] {
	if (deviceTypeIdentifier?.includes('.iPhone-')) return 'phone';
	if (deviceTypeIdentifier?.includes('.iPad-')) return 'tablet';
	return deviceTypeIdentifier?.includes('.Apple-Watch-') ? 'watch' : 'other';
}

/**
 * Lists every Simulator with its last use and size, and deletes those the
 * operator picked and confirmed. Nothing here runs by itself, and agents have
 * no way in.
 */
export class SimulatorCleanupService {
	readonly #dependencies: SimulatorCleanupDependencies;
	readonly #createdAt: (
		record: SimctlDeviceRecord
	) => Promise<number | undefined>;
	readonly #now: () => number;
	readonly #controller = new AbortController();
	#deleting = false;

	constructor(dependencies: SimulatorCleanupDependencies) {
		this.#dependencies = dependencies;
		this.#createdAt = dependencies.createdAt ?? directoryCreatedAt;
		this.#now = dependencies.now ?? Date.now;
	}

	/** Lets a deletion under way finish and starts no other. */
	stop(): void {
		this.#controller.abort(new Error('RN Devtools is quitting.'));
	}

	async inventory(): Promise<SimulatorCleanupInventory> {
		const records = await this.#dependencies.simctl.deviceRecords(
			this.#controller.signal
		);
		const inUse = this.#inUseCheck();
		const now = this.#now();
		return {
			simulators: await Promise.all(
				records.map(async (record): Promise<CleanupSimulator> => {
					const { dataBytes, isAvailable, pairedWith, pairedWithUdid } = record;
					const lastUsedAt = await lastUse(record);
					const createdAt =
						lastUsedAt === undefined
							? await this.#createdAt(record)
							: undefined;
					const using = inUse(record);
					const suggestion = simulatorCleanupSuggestion(
						{ isAvailable, lastUsedAt, createdAt, inUse: using },
						now
					);
					return {
						udid: record.udid,
						name: record.name,
						family: deviceFamily(record.deviceTypeIdentifier),
						runtimeName: record.runtimeName,
						...(lastUsedAt === undefined ? {} : { lastUsedAt }),
						...(createdAt === undefined ? {} : { createdAt }),
						...(dataBytes === undefined ? {} : { sizeBytes: dataBytes }),
						...(pairedWith === undefined ? {} : { pairedWith }),
						...(pairedWithUdid ? { pairedWithUdid } : {}),
						...(using === undefined ? {} : { inUse: using }),
						...(suggestion === undefined ? {} : { suggestion }),
					};
				})
			),
		};
	}

	/**
	 * Deletes the Simulators nothing uses, one by one, once `confirm` agrees to
	 * exactly those. Each is looked at again right before it goes, since the
	 * operator may take their time to answer.
	 */
	async delete(
		{ udids }: SimulatorDeletionRequest,
		confirm: (simulators: readonly CleanupSimulator[]) => Promise<boolean>
	): Promise<SimulatorDeletionResult> {
		if (this.#deleting) {
			throw new Error('Simulators are already being deleted.');
		}
		this.#deleting = true;
		try {
			const requested = new Set(udids.map((udid) => udid.toUpperCase()));
			const targets = (await this.inventory()).simulators.filter(({ udid }) =>
				requested.has(udid.toUpperCase())
			);
			const deletable = targets.filter(({ inUse }) => inUse === undefined);
			const failed = targets.flatMap(({ inUse, name, udid }) =>
				inUse === undefined
					? []
					: [{ udid, name, error: simulatorInUseText(inUse) }]
			);
			const confirmed = deletable.length === 0 || (await confirm(deletable));
			const deleted: string[] = [];
			for (const target of confirmed ? deletable : []) {
				const { name, udid } = target;
				try {
					await this.#deleteOne(target, deleted);
					deleted.push(udid);
					this.#dependencies.onLog('info', `Deleted ${name} (${udid}).`);
				} catch (error) {
					const reason = diagnosticErrorText(error).slice(0, MAX_ERROR_LENGTH);
					failed.push({ udid, name, error: reason });
					this.#dependencies.onLog(
						'warn',
						`Could not delete ${name} (${udid}): ${reason}`
					);
				}
			}
			return {
				confirmed,
				deleted,
				failed: confirmed ? failed : [],
				inventory: await this.inventory().catch((error) => {
					this.#dependencies.onLog(
						'warn',
						`Could not refresh the cleanup list: ${diagnosticErrorText(error).slice(0, MAX_ERROR_LENGTH)}`
					);
					return null;
				}),
			};
		} finally {
			this.#deleting = false;
		}
	}

	async #deleteOne(
		target: CleanupSimulator,
		deleted: readonly string[]
	): Promise<void> {
		const { udid } = target;
		const { mutationCoordinator, simctl, simulator } = this.#dependencies;
		const attempt = await mutationCoordinator.tryRunExclusive(
			udid,
			this.#controller.signal,
			async () => {
				const record = (
					await simctl.deviceRecords(this.#controller.signal)
				).find(
					(candidate) => candidate.udid.toUpperCase() === udid.toUpperCase()
				);
				if (!record) return;
				const lastUsedAt = await lastUse(record);
				this.#controller.signal.throwIfAborted();
				const inUse = this.#inUseCheck()(record);
				if (inUse !== undefined) throw new Error(simulatorInUseText(inUse));
				// Deleting the other half of this pair earlier in the same batch
				// can remove the pairing. Never accept a different partner.
				const removedPair =
					!record.pairedWith &&
					deleted.some((id) => id.toUpperCase() === target.pairedWithUdid);
				const expected = removedPair
					? { ...target, pairedWith: undefined, pairedWithUdid: undefined }
					: target;
				if (!sameCleanupTarget(expected, { ...record, lastUsedAt })) {
					throw new Error(
						'This Simulator changed while you were deciding. Review it again before deleting.'
					);
				}
				// Not aborted on quit: CoreSimulator would finish it anyway.
				await simctl.runSimctl(['delete', udid], {
					timeoutMs: DELETE_TIMEOUT_MS,
				});
				// Still under the lease, so a lane that waits for it finds it gone.
				await simulator.refresh().catch((error) => {
					this.#dependencies.onLog(
						'warn',
						`Deleted ${udid}, but could not refresh Simulators: ${diagnosticErrorText(error).slice(0, MAX_ERROR_LENGTH)}`
					);
				});
			}
		);
		if (!attempt.acquired) throw new Error(simulatorInUseText('busy'));
	}

	#inUseCheck(): (
		record: Pick<SimctlDeviceRecord, 'state' | 'udid'>
	) => SimulatorInUse | undefined {
		const { holds, recipes, simulator, slimming } = this.#dependencies;
		const held = holds();
		const busy = new Set([
			...activeSimulatorJobUdids(simulator.getState()),
			...activeSlimmingUdids(slimming.getState()),
			...activeRecipeUdids(recipes.getState()),
		]);
		return ({ state, udid }) => {
			const key = udid.toUpperCase();
			const hold = held.get(key);
			if (hold) return hold.via;
			// Before `busy`: it has to shut down whether or not that work ends.
			if (state !== 'shutdown') return 'running';
			return busy.has(key) ? 'busy' : undefined;
		};
	}
}
