import { describe, expect, it } from 'vitest';
import {
	type CleanupSimulator,
	MAX_CLEANUP_DELETIONS,
} from '../../shared/simulator-cleanup-protocol';
import {
	type CleanupFilter,
	cleanupDetail,
	cleanupLabel,
	cleanupRows,
	cleanupWatchKey,
	deletionOutcome,
	filterCleanupRows,
	isCleanupSuggestion,
	retainedCleanupSelection,
} from './cleanup-model';

const DAY = 24 * 60 * 60_000;
const NOW = Date.UTC(2026, 0, 31, 12);

function simulator(
	udid: string,
	overrides: Partial<CleanupSimulator> = {}
): CleanupSimulator {
	return {
		udid,
		name: `Example ${udid}`,
		family: 'phone',
		runtimeName: 'iOS 26.0',
		lastUsedAt: NOW - DAY,
		...overrides,
	};
}

describe('cleanupRows', () => {
	it('puts suggestions first and those in use last, longest unused first', () => {
		const { lastUsedAt: _never, ...unused } = simulator('never');
		const rows = cleanupRows([
			simulator('in-use', { inUse: 'lane', lastUsedAt: NOW - 90 * DAY }),
			simulator('kept-recent'),
			simulator('kept-older', { lastUsedAt: NOW - 9 * DAY }),
			simulator('unused', {
				suggestion: 'unused',
				lastUsedAt: NOW - 40 * DAY,
			}),
			{ ...unused, suggestion: 'never-used' },
		]);
		expect(rows.map(({ udid }) => udid)).toEqual([
			'never',
			'unused',
			'kept-older',
			'kept-recent',
			'in-use',
		]);
		expect(rows.filter(isCleanupSuggestion).map(({ udid }) => udid)).toEqual([
			'never',
			'unused',
		]);
	});

	it('sorts by known size with protected devices last and keeps suggestions explicit', () => {
		const rows = cleanupRows(
			[
				simulator('held', { inUse: 'claim', sizeBytes: 99 }),
				simulator('unknown'),
				simulator('old', { suggestion: 'unused', sizeBytes: 1 }),
				simulator('large', { sizeBytes: 10 }),
			],
			true
		);
		expect(rows.map(({ udid }) => udid)).toEqual([
			'large',
			'old',
			'unknown',
			'held',
		]);
		expect(rows.filter(isCleanupSuggestion).map(({ udid }) => udid)).toEqual([
			'old',
		]);
	});

	it('counts the entire list but only selects as many as one deletion takes', () => {
		const many = Array.from({ length: MAX_CLEANUP_DELETIONS + 5 }, (_, index) =>
			simulator(String(index), { suggestion: 'unused' })
		);
		expect(many.filter(isCleanupSuggestion)).toHaveLength(many.length);
		expect(retainedCleanupSelection(many, many)).toHaveLength(
			MAX_CLEANUP_DELETIONS
		);
	});
});

describe('retainedCleanupSelection', () => {
	it('permanently drops missing, claimed, reused, renamed and newly paired devices', () => {
		const picked = ['gone', 'free', 'held', 'used', 'renamed', 'paired'].map(
			(id) => simulator(id)
		);
		const retained = retainedCleanupSelection(picked, [
			simulator('free', { sizeBytes: 100 }),
			simulator('held', { inUse: 'claim' }),
			simulator('used', { lastUsedAt: NOW }),
			simulator('renamed', { name: 'New name' }),
			simulator('paired', { pairedWith: 'Example Watch' }),
		]);
		expect(retained).toEqual([simulator('free', { sizeBytes: 100 })]);
		expect(retainedCleanupSelection(retained, picked)).toEqual([
			simulator('free'),
		]);
	});
});

describe('cleanupWatchKey', () => {
	const PHONE = 'AAAAAAAA-2222-3333-4444-555555555555';
	const job = { deviceUdid: PHONE, status: 'running' };
	const key = ({
		name = 'Example Phone',
		state = 'shutdown',
		holds = {},
		jobs = [],
		slimmingJobs = [],
		runs = [],
	}: {
		name?: string;
		state?: string;
		holds?: Record<string, { via: string }>;
		jobs?: unknown[];
		slimmingJobs?: unknown[];
		runs?: unknown[];
	} = {}) =>
		cleanupWatchKey({
			simulator: { devices: [{ udid: PHONE, name, state }], jobs },
			holds,
			slimming: { jobs: slimmingJobs },
			recipes: { runs },
		} as unknown as Parameters<typeof cleanupWatchKey>[0]);

	it.each([
		['is renamed', { name: 'Example Tablet' }],
		['boots', { state: 'booted' }],
		['gets a lane', { holds: { [PHONE]: { via: 'lane' } } }],
		['is claimed', { holds: { [PHONE]: { via: 'claim' } } }],
		['has a job', { jobs: [job] }],
		['is slimmed', { slimmingJobs: [{ targets: [{ simulatorUdid: PHONE }] }] }],
		['has a recipe', { runs: [{ status: 'running', targetUdids: [PHONE] }] }],
	])('changes when a Simulator %s', (_case, change) => {
		expect(key(change)).not.toBe(key());
	});

	it('changes back when the work ends, and tells a lane from a claim', () => {
		expect(key({ jobs: [{ ...job, status: 'complete' }] })).toBe(key());
		expect(key({ holds: { [PHONE]: { via: 'lane' } } })).not.toBe(
			key({ holds: { [PHONE]: { via: 'claim' } } })
		);
	});

	it('leaves out work on a running Simulator, which cannot be deleted anyway', () => {
		expect(key({ state: 'booted', jobs: [job] })).toBe(
			key({ state: 'booted' })
		);
	});
});

describe('what a row says', () => {
	it('gives the last use, or why it has to stay', () => {
		expect(cleanupDetail(simulator('a'), NOW)).toBe('Last used 1 day ago');
		expect(cleanupDetail(simulator('a', { inUse: 'running' }), NOW)).toBe(
			'This Simulator is running. Shut it down first.'
		);
		const { lastUsedAt: _never, ...unused } = simulator('a', {
			createdAt: NOW - 60 * DAY,
			pairedWith: 'Example Watch',
		});
		expect(cleanupDetail(unused, NOW)).toMatch(
			/^Never used · created .*2025.* · paired with Example Watch$/
		);
	});

	it.each([
		[{ suggestion: 'unavailable' }, 'Cannot boot'],
		[{ suggestion: 'never-used' }, 'Never used'],
		[{ suggestion: 'unused' }, 'Unused'],
		[{ inUse: 'lane' }, 'Has a lane'],
		[{ inUse: 'claim' }, 'Claimed'],
		[{ inUse: 'busy' }, 'Busy'],
		[{ inUse: 'running' }, 'Running'],
		[{}, undefined],
	] as const)('labels %o', (state, text) => {
		expect(cleanupLabel(simulator('a', state))?.text).toBe(text);
	});
});

describe('deletionOutcome', () => {
	it('says nothing about one the operator cancelled', () => {
		expect(
			deletionOutcome({ confirmed: false, deleted: [], failed: [] })
		).toBeUndefined();
	});

	it('counts what went, and names what did not', () => {
		expect(
			deletionOutcome({ confirmed: true, deleted: ['a'], failed: [] })
		).toEqual({ title: 'Deleted 1 Simulator.', detail: '', failed: false });
		expect(
			deletionOutcome({
				confirmed: true,
				deleted: ['a', 'b'],
				failed: [{ udid: 'c', name: 'Example c', error: 'It would not go.' }],
			})
		).toEqual({
			title: '1 Simulator could not be deleted.',
			detail: 'Deleted 2 Simulators. Example c: It would not go.',
			failed: true,
		});
	});
});

describe('cleanup filters and protection', () => {
	const old = simulator('AAAA1111', {
		name: 'Example Phone',
		runtimeName: 'iOS 26.1',
		lastUsedAt: NOW - 60 * DAY,
		suggestion: 'unused',
	});
	const unavailable = simulator('BBBB2222', { suggestion: 'unavailable' });
	const paired = simulator('pair', { pairedWith: 'Example Watch' });
	const locked = simulator('lock', {
		isAvailable: false,
		protectedFromDeletion: true,
		inUse: 'protected',
	});
	const busy = simulator('held', { inUse: 'claim' });
	const inventory = [old, unavailable, paired, locked, busy];
	const filter = (mode: CleanupFilter, query = '') =>
		filterCleanupRows(inventory, mode, query, NOW);

	it('matches multiple search terms across the runtime, UDID, device and pairing', () => {
		expect(filter('all', '   aAaa  26.1   PHOne ')).toEqual([old]);
		expect(filter('paired', 'watch')).toEqual([paired]);
		expect(filter('unavailable', 'AAA')).toEqual([]);
		expect(filter('unavailable')).toEqual([unavailable, locked]);
		expect(filter('inUse')).toEqual([busy]);
		expect(filter('protected')).toEqual([locked]);
		expect(filter('suggested')).toEqual([old, unavailable]);
	});
	it('distinguishes old devices from unavailable ones on the exact day boundary', () => {
		expect(filter('unused30')).toEqual([old]);
		expect(filter('unused60')).toEqual([old]);
		expect(filter('unused90')).toEqual([]);
		const { lastUsedAt: _unused, ...unknown } = old;
		const never = { ...unknown, createdAt: NOW - 90 * DAY };
		expect(filterCleanupRows([unknown, never], 'unused90', '', NOW)).toEqual([
			never,
		]);
	});
	it('does not carry hidden choices or a prior lock selection over to deletion', () => {
		expect(
			retainedCleanupSelection([old, unavailable], filter('unused60'))
		).toEqual([old]);
		expect(retainedCleanupSelection([locked], inventory, true)).toEqual([
			locked,
		]);
		const unlocked = simulator('lock');
		expect(retainedCleanupSelection([locked], [unlocked])).toEqual([]);
		expect(retainedCleanupSelection([locked], [unlocked], true)).toEqual([]);
		expect(retainedCleanupSelection([unlocked], [locked])).toEqual([]);
		expect(
			[locked, paired, busy].filter((row) =>
				isCleanupSuggestion({ ...row, suggestion: 'unused' })
			)
		).toEqual([]);
	});
});
