import { describe, expect, it } from 'vitest';
import { batchShutdownBlockers } from './simulator-batch';
import { simulatorActionSchema } from './simulator-protocol';

const udid = 'AAAAAAAA-2222-3333-4444-555555555555';
const lower = udid.toLowerCase();
const job = {
	id: 'simulator-job-1',
	actionId: 'batch-shutdown',
	kind: 'device.shutdown',
	status: 'running' as const,
	phase: 'running',
	progressSequence: 1,
	createdAt: 1,
	message: '',
	deviceUdid: lower,
};

function recheck(
	overrides: Partial<Parameters<typeof batchShutdownBlockers>[0]> = {}
) {
	return batchShutdownBlockers({
		simulator: { jobs: [job] },
		ignoreActionId: job.actionId,
		holds: [],
		lanes: [],
		slimming: { jobs: [] },
		recipes: { runs: [] },
		idleShutdown: { keepAwake: [], byDevice: {} },
		...overrides,
	}).get(udid);
}

describe('batch shutdown', () => {
	it('keeps single shutdown unchanged and accepts the flag only for bulk shutdown', () => {
		const action = { kind: 'device.shutdown', actionId: job.actionId, udid };
		expect(simulatorActionSchema.parse(action)).toEqual(action);
		const batch = { ...action, batch: true };
		expect(simulatorActionSchema.parse(batch)).toEqual(batch);
		expect(
			simulatorActionSchema.safeParse({ ...batch, kind: 'device.boot' }).success
		).toBe(false);
		expect(
			simulatorActionSchema.safeParse({ ...batch, batch: false }).success
		).toBe(false);
	});

	it('excludes only its own queued job and protects even a recording started while queued', () => {
		expect(recheck()).toBeUndefined();
		const recording = {
			...job,
			actionId: 'record',
			id: 'simulator-job-2',
			kind: 'capture.video',
		};
		expect(recheck({ simulator: { jobs: [job, recording] } })).toBe(
			'Simulator job running'
		);
		expect(
			recheck({
				simulator: { jobs: [job, { ...recording, status: 'complete' }] },
			})
		).toBeUndefined();
	});

	it('protects a lane reservation before it appears as a hold, and protects both hold kinds', () => {
		expect(recheck({ lanes: [{ simulatorUdid: lower }] })).toBe('Has a lane');
		expect(recheck({ holds: [{ simulatorUdid: lower, via: 'lane' }] })).toBe(
			'Has a lane'
		);
		expect(recheck({ holds: [{ simulatorUdid: lower, via: 'claim' }] })).toBe(
			'Claimed'
		);
	});

	it('protects kept-awake devices and temporary snoozes even when an active job masks the reason', () => {
		const device = {
			udid: lower,
			status: 'protected' as const,
			lastActivityAt: 1,
		};
		expect(
			recheck({ idleShutdown: { keepAwake: [lower], byDevice: {} } })
		).toBe('Kept awake');
		expect(
			recheck({
				idleShutdown: {
					keepAwake: [],
					byDevice: {
						[lower]: { ...device, protectionReason: 'kept-awake' },
					},
				},
			})
		).toBe('Kept awake');
		expect(
			recheck({
				idleShutdown: {
					keepAwake: [],
					byDevice: {
						[lower]: {
							...device,
							protectionReason: 'active-job',
							snoozedUntil: 3_600_000,
						},
					},
				},
			})
		).toBe('Kept awake');
	});

	it('protects a target during a Slimming job and during recipe teardown', () => {
		expect(
			recheck({
				slimming: {
					jobs: [
						{
							...job,
							actionId: 'apply',
							kind: 'profile.apply',
							currentIndex: 0,
							total: 1,
							targets: [
								{ simulatorUdid: lower, status: 'running', message: '' },
							],
						},
					],
				},
			})
		).toBe('Slimming job running');
		expect(
			recheck({
				recipes: {
					runs: [
						{
							...job,
							actionId: 'recipe',
							status: 'cancelling',
							recipeId: 'smoke',
							recipeRevision: 1,
							evidenceId: 'evidence',
							concurrency: 1,
							targetUdids: [lower],
							targets: [],
						},
					],
				},
			})
		).toBe('Recipe run in progress');
	});
});
