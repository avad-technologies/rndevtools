import {
	SLIMMING_CONFIRMATIONS,
	SLIMMING_EXPERIMENTAL_ACKNOWLEDGEMENT,
	type SlimmingProfile,
	type SlimmingSettingRequest,
	type SlimmingSimulator,
	type SlimmingSimulatorStatus,
	type SlimmingState,
} from '../../shared/slimming-protocol';

export type UnknownTupleAcknowledgement = {
	binding: string;
	value: string;
};

export const MAX_BATCH_SIZE = 20;

type RestoreAndDisableInput = Omit<
	Extract<
		SlimmingSettingRequest,
		{ enabled: false; disposition: 'restore-and-verify' }
	>,
	'actionId' | 'confirmationToken'
>;

function hasManagedOverrides(status: SlimmingSimulatorStatus): boolean {
	return (
		status.managedDisabledCount > 0 ||
		(status.checkpointAvailable &&
			(status.condition === 'unknown' ||
				status.condition === 'needs-attention'))
	);
}

export function managedOverrideUdids(
	statusBySimulator: Readonly<
		Record<string, SlimmingSimulatorStatus | undefined>
	>
): string[] {
	return Object.values(statusBySimulator)
		.filter((status): status is SlimmingSimulatorStatus =>
			Boolean(status && hasManagedOverrides(status))
		)
		.map((status) => status.simulatorUdid)
		.sort((left, right) => left.localeCompare(right));
}

/** The Simulators whose profile macOS cleared, by the profile to apply again. */
export function lostSlimming({
	profiles,
	simulators,
	statusBySimulator,
}: Pick<SlimmingState, 'profiles' | 'simulators' | 'statusBySimulator'>): {
	profile: SlimmingProfile;
	simulators: SlimmingSimulator[];
}[] {
	return profiles
		.map((profile) => ({
			profile,
			simulators: simulators
				.filter(
					({ isAvailable, udid }) =>
						isAvailable && statusBySimulator[udid]?.lostProfileId === profile.id
				)
				.slice(0, MAX_BATCH_SIZE),
		}))
		.filter((lost) => lost.simulators.length > 0);
}

export function allSelectedCheckpointsAvailable(
	selectedUdids: readonly string[],
	statusBySimulator: Readonly<
		Record<string, SlimmingSimulatorStatus | undefined>
	>
): boolean {
	return (
		selectedUdids.length > 0 &&
		selectedUdids.every(
			(udid) => statusBySimulator[udid]?.checkpointAvailable === true
		)
	);
}

type ActionBlocks = {
	apply?: string;
	undo?: string;
	restore?: string;
};

/**
 * Surface the service's compatibility checks before opening a confirmation.
 * The helper still rechecks the complete environment and the private token.
 * Unknown systems have a separate typed acknowledgement in the panel.
 */
export function slimmingActionBlocks(
	udids: readonly string[],
	state: Pick<
		SlimmingState,
		'statusBySimulator' | 'previewBySimulator' | 'checkpointBySimulator'
	>
): ActionBlocks {
	const blocks: ActionBlocks = {};
	for (const udid of udids) {
		const status = state.statusBySimulator[udid];
		const compatibility =
			state.previewBySimulator[udid]?.compatibility ?? status?.compatibility;
		const device = udid.slice(0, 8);
		if (!compatibility || compatibility.status === 'blocked') {
			const reason = compatibility
				? `${device} · ${compatibility.message ?? 'This system configuration does not support SimSlim.'}`
				: `Preview changes to check compatibility for ${device}.`;
			return { apply: reason, undo: reason, restore: reason };
		}
		if (compatibility.status === 'limited') {
			const allowed = compatibility.verifiedOperations;
			if (!allowed.includes('apply_profile'))
				blocks.apply ??= `Applying profiles is unverified on ${device}.`;
			if (!allowed.includes('undo_last'))
				blocks.undo ??= `Undo is unverified on ${device}.`;
			if (!allowed.includes('restore_managed'))
				blocks.restore ??= `Restore is unverified on ${device}.`;
		}
		// In recovery, Undo reads the pending emergency checkpoint first.
		// A previous ordinary checkpoint may be present but is irrelevant.
		if (status?.condition === 'needs-attention' && status.checkpointAvailable) {
			const reason = `Use Undo on ${device} to recover an interrupted change first.`;
			blocks.apply ??= reason;
			blocks.restore ??= reason;
			continue;
		}
		const checkpoint = state.checkpointBySimulator[udid];
		if (
			checkpoint &&
			(checkpoint.catalogVersion !== compatibility.tuple.catalogVersion ||
				checkpoint.helperVersion !== compatibility.tuple.helperVersion ||
				checkpoint.compatibilityMatrixVersion !== compatibility.matrixVersion)
		) {
			blocks.undo ??= `Undo is unavailable for ${device}. Its checkpoint was created with a different SimSlim version.`;
		}
	}
	return blocks;
}

/**
 * Whether every selected target shows an interrupted mutation's emergency
 * restore point that needs attention, which is when forgetting it is offered.
 * Main still refuses a target with nothing pending.
 */
export function allSelectedNeedAttention(
	selectedUdids: readonly string[],
	statusBySimulator: Readonly<
		Record<string, SlimmingSimulatorStatus | undefined>
	>
): boolean {
	return (
		selectedUdids.length > 0 &&
		selectedUdids.every((udid) => {
			const status = statusBySimulator[udid];
			return (
				status?.condition === 'needs-attention' &&
				status.checkpointAvailable === true
			);
		})
	);
}

export function unknownCompatibilityBinding(
	statuses: readonly SlimmingSimulatorStatus[]
): string | null {
	const keys = [
		...new Set(
			statuses.flatMap((status) => {
				const compatibility = status.compatibility;
				return compatibility?.status === 'unknown' &&
					compatibility.acknowledgementRequired &&
					!compatibility.acknowledged
					? [compatibility.key]
					: [];
			})
		),
	].sort((left, right) => left.localeCompare(right));
	return keys.length > 0 ? JSON.stringify(keys) : null;
}

export function isExactExperimentalAcknowledgement(value: string): boolean {
	return value === SLIMMING_EXPERIMENTAL_ACKNOWLEDGEMENT;
}

export function restoreAndDisableInput(
	simulatorUdids: readonly string[],
	unknownTupleBinding: string | null,
	typedAcknowledgement: string
): RestoreAndDisableInput | null {
	if (simulatorUdids.length === 0 || simulatorUdids.length > MAX_BATCH_SIZE)
		return null;
	if (
		unknownTupleBinding &&
		!isExactExperimentalAcknowledgement(typedAcknowledgement)
	) {
		return null;
	}
	return {
		enabled: false,
		disposition: 'restore-and-verify',
		simulatorUdids: [...simulatorUdids],
		confirmation: SLIMMING_CONFIRMATIONS.restore,
	};
}
