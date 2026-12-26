import { z } from 'zod';
import { udidSchema } from './simulator-protocol';

/**
 * Finding and deleting Simulators nobody uses any more.
 *
 * Unlike the Simulator inventory, which holds what lanes can run on, this one
 * lists every device CoreSimulator knows: watches, and devices whose runtime
 * is gone, too. Main only ever suggests; the operator picks the devices and
 * confirms them by name, and one in use is refused however it was picked.
 */

/** How long a Simulator goes unused before the cleanup suggests it. */
export const UNUSED_SIMULATOR_DAYS = 30;
/** The most Simulators one confirmation covers, so it can name them all. */
export const MAX_CLEANUP_DELETIONS = 20;

const DAY_MS = 24 * 60 * 60_000;
const MAX_CLEANUP_SIMULATORS = 2_000;
const shortTextSchema = z.string().max(4 * 1024);
const timestampSchema = z.number().finite().nonnegative();

const simulatorCleanupSuggestionSchema = z.enum([
	/** Its runtime or device type is gone, so it cannot boot. */
	'unavailable',
	/** Created {@link UNUSED_SIMULATOR_DAYS} days ago or more and never booted. */
	'never-used',
	/** Not used for {@link UNUSED_SIMULATOR_DAYS} days or more. */
	'unused',
]);
export type SimulatorCleanupSuggestion = z.infer<
	typeof simulatorCleanupSuggestionSchema
>;

const simulatorInUseSchema = z.enum([
	'lane',
	'claim',
	'busy',
	'running',
	'protected',
	'paired',
]);
/** Why a Simulator cannot be deleted now. */
export type SimulatorInUse = z.infer<typeof simulatorInUseSchema>;

const cleanupSimulatorSchema = z.strictObject({
	udid: udidSchema,
	name: shortTextSchema,
	family: z.enum(['phone', 'tablet', 'watch', 'other']),
	runtimeName: shortTextSchema,
	/** Availability is independent of protection and pairing. */
	isAvailable: z.boolean().optional(),
	/** When it last booted or shut down. Absent for one that never booted. */
	lastUsedAt: timestampSchema.optional(),
	/** Known only for one that never booted, and not always then. */
	createdAt: timestampSchema.optional(),
	/** Its data on disk. Deleting it can free less: devices share files. */
	sizeBytes: z.number().int().nonnegative().optional(),
	/** The watch or phone it is paired with. */
	pairedWith: shortTextSchema.optional(),
	pairedWithUdid: udidSchema.optional(),
	/** An explicit lock on this device, independent of its boot or claim state. */
	protectedFromDeletion: z.boolean().optional(),
	inUse: simulatorInUseSchema.optional(),
	suggestion: simulatorCleanupSuggestionSchema.optional(),
});
export type CleanupSimulator = z.infer<typeof cleanupSimulatorSchema>;

type CleanupTarget = Pick<
	CleanupSimulator,
	| 'name'
	| 'runtimeName'
	| 'isAvailable'
	| 'lastUsedAt'
	| 'pairedWith'
	| 'pairedWithUdid'
>;

/** Recheck the facts shown when the operator selected or confirmed this UDID.
 * Disk usage alone can change without anyone using the Simulator. */
export function sameCleanupTarget(
	before: CleanupTarget,
	after: CleanupTarget
): boolean {
	return (
		before.name === after.name &&
		before.runtimeName === after.runtimeName &&
		before.isAvailable === after.isAvailable &&
		before.lastUsedAt === after.lastUsedAt &&
		before.pairedWith === after.pairedWith &&
		before.pairedWithUdid === after.pairedWithUdid
	);
}

export const simulatorCleanupInventorySchema = z.strictObject({
	simulators: z.array(cleanupSimulatorSchema).max(MAX_CLEANUP_SIMULATORS),
});
export type SimulatorCleanupInventory = z.infer<
	typeof simulatorCleanupInventorySchema
>;

function distinctUdids(udids: string[]): boolean {
	return new Set(udids.map((udid) => udid.toUpperCase())).size === udids.length;
}

/** Stored locks can span many separate batches. */
export const protectedSimulatorUdidsSchema = z
	.array(udidSchema)
	.max(MAX_CLEANUP_SIMULATORS)
	.refine(distinctUdids, 'Each Simulator may be listed once.');

export const simulatorDeletionRequestSchema = z.strictObject({
	udids: z
		.array(udidSchema)
		.min(1)
		.max(MAX_CLEANUP_DELETIONS)
		.refine(distinctUdids, 'Each Simulator may be listed once.'),
});
export type SimulatorDeletionRequest = z.infer<
	typeof simulatorDeletionRequestSchema
>;

export const simulatorDeletionProtectionRequestSchema =
	simulatorDeletionRequestSchema.extend({ protectedFromDeletion: z.boolean() });
export type SimulatorDeletionProtectionRequest = z.infer<
	typeof simulatorDeletionProtectionRequestSchema
>;

export const simulatorDeletionResultSchema = z.strictObject({
	/** False when the operator cancelled: nothing was deleted. */
	confirmed: z.boolean(),
	deleted: z.array(udidSchema).max(MAX_CLEANUP_DELETIONS),
	/** What is still there although it was asked for, and why. */
	failed: z
		.array(
			z.strictObject({
				udid: udidSchema,
				name: shortTextSchema,
				error: shortTextSchema,
			})
		)
		.max(MAX_CLEANUP_DELETIONS),
	/** A refresh failure cannot undo a completed deletion. */
	inventory: simulatorCleanupInventorySchema.nullable(),
});
export type SimulatorDeletionResult = z.infer<
	typeof simulatorDeletionResultSchema
>;

export type SimulatorCleanupBridge = {
	getSimulatorCleanup: () => Promise<SimulatorCleanupInventory>;
	setSimulatorDeletionProtection: (
		request: SimulatorDeletionProtectionRequest
	) => Promise<SimulatorCleanupInventory>;
	/** Main asks for confirmation first, naming every Simulator. */
	deleteSimulators: (
		request: SimulatorDeletionRequest
	) => Promise<SimulatorDeletionResult>;
};

/**
 * Why a Simulator is worth deleting, if it is. One created lately is given
 * time before never having booted counts against it; a creation date nobody
 * knows does not count at all.
 */
export function simulatorCleanupSuggestion(
	{
		isAvailable,
		lastUsedAt,
		createdAt,
		inUse,
		pairedWith,
		pairedWithUdid,
		protectedFromDeletion,
	}: Pick<
		CleanupSimulator,
		| 'createdAt'
		| 'inUse'
		| 'lastUsedAt'
		| 'pairedWith'
		| 'pairedWithUdid'
		| 'protectedFromDeletion'
	> & {
		isAvailable: boolean;
	},
	now: number
): SimulatorCleanupSuggestion | undefined {
	if (
		inUse !== undefined ||
		protectedFromDeletion ||
		pairedWith !== undefined ||
		pairedWithUdid !== undefined
	)
		return undefined;
	if (!isAvailable) return 'unavailable';
	const unusedSince = lastUsedAt ?? createdAt;
	if (
		unusedSince === undefined ||
		now - unusedSince < UNUSED_SIMULATOR_DAYS * DAY_MS
	) {
		return undefined;
	}
	return lastUsedAt === undefined ? 'never-used' : 'unused';
}

export function simulatorLastUseText(
	lastUsedAt: number | undefined,
	now: number
): string {
	if (lastUsedAt === undefined) return 'Never used';
	const days = Math.floor((now - lastUsedAt) / DAY_MS);
	if (days < 1) return 'Last used less than a day ago';
	return `Last used ${days} day${days === 1 ? '' : 's'} ago`;
}

/** What stands in the way of deleting a Simulator, and how to clear it. */
export function simulatorInUseText(inUse: SimulatorInUse): string {
	switch (inUse) {
		case 'lane':
			return 'A lane runs on this Simulator. Stop the lane first.';
		case 'claim':
			return 'An agent has claimed this Simulator. Release the claim first.';
		case 'busy':
			return 'RN Devtools is working on this Simulator. Wait for that to finish.';
		case 'running':
			return 'This Simulator is running. Shut it down first.';
		case 'protected':
			return 'This Simulator is protected. Remove protection in Clean up first.';
		case 'paired':
			return 'The paired Simulator is in use, protected or unavailable. Check the pairing before deleting.';
	}
}
