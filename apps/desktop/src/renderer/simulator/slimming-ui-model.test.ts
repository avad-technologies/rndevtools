import { describe, expect, it } from 'vitest';
import type {
	SlimmingCheckpointMetadata,
	SlimmingCompatibility,
	SlimmingSimulatorStatus,
} from '../../shared/slimming-protocol';
import {
	allSelectedCheckpointsAvailable,
	allSelectedNeedAttention,
	isExactExperimentalAcknowledgement,
	lostSlimming,
	managedOverrideUdids,
	restoreAndDisableInput,
	slimmingActionBlocks,
	unknownCompatibilityBinding,
} from './slimming-ui-model';

const FIRST_UDID = 'AAAAAAAA-BBBB-4CCC-8DDD-EEEEEEEEEEEE';
const SECOND_UDID = '11111111-2222-4333-8444-555555555555';

function status(
	udid: string,
	overrides: Partial<SlimmingSimulatorStatus> = {}
): SlimmingSimulatorStatus {
	return {
		simulatorUdid: udid,
		condition: 'managed-clean',
		managedDisabledServiceIds: [],
		managedDisabledCount: 0,
		managedServiceCount: 12,
		matchingProfileIds: [],
		checkedAt: 1,
		checkpointAvailable: false,
		...overrides,
	};
}

function unknownStatus(udid: string, key: string): SlimmingSimulatorStatus {
	return status(udid, {
		compatibility: {
			key,
			status: 'unknown',
			matrixVersion: 'matrix-1',
			tuple: {
				macOSBuild: '24A',
				xcodeBuild: '16A',
				coreSimulatorBuild: '1010.1',
				runtimeIdentifier: 'com.apple.CoreSimulator.SimRuntime.iOS-18-0',
				runtimeBuild: '22A3354',
				hostArchitecture: 'arm64',
				helperVersion: '0.1.0',
				helperBuildCommit: '0123456789abcdef0123456789abcdef01234567',
				catalogVersion: 'catalog-1',
			},
			verifiedOperations: [],
			acknowledgementRequired: true,
			acknowledged: false,
		},
	});
}

describe('lostSlimming', () => {
	const profile = (id: string) => ({
		id,
		name: id,
		description: '',
		categoryIds: [],
		experimental: true,
	});
	const simulator = (udid: string, isAvailable = true) => ({
		udid,
		name: `Example ${udid.slice(0, 4)}`,
		state: 'shutdown' as const,
		runtimeIdentifier: 'com.apple.CoreSimulator.SimRuntime.iOS-18-0',
		deviceTypeIdentifier: 'com.apple.CoreSimulator.SimDeviceType.iPhone-16',
		isAvailable,
	});

	it('groups what a person can apply again by profile', () => {
		const third = 'CCCCCCCC-2222-4333-8444-555555555555';
		const state = {
			profiles: [profile('development'), profile('minimal')],
			simulators: [
				simulator(FIRST_UDID),
				simulator(SECOND_UDID),
				simulator(third, false),
			],
			statusBySimulator: {
				[FIRST_UDID]: status(FIRST_UDID, { lostProfileId: 'minimal' }),
				[SECOND_UDID]: status(SECOND_UDID),
				[third]: status(third, { lostProfileId: 'development' }),
			},
		};
		expect(
			lostSlimming(state).map(({ profile: { id }, simulators }) => [
				id,
				simulators.map(({ udid }) => udid),
			])
		).toEqual([['minimal', [FIRST_UDID]]]);
		expect(lostSlimming({ ...state, statusBySimulator: {} })).toEqual([]);
	});
});

describe('Slimming renderer safety model', () => {
	const { compatibility } = unknownStatus(FIRST_UDID, 'tuple-a');
	if (!compatibility) throw new Error('Missing compatibility fixture');
	const verified: SlimmingCompatibility = {
		...compatibility,
		status: 'verified',
		acknowledgementRequired: false,
		verifiedOperations: ['apply_profile', 'restore_managed', 'undo_last'],
	};
	const checkpoint: SlimmingCheckpointMetadata = {
		id: 'last-checkpoint',
		createdAt: 1,
		sourceOperationId: 'operation-1',
		helperVersion: verified.tuple.helperVersion,
		catalogVersion: verified.tuple.catalogVersion,
		compatibilityMatrixVersion: verified.matrixVersion,
	};

	it('requires a fresh check for every selected simulator, even if one is verified', () => {
		const state = {
			statusBySimulator: {
				[FIRST_UDID]: status(FIRST_UDID, { compatibility: verified }),
			},
			previewBySimulator: {},
			checkpointBySimulator: {},
		};
		expect(slimmingActionBlocks([FIRST_UDID], state)).toEqual({});
		const blocks = slimmingActionBlocks([FIRST_UDID, SECOND_UDID], state);
		expect(blocks.apply).toContain('Preview changes');
		expect(blocks.undo).toContain(SECOND_UDID.slice(0, 8));
		expect(blocks.restore).toEqual(blocks.apply);
	});

	it('prefers preview compatibility and respects the operations allowed on limited systems', () => {
		const compatibility: SlimmingCompatibility = {
			...verified,
			status: 'limited',
			verifiedOperations: ['restore_managed'],
		};
		const state = {
			statusBySimulator: {
				[FIRST_UDID]: status(FIRST_UDID, { compatibility: verified }),
			},
			previewBySimulator: {
				[FIRST_UDID]: {
					simulatorUdid: FIRST_UDID,
					currentDisabledServiceIds: [],
					desiredDisabledServiceIds: [],
					toDisableServiceIds: [],
					toEnableServiceIds: [],
					requiresCheckpoint: true,
					requiresReboot: false,
					executable: false,
					compatibility,
					previewedAt: 5,
				},
			},
			checkpointBySimulator: {},
		};
		const blocks = slimmingActionBlocks([FIRST_UDID], state);
		expect(blocks.apply).toContain('unverified');
		expect(blocks.undo).toContain('unverified');
		expect(blocks.restore).toBeUndefined();
		compatibility.status = 'blocked';
		compatibility.message = 'Unsupported runtime';
		expect(slimmingActionBlocks([FIRST_UDID], state).restore).toContain(
			'Unsupported runtime'
		);
	});

	it.each([
		'helperVersion',
		'catalogVersion',
		'compatibilityMatrixVersion',
	] as const)(
		'keeps restore available when %s changes and protects emergency Undo',
		(field) => {
			const device = status(FIRST_UDID, {
				compatibility: verified,
				checkpointAvailable: true,
			});
			const state = {
				statusBySimulator: { [FIRST_UDID]: device },
				previewBySimulator: {},
				checkpointBySimulator: { [FIRST_UDID]: { ...checkpoint } },
			};
			expect(slimmingActionBlocks([FIRST_UDID], state)).toEqual({});
			state.checkpointBySimulator[FIRST_UDID][field] = 'previous';
			expect(slimmingActionBlocks([FIRST_UDID], state)).toEqual({
				undo: expect.stringContaining('different SimSlim version'),
			});
			device.condition = 'needs-attention';
			const emergency = slimmingActionBlocks([FIRST_UDID], state);
			expect(emergency.undo).toBeUndefined();
			expect(emergency.apply).toContain('Undo');
			expect(emergency.restore).toContain('Undo');
		}
	);

	it('finds every known or potentially active managed override target', () => {
		expect(
			managedOverrideUdids({
				[FIRST_UDID]: status(FIRST_UDID, { managedDisabledCount: 2 }),
				[SECOND_UDID]: status(SECOND_UDID, {
					condition: 'needs-attention',
					checkpointAvailable: true,
				}),
				'99999999-2222-4333-8444-555555555555': status(
					'99999999-2222-4333-8444-555555555555'
				),
			})
		).toEqual([SECOND_UDID, FIRST_UDID]);
	});

	it('enables batch undo only when every selected target has a recovery checkpoint', () => {
		const available = status(FIRST_UDID, { checkpointAvailable: true });
		const missing = status(SECOND_UDID, { checkpointAvailable: false });
		expect(
			allSelectedCheckpointsAvailable([FIRST_UDID], {
				[FIRST_UDID]: available,
			})
		).toBe(true);
		expect(
			allSelectedCheckpointsAvailable([FIRST_UDID, SECOND_UDID], {
				[FIRST_UDID]: available,
				[SECOND_UDID]: missing,
			})
		).toBe(false);
		expect(allSelectedCheckpointsAvailable([], {})).toBe(false);
	});

	it('offers forgetting a restore point only when every selected target needs attention', () => {
		const stuck = status(FIRST_UDID, {
			condition: 'needs-attention',
			checkpointAvailable: true,
		});
		expect(
			allSelectedNeedAttention([FIRST_UDID], { [FIRST_UDID]: stuck })
		).toBe(true);
		expect(
			allSelectedNeedAttention([FIRST_UDID, SECOND_UDID], {
				[FIRST_UDID]: stuck,
				[SECOND_UDID]: status(SECOND_UDID, { checkpointAvailable: true }),
			})
		).toBe(false);
		expect(
			allSelectedNeedAttention([FIRST_UDID], {
				[FIRST_UDID]: status(FIRST_UDID, { condition: 'needs-attention' }),
			})
		).toBe(false);
		expect(allSelectedNeedAttention([], {})).toBe(false);
	});

	it('binds acknowledgement to the exact sorted set of current unknown tuples', () => {
		const first = unknownStatus(FIRST_UDID, 'tuple-a');
		const second = unknownStatus(SECOND_UDID, 'tuple-b');
		const binding = unknownCompatibilityBinding([second, first, first]);
		expect(binding).toBe('["tuple-a","tuple-b"]');
		expect(unknownCompatibilityBinding([first, second])).toBe(binding);
		expect(unknownCompatibilityBinding([])).toBeNull();
	});

	it('accepts only the exact, case-sensitive acknowledgement text', () => {
		expect(isExactExperimentalAcknowledgement('EXPERIMENTAL')).toBe(true);
		expect(isExactExperimentalAcknowledgement('experimental')).toBe(false);
		expect(isExactExperimentalAcknowledgement('EXPERIMENTAL ')).toBe(false);
	});

	it('validates exact text but never treats renderer input as mutation authority', () => {
		const binding = '["tuple-a"]';
		expect(
			restoreAndDisableInput([FIRST_UDID], binding, 'experimental')
		).toBeNull();
		expect(
			restoreAndDisableInput([FIRST_UDID], binding, 'EXPERIMENTAL')
		).toEqual({
			enabled: false,
			disposition: 'restore-and-verify',
			simulatorUdids: [FIRST_UDID],
			confirmation: 'RESTORE_ALL_MANAGED_SERVICES',
		});
		expect(restoreAndDisableInput([], null, '')).toBeNull();
		expect(
			restoreAndDisableInput(
				Array.from({ length: 21 }, () => FIRST_UDID),
				null,
				''
			)
		).toBeNull();
	});
});
