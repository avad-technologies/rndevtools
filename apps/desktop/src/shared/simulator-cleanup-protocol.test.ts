import { describe, expect, it } from 'vitest';
import {
	MAX_CLEANUP_DELETIONS,
	simulatorCleanupSuggestion,
	simulatorDeletionProtectionRequestSchema,
	simulatorDeletionRequestSchema,
	simulatorLastUseText,
	UNUSED_SIMULATOR_DAYS,
} from './simulator-cleanup-protocol';

const DAY = 24 * 60 * 60_000;
const NOW = 1_000 * DAY;
const LONG_AGO = NOW - UNUSED_SIMULATOR_DAYS * DAY;
const LATELY = LONG_AGO + 1;

function udid(index: number): string {
	return `11111111-2222-3333-4444-${String(index).padStart(12, '0')}`;
}

describe('simulatorCleanupSuggestion', () => {
	it.each([
		['used lately', { lastUsedAt: LATELY }, undefined],
		['unused for the whole window', { lastUsedAt: LONG_AGO }, 'unused'],
		['never booted, made long ago', { createdAt: LONG_AGO }, 'never-used'],
		['never booted, made lately', { createdAt: LATELY }, undefined],
		['never booted, made nobody knows when', {}, undefined],
		[
			'used lately, made long ago',
			{ lastUsedAt: LATELY, createdAt: LONG_AGO },
			undefined,
		],
	])('for one %s', (_case, dates, expected) => {
		expect(
			simulatorCleanupSuggestion({ isAvailable: true, ...dates }, NOW)
		).toBe(expected);
	});

	it('suggests one that cannot boot, however lately it was used', () => {
		expect(
			simulatorCleanupSuggestion({ isAvailable: false, lastUsedAt: NOW }, NOW)
		).toBe('unavailable');
	});

	it.each(['lane', 'claim', 'busy', 'running', 'protected', 'paired'] as const)(
		'never suggests one in use (%s)',
		(inUse) => {
			for (const isAvailable of [true, false]) {
				expect(
					simulatorCleanupSuggestion(
						{ isAvailable, lastUsedAt: LONG_AGO, inUse },
						NOW
					)
				).toBeUndefined();
			}
		}
	);

	it.each([
		{ protectedFromDeletion: true },
		{ pairedWith: 'Example Watch' },
		{ pairedWithUdid: udid(2) },
	])('never suggests %o even when the runtime is gone', (guard) => {
		expect(
			simulatorCleanupSuggestion(
				{
					isAvailable: false,
					lastUsedAt: LONG_AGO,
					...guard,
				},
				NOW
			)
		).toBeUndefined();
	});
});

describe('simulatorLastUseText', () => {
	it.each([
		[undefined, 'Never used'],
		[NOW, 'Last used less than a day ago'],
		// A clock that was set back must not read as negative days.
		[NOW + DAY, 'Last used less than a day ago'],
		[NOW - DAY, 'Last used 1 day ago'],
		[NOW - 45.5 * DAY, 'Last used 45 days ago'],
	])('reads %s as "%s"', (lastUsedAt, expected) => {
		expect(simulatorLastUseText(lastUsedAt, NOW)).toBe(expected);
	});
});

describe('simulatorDeletionRequestSchema', () => {
	const many = Array.from({ length: MAX_CLEANUP_DELETIONS + 1 }, (_, index) =>
		udid(index)
	);

	it('takes as many Simulators as one confirmation can name', () => {
		const udids = many.slice(1);
		expect(simulatorDeletionRequestSchema.parse({ udids })).toEqual({ udids });
		for (const protectedFromDeletion of [true, false]) {
			const request = { udids, protectedFromDeletion };
			expect(simulatorDeletionProtectionRequestSchema.parse(request)).toEqual(
				request
			);
		}
		expect(
			simulatorDeletionProtectionRequestSchema.safeParse({ udids }).success
		).toBe(false);
		expect(
			simulatorDeletionProtectionRequestSchema.safeParse({
				udids,
				protectedFromDeletion: 'false',
			}).success
		).toBe(false);
	});

	it.each([
		['none', { udids: [] }],
		['too many', { udids: many }],
		['something other than a UDID', { udids: ['all'] }],
		[
			'the same one twice',
			{
				udids: [
					'aaaaaaaa-2222-3333-4444-555555555555',
					'AAAAAAAA-2222-3333-4444-555555555555',
				],
			},
		],
		['anything else besides', { udids: [udid(1)], confirmed: true }],
	])('refuses %s', (_case, request) => {
		expect(simulatorDeletionRequestSchema.safeParse(request).success).toBe(
			false
		);
		expect(
			simulatorDeletionProtectionRequestSchema.safeParse({
				...request,
				protectedFromDeletion: true,
			}).success
		).toBe(false);
	});
});
