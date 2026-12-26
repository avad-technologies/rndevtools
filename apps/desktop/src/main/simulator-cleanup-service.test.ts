import { mkdir, mkdtemp, rm, utimes, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { afterEach, describe, expect, it, vi } from 'vitest';
import type { DeviceHold } from '../shared/device-hold';
import type { RecipeState } from '../shared/recipe-protocol';
import type { CleanupSimulator } from '../shared/simulator-cleanup-protocol';
import type {
	SimulatorJob,
	SimulatorState,
} from '../shared/simulator-protocol';
import type { SlimmingState } from '../shared/slimming-protocol';
import type { SimctlDeviceRecord } from './simctl-provider';
import { SimulatorCleanupService } from './simulator-cleanup-service';
import { SimulatorMutationCoordinator } from './simulator-mutation-coordinator';

const DAY = 24 * 60 * 60_000;
const NOW = 1_000 * DAY;
const OLD = 'AAAAAAAA-2222-3333-4444-555555555555';
const OTHER = 'BBBBBBBB-2222-3333-4444-555555555555';
const THIRD = 'CCCCCCCC-2222-3333-4444-555555555555';
const temporaryDirectories: string[] = [];

afterEach(async () => {
	await Promise.all(
		temporaryDirectories
			.splice(0)
			.map((directory) => rm(directory, { recursive: true, force: true }))
	);
});

function record(
	overrides: Partial<SimctlDeviceRecord> = {}
): SimctlDeviceRecord {
	return {
		udid: OLD,
		name: 'Example Phone',
		state: 'shutdown',
		isAvailable: true,
		runtimeName: 'iOS 26.0',
		deviceTypeIdentifier: 'com.apple.CoreSimulator.SimDeviceType.iPhone-17-Pro',
		lastUsedAt: NOW - 40 * DAY,
		...overrides,
	};
}

function hold(simulatorUdid: string, via: DeviceHold['via']): DeviceHold {
	return { simulatorUdid, via, holderLive: true };
}

function setup({
	records = [record()],
	createdAt,
	readProtected = () => [],
}: {
	records?: SimctlDeviceRecord[];
	createdAt?: (record: SimctlDeviceRecord) => Promise<number | undefined>;
	readProtected?: () => readonly string[];
} = {}) {
	const world = {
		records,
		holds: new Map<string, DeviceHold>(),
		jobs: [] as Partial<SimulatorJob>[],
		slimmingJobs: [] as unknown[],
		recipeRuns: [] as unknown[],
		/** What `simctl delete` says about a device, instead of deleting it. */
		refusals: new Map<string, string>(),
	};
	const events: string[] = [];
	const deviceRecords = vi.fn(async () => [...world.records]);
	const coordinator = new SimulatorMutationCoordinator();
	const runSimctl = vi.fn(async (args: readonly string[]) => {
		const [command, udid = ''] = args;
		const refusal = world.refusals.get(udid);
		if (refusal) throw new Error(refusal);
		events.push(`${command} ${udid}`);
		world.records = world.records.filter((entry) => entry.udid !== udid);
		return { stdout: '', stderr: '', exitCode: 0 };
	});
	const onLog = vi.fn();
	const saveProtected = vi.fn(
		async (_udids: readonly string[]): Promise<void> => {}
	);
	const service = new SimulatorCleanupService({
		simctl: { deviceRecords, runSimctl },
		simulator: {
			getState: () => ({ jobs: world.jobs }) as unknown as SimulatorState,
			refresh: async () => {
				events.push('refresh');
			},
		},
		mutationCoordinator: coordinator,
		holds: () => world.holds,
		readProtected,
		saveProtected,
		slimming: {
			getState: () =>
				({ jobs: world.slimmingJobs }) as unknown as SlimmingState,
		},
		recipes: {
			getState: () => ({ runs: world.recipeRuns }) as unknown as RecipeState,
		},
		onLog,
		now: () => NOW,
		...(createdAt ? { createdAt } : {}),
	});
	const confirm = vi.fn(
		async (_simulators: readonly CleanupSimulator[]) => true
	);
	return {
		world,
		events,
		coordinator,
		runSimctl,
		deviceRecords,
		saveProtected,
		onLog,
		service,
		confirm,
	};
}

describe('SimulatorCleanupService inventory', () => {
	it('describes each Simulator and suggests those nobody uses', async () => {
		const { service } = setup({
			records: [
				record({ dataBytes: 5_000 }),
				record({
					udid: OTHER,
					name: 'Example Tablet',
					deviceTypeIdentifier:
						'com.apple.CoreSimulator.SimDeviceType.iPad-Air-11-inch-M4',
					lastUsedAt: NOW - DAY,
				}),
				record({
					udid: THIRD,
					name: 'Example Watch',
					deviceTypeIdentifier:
						'com.apple.CoreSimulator.SimDeviceType.Apple-Watch-Ultra-4-49mm',
					isAvailable: false,
					runtimeName: 'watchOS 11.0',
				}),
			],
		});

		expect((await service.inventory()).simulators).toEqual([
			{
				udid: OLD,
				name: 'Example Phone',
				family: 'phone',
				isAvailable: true,
				runtimeName: 'iOS 26.0',
				lastUsedAt: NOW - 40 * DAY,
				sizeBytes: 5_000,
				suggestion: 'unused',
			},
			{
				udid: OTHER,
				name: 'Example Tablet',
				family: 'tablet',
				isAvailable: true,
				runtimeName: 'iOS 26.0',
				lastUsedAt: NOW - DAY,
			},
			{
				udid: THIRD,
				name: 'Example Watch',
				family: 'watch',
				isAvailable: false,
				runtimeName: 'watchOS 11.0',
				lastUsedAt: NOW - 40 * DAY,
				suggestion: 'unavailable',
			},
		]);
	});

	it.each([
		['shut down lately', 40, 1, 1, undefined],
		['shut down long ago', 40, 35, 35, 'unused'],
		['never written since it booted', 40, 41, 40, 'unused'],
		['gone', 40, undefined, 40, 'unused'],
	])(
		'finds the last use where Xcode tells only the last boot, from a record %s',
		async (_case, bootedDaysAgo, changedDaysAgo, usedDaysAgo, suggestion) => {
			const directory = await mkdtemp(
				path.join(tmpdir(), 'rndevtools-cleanup-')
			);
			temporaryDirectories.push(directory);
			await mkdir(path.join(directory, OLD));
			if (changedDaysAgo !== undefined) {
				const devicePlist = path.join(directory, OLD, 'device.plist');
				const changedAt = new Date(NOW - changedDaysAgo * DAY);
				await writeFile(devicePlist, '');
				await utimes(devicePlist, changedAt, changedAt);
			}
			const { lastUsedAt: _untold, ...undated } = record({
				dataPath: path.join(directory, OLD, 'data'),
			});
			const older = { ...undated, lastBootedAt: NOW - bootedDaysAgo * DAY };
			const [simulator] = (
				await setup({ records: [older] }).service.inventory()
			).simulators;
			expect(simulator?.lastUsedAt).toBe(NOW - usedDaysAgo * DAY);
			expect(simulator?.suggestion).toBe(suggestion);
			expect(simulator?.createdAt).toBeUndefined();

			// A newer one tells the last use itself.
			const lastUsedAt = NOW - 38 * DAY;
			const [newer] = (
				await setup({
					records: [{ ...older, lastUsedAt }],
				}).service.inventory()
			).simulators;
			expect(newer?.lastUsedAt).toBe(lastUsedAt);
		}
	);

	it('dates only the ones that never booted, by their directory', async () => {
		const directory = await mkdtemp(path.join(tmpdir(), 'rndevtools-cleanup-'));
		temporaryDirectories.push(directory);
		await mkdir(path.join(directory, OLD, 'data'), { recursive: true });
		const { lastUsedAt: _never, ...unused } = record({
			dataPath: path.join(directory, OLD, 'data'),
		});
		const { service } = setup({
			records: [
				unused,
				// Not this device's directory, so its date says nothing.
				{ ...unused, udid: OTHER },
				{ ...unused, udid: THIRD, dataPath: 'relative/data' },
			],
		});

		const [first, ...rest] = (await service.inventory()).simulators;
		expect(first?.createdAt).toBeGreaterThan(0);
		expect(rest.map(({ createdAt }) => createdAt)).toEqual([
			undefined,
			undefined,
		]);

		const createdAt = vi.fn(async () => NOW - 40 * DAY);
		const dated = setup({
			records: [unused, record({ udid: OTHER })],
			createdAt,
		});
		expect(
			(await dated.service.inventory()).simulators.map(
				({ suggestion }) => suggestion
			)
		).toEqual(['never-used', 'unused']);
		expect(createdAt).toHaveBeenCalledExactlyOnceWith(unused);
	});

	it.each([
		[
			'lane',
			(world: ReturnType<typeof setup>['world']) =>
				world.holds.set(OLD, hold(OLD, 'lane')),
		],
		[
			'claim',
			(world: ReturnType<typeof setup>['world']) =>
				world.holds.set(OLD, hold(OLD, 'claim')),
		],
		[
			'busy',
			(world: ReturnType<typeof setup>['world']) =>
				world.jobs.push({
					deviceUdid: OLD.toLowerCase(),
					status: 'running',
				}),
		],
		[
			'busy',
			(world: ReturnType<typeof setup>['world']) =>
				world.slimmingJobs.push({ targets: [{ simulatorUdid: OLD }] }),
		],
		[
			'busy',
			(world: ReturnType<typeof setup>['world']) =>
				world.recipeRuns.push({ status: 'running', targetUdids: [OLD] }),
		],
		[
			'running',
			(world: ReturnType<typeof setup>['world']) => {
				world.records = [record({ state: 'booted' })];
				// It still has to be shut down once this work is over.
				world.jobs.push({ deviceUdid: OLD, status: 'running' });
			},
		],
	] as const)('marks one in use (%s)', async (inUse, use) => {
		const { service, world } = setup();
		use(world);
		const [simulator] = (await service.inventory()).simulators;
		expect(simulator?.inUse).toBe(inUse);
		expect(simulator?.suggestion).toBeUndefined();
	});
});

describe('SimulatorCleanupService deletion', () => {
	it('deletes the confirmed Simulators one by one and refreshes after each', async () => {
		const { confirm, events, onLog, service } = setup({
			records: [record(), record({ udid: OTHER }), record({ udid: THIRD })],
		});

		const result = await service.delete(
			{ udids: [OLD.toLowerCase(), OTHER] },
			confirm
		);

		expect(confirm.mock.calls[0]?.[0].map(({ udid }) => udid)).toEqual([
			OLD,
			OTHER,
		]);
		expect(events).toEqual([
			`delete ${OLD}`,
			'refresh',
			`delete ${OTHER}`,
			'refresh',
		]);
		expect(result).toMatchObject({
			confirmed: true,
			deleted: [OLD, OTHER],
			failed: [],
		});
		expect(result.inventory?.simulators.map(({ udid }) => udid)).toEqual([
			THIRD,
		]);
		expect(onLog).toHaveBeenCalledWith(
			'info',
			`Deleted Example Phone (${OLD}).`
		);
	});

	it('deletes nothing when the operator cancels', async () => {
		const { events, service, world } = setup({
			records: [record(), record({ udid: OTHER, state: 'booted' })],
		});
		const result = await service.delete(
			{ udids: [OLD, OTHER] },
			async () => false
		);
		expect(result).toMatchObject({ confirmed: false, deleted: [], failed: [] });
		expect(events).toEqual([]);
		expect(world.records).toHaveLength(2);
	});

	it('never offers one in use for confirmation, and says what holds it', async () => {
		const { confirm, runSimctl, service, world } = setup({
			records: [record(), record({ udid: OTHER, name: 'Example Lane Phone' })],
		});
		world.holds.set(OTHER, hold(OTHER, 'lane'));

		const result = await service.delete({ udids: [OLD, OTHER] }, confirm);
		expect(confirm.mock.calls[0]?.[0].map(({ udid }) => udid)).toEqual([OLD]);
		expect(result.deleted).toEqual([OLD]);
		expect(result.failed).toEqual([
			{
				udid: OTHER,
				name: 'Example Lane Phone',
				error: 'A lane runs on this Simulator. Stop the lane first.',
			},
		]);

		confirm.mockClear();
		runSimctl.mockClear();
		expect(await service.delete({ udids: [OTHER] }, confirm)).toMatchObject({
			confirmed: true,
			deleted: [],
		});
		expect(confirm).not.toHaveBeenCalled();
		expect(runSimctl).not.toHaveBeenCalled();
	});

	it.each([
		[
			'boots',
			(world: ReturnType<typeof setup>['world']) => {
				world.records = [record({ state: 'booted' })];
			},
			'This Simulator is running. Shut it down first.',
		],
		[
			'gets a lane',
			(world: ReturnType<typeof setup>['world']) => {
				world.holds.set(OLD, hold(OLD, 'lane'));
			},
			'A lane runs on this Simulator. Stop the lane first.',
		],
	])(
		'spares one that %s while the operator decides',
		async (_case, use, error) => {
			const { runSimctl, service, world } = setup();
			const result = await service.delete({ udids: [OLD] }, async () => {
				use(world);
				return true;
			});
			expect(result.deleted).toEqual([]);
			expect(result.failed).toEqual([
				{ udid: OLD, name: 'Example Phone', error },
			]);
			expect(runSimctl).not.toHaveBeenCalled();
		}
	);

	it.each([
		['was used and shut down again', { lastUsedAt: NOW }],
		['was renamed', { name: 'New phone' }],
		['was paired', { pairedWith: 'Example Watch' }],
		['changed runtime', { runtimeName: 'iOS 26.1' }],
		['changed availability', { isAvailable: false }],
	])(
		'spares a Simulator that %s after confirmation opened',
		async (_case, change) => {
			const { runSimctl, service, world } = setup();
			const result = await service.delete({ udids: [OLD] }, async () => {
				world.records = [record(change)];
				return true;
			});
			expect(result.deleted).toEqual([]);
			expect(result.failed[0]?.error).toContain('changed');
			expect(runSimctl).not.toHaveBeenCalled();
		}
	);

	it('accepts loss of a pairing when this batch already deleted the partner', async () => {
		const { deviceRecords, service, confirm } = setup();
		const paired = record({
			udid: OTHER,
			pairedWith: 'Example Watch',
			pairedWithUdid: OLD,
		});
		deviceRecords
			.mockResolvedValueOnce([record(), paired])
			.mockResolvedValueOnce([record(), paired])
			.mockResolvedValueOnce([record({ udid: OTHER })]);
		const result = await service.delete({ udids: [OLD, OTHER] }, confirm);
		expect(result.deleted).toEqual([OLD, OTHER]);
	});

	it('rejects a new pairing even if both phones share a name', async () => {
		const { service, world } = setup({
			records: [
				record({ pairedWith: 'Phone', pairedWithUdid: OTHER }),
				record({ udid: OTHER }),
			],
		});
		const result = await service.delete({ udids: [OLD] }, async () => {
			world.records = [
				record({ pairedWith: 'Phone', pairedWithUdid: THIRD }),
				record({ udid: THIRD }),
			];
			return true;
		});
		expect(result.failed[0]?.error).toContain('changed');
		expect(result.deleted).toEqual([]);
	});

	it('keeps the deletion receipt if the final inventory read fails', async () => {
		const { deviceRecords, service, confirm } = setup();
		deviceRecords
			.mockResolvedValueOnce([record()])
			.mockResolvedValueOnce([record()])
			.mockRejectedValueOnce(new Error('Xcode unavailable'));
		const result = await service.delete({ udids: [OLD] }, confirm);
		expect(result).toMatchObject({
			confirmed: true,
			deleted: [OLD],
			failed: [],
			inventory: null,
		});
	});

	it('does not wait for a Simulator that something is working on', async () => {
		const { confirm, coordinator, runSimctl, service } = setup();
		let finish: () => void = () => undefined;
		const work = coordinator.runExclusive(
			OLD,
			new AbortController().signal,
			() =>
				new Promise<void>((resolve) => {
					finish = resolve;
				})
		);
		const result = await service.delete({ udids: [OLD] }, confirm);
		expect(result.failed[0]?.error).toBe(
			'RN Devtools is working on this Simulator. Wait for that to finish.'
		);
		expect(runSimctl).not.toHaveBeenCalled();
		finish();
		await work;
	});

	it('goes on after one fails, and treats one already gone as deleted', async () => {
		const { onLog, service, world } = setup({
			records: [record(), record({ udid: OTHER }), record({ udid: THIRD })],
		});
		world.refusals.set(OLD, 'An error was encountered.');
		const result = await service.delete(
			{ udids: [OLD, OTHER, THIRD] },
			async () => {
				world.records = world.records.filter(({ udid }) => udid !== OTHER);
				return true;
			}
		);
		expect(result.deleted).toEqual([OTHER, THIRD]);
		expect(result.failed).toEqual([
			{
				udid: OLD,
				name: 'Example Phone',
				error: expect.stringContaining('An error was encountered.'),
			},
		]);
		expect(onLog).toHaveBeenCalledWith(
			'warn',
			expect.stringContaining(`Could not delete Example Phone (${OLD})`)
		);
	});

	it('takes one deletion at a time', async () => {
		const { confirm, service } = setup();
		let answer: (confirmed: boolean) => void = () => undefined;
		const first = service.delete(
			{ udids: [OLD] },
			() =>
				new Promise<boolean>((resolve) => {
					answer = resolve;
				})
		);
		await expect(service.delete({ udids: [OLD] }, confirm)).rejects.toThrow(
			'Simulators are already being deleted.'
		);
		expect(confirm).not.toHaveBeenCalled();
		await vi.waitFor(() => answer(false));
		await first.catch(() => undefined);
		await expect(
			service.delete({ udids: [OLD] }, confirm)
		).resolves.toMatchObject({ deleted: [OLD] });
	});

	it('starts no deletion once the app quits', async () => {
		const { runSimctl, service } = setup({
			records: [record(), record({ udid: OTHER })],
		});
		await service
			.delete({ udids: [OLD, OTHER] }, async () => {
				service.stop();
				return true;
			})
			.catch(() => undefined);
		expect(runSimctl).not.toHaveBeenCalled();
	});
});

describe('Simulator deletion protection', () => {
	const lock = { udids: [OLD.toLowerCase()], protectedFromDeletion: true };
	const unlock = { udids: [OLD], protectedFromDeletion: false };
	const pair = [
		record({
			pairedWith: 'Example Watch',
			pairedWithUdid: OTHER.toLowerCase(),
		}),
		record({
			udid: OTHER,
			name: 'Example Watch',
			pairedWith: 'Example Phone',
			pairedWithUdid: OLD,
		}),
	];

	it('applies saved locks by exact UDID ahead of all other reasons, including while a device runs', async () => {
		const { service, confirm, runSimctl, saveProtected } = setup({
			records: [
				record({ state: 'booted' }),
				record({ udid: OTHER, isAvailable: false }),
			],
			readProtected: () => [OLD.toLowerCase(), OTHER],
		});
		expect(service.isProtected(OLD)).toBe(true);
		const { simulators } = await service.inventory();
		for (const simulator of simulators) {
			expect(simulator).toMatchObject({
				protectedFromDeletion: true,
				inUse: 'protected',
			});
			expect(simulator.suggestion).toBeUndefined();
		}
		const result = await service.delete({ udids: [OLD, OTHER] }, confirm);
		expect(result.failed).toHaveLength(2);
		expect(confirm).not.toHaveBeenCalled();
		expect(runSimctl).not.toHaveBeenCalled();
		await expect(service.assertDeletable(OLD)).rejects.toThrow('protected');
		const after = await service.setProtection(unlock);
		expect(saveProtected).toHaveBeenCalledExactlyOnceWith([OTHER]);
		expect(after.simulators[0]?.protectedFromDeletion).toBeUndefined();
		expect(after.simulators[0]?.inUse).toBe('running');
	});

	it('never offers paired devices as suggestions, but allows a manual deletion when both are free', async () => {
		const { service, confirm } = setup({ records: pair });
		for (const simulator of (await service.inventory()).simulators) {
			expect(simulator.suggestion).toBeUndefined();
			expect(simulator.inUse).toBeUndefined();
		}
		expect((await service.delete({ udids: [OLD] }, confirm)).deleted).toEqual([
			OLD,
		]);
		expect(confirm).toHaveBeenCalledOnce();
	});

	it.each(['held', 'busy', 'booted', 'protected', 'missing'] as const)(
		'rechecks a %s partner after confirmation and blocks both delete paths',
		async (reason) => {
			const { service, world, runSimctl } = setup({ records: pair });
			const result = await service.delete({ udids: [OLD] }, async () => {
				switch (reason) {
					case 'held':
						world.holds.set(OTHER, hold(OTHER, 'claim'));
						break;
					case 'busy':
						world.recipeRuns.push({ status: 'running', targetUdids: [OTHER] });
						break;
					case 'booted':
						world.records = pair.map((entry) =>
							entry.udid === OTHER ? { ...entry, state: 'booted' } : entry
						);
						break;
					case 'protected':
						await service.setProtection({ ...lock, udids: [OTHER] });
						break;
					case 'missing':
						world.records = pair.slice(0, 1);
						break;
				}
				return true;
			});
			expect(result.failed[0]?.error).toContain('paired Simulator');
			expect(result.inventory?.simulators[0]?.inUse).toBe('paired');
			expect(runSimctl).not.toHaveBeenCalled();
			await expect(service.assertDeletable(OLD)).rejects.toThrow(
				'paired Simulator'
			);
		}
	);

	it('checks a watch that only names the phone in the reverse direction and rejects unverifiable pairings', async () => {
		const { service, world } = setup({
			records: [
				record(),
				record({
					udid: OTHER,
					pairedWith: 'Example Phone',
					pairedWithUdid: OLD,
				}),
				record({ udid: THIRD, pairedWith: 'Unknown Phone' }),
			],
		});
		world.holds.set(OTHER, hold(OTHER, 'lane'));
		const inventory = await service.inventory();
		expect(inventory.simulators.map(({ inUse }) => inUse)).toEqual([
			'paired',
			'lane',
			'paired',
		]);
	});

	it('checks the exact target after fresh reads and ignores only the current Delete job', async () => {
		const { service, world, deviceRecords } = setup();
		world.jobs.push({
			deviceUdid: OLD,
			actionId: 'delete-me',
			status: 'running',
		});
		await expect(
			service.assertDeletable(OLD.toLowerCase(), 'delete-me')
		).resolves.toBeUndefined();
		await expect(service.assertDeletable(OLD, 'different')).rejects.toThrow(
			'working on'
		);
		await expect(service.assertDeletable(OTHER, 'delete-me')).rejects.toThrow(
			'not present'
		);
		deviceRecords.mockImplementationOnce(async () => {
			world.holds.set(OLD, hold(OLD, 'claim'));
			return world.records;
		});
		await expect(service.assertDeletable(OLD, 'delete-me')).rejects.toThrow(
			'claimed'
		);
	});

	it('applies a lock immediately, even while confirmation is open, then rolls it back if the disk write fails', async () => {
		const { service, saveProtected, runSimctl } = setup();
		let fail = () => {};
		saveProtected.mockImplementationOnce(
			() =>
				new Promise<void>((_resolve, reject) => {
					fail = () => reject(new Error('disk full'));
				})
		);
		let saving: Promise<unknown> | undefined;
		const result = await service.delete({ udids: [OLD] }, async () => {
			saving = service.setProtection(lock);
			expect(service.isProtected(OLD)).toBe(true);
			return true;
		});
		expect(result.failed[0]?.error).toContain('protected');
		expect(runSimctl).not.toHaveBeenCalled();
		fail();
		await expect(saving).rejects.toThrow('disk full');
		expect(service.isProtected(OLD)).toBe(false);
		await service.setProtection(lock);
		expect(service.isProtected(OLD)).toBe(true);
	});

	it('retains protection during and after a failed unlock, including a competing lock on the same device', async () => {
		const { service, saveProtected } = setup({ readProtected: () => [OLD] });
		saveProtected.mockRejectedValueOnce(new Error('write failed'));
		const unlocking = service.setProtection(unlock);
		expect(service.isProtected(OLD)).toBe(true);
		await expect(unlocking).rejects.toThrow('write failed');
		expect(service.isProtected(OLD)).toBe(true);
		const first = service.setProtection(unlock);
		const second = service.setProtection(lock);
		await first;
		expect(service.isProtected(OLD)).toBe(true);
		await second;
		expect(service.isProtected(OLD)).toBe(true);
		expect(saveProtected.mock.calls.map(([ids]) => ids)).toEqual([
			[],
			[],
			[OLD],
		]);
	});

	it('merges queued edits, preserving locks on devices absent from the current Xcode inventory', async () => {
		const { service, saveProtected } = setup({
			readProtected: () => [THIRD],
			records: pair,
		});
		const first = service.setProtection(lock);
		const second = service.setProtection({ ...lock, udids: [OTHER] });
		expect(service.isProtected(OTHER)).toBe(true);
		await Promise.all([first, second]);
		expect(saveProtected.mock.calls.map(([ids]) => ids)).toEqual([
			[THIRD, OLD],
			[THIRD, OLD, OTHER],
		]);
		expect(service.isProtected(THIRD)).toBe(true);
	});

	it('keeps an overlapping pending lock when the first write fails', async () => {
		const { service, saveProtected } = setup();
		let finish = () => {};
		saveProtected
			.mockRejectedValueOnce(new Error('write failed'))
			.mockImplementationOnce(
				() =>
					new Promise<void>((resolve) => {
						finish = resolve;
					})
			);
		const first = service.setProtection(lock);
		const second = service.setProtection(lock);
		await expect(first).rejects.toThrow('write failed');
		expect(service.isProtected(OLD)).toBe(true);
		await vi.waitFor(() => expect(saveProtected).toHaveBeenCalledTimes(2));
		finish();
		await second;
		expect(service.isProtected(OLD)).toBe(true);
	});

	it('fails closed on unreadable lock data and never overwrites it', async () => {
		const { service, confirm, runSimctl, saveProtected } = setup({
			readProtected: () => {
				throw new Error('unreadable protection');
			},
		});
		expect(() => service.isProtected(OLD)).toThrow('unreadable protection');
		await expect(service.delete({ udids: [OLD] }, confirm)).rejects.toThrow(
			'unreadable protection'
		);
		await expect(service.assertDeletable(OLD)).rejects.toThrow(
			'unreadable protection'
		);
		await expect(service.setProtection(unlock)).rejects.toThrow(
			'unreadable protection'
		);
		expect(confirm).not.toHaveBeenCalled();
		expect(runSimctl).not.toHaveBeenCalled();
		expect(saveProtected).not.toHaveBeenCalled();
	});

	it('distinguishes a failed refresh from a failed save', async () => {
		const { service, deviceRecords } = setup({ readProtected: () => [OLD] });
		deviceRecords.mockRejectedValueOnce(new Error('Xcode unavailable'));
		await expect(service.setProtection(unlock)).rejects.toThrow(
			'Protection changes were saved'
		);
		expect(service.isProtected(OLD)).toBe(false);
		expect(
			(await service.inventory()).simulators[0]?.protectedFromDeletion
		).toBeUndefined();
	});

	it('drains accepted protection writes during quit and refuses new ones', async () => {
		const { service, saveProtected } = setup();
		let finish = () => {};
		saveProtected.mockImplementationOnce(
			() =>
				new Promise<void>((resolve) => {
					finish = resolve;
				})
		);
		const first = service.setProtection(lock);
		const second = service.setProtection(unlock);
		const stopped = service.stop();
		await expect(service.setProtection(lock)).rejects.toThrow('quitting');
		await vi.waitFor(() => expect(saveProtected).toHaveBeenCalledOnce());
		finish();
		await stopped;
		expect(saveProtected.mock.calls.map(([ids]) => ids)).toEqual([[OLD], []]);
		expect(service.isProtected(OLD)).toBe(false);
		await Promise.all([first, second]);
	});
});
