import { createElement } from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import { describe, expect, it } from 'vitest';
import type { SimulatorCleanup } from '@/lib/simulator-cleanup';
import type { CleanupSimulator } from '../../../shared/simulator-cleanup-protocol';
import { FleetCleanup } from './fleet-cleanup';

const SIMULATOR: CleanupSimulator = {
	udid: '11111111-2222-3333-4444-555555555555',
	name: 'Example Phone',
	family: 'phone',
	runtimeName: 'iOS 26.0',
	sizeBytes: 2 * 1024 ** 3,
};

function render(overrides: Partial<SimulatorCleanup> = {}): string {
	const cleanup: SimulatorCleanup = {
		isAvailable: true,
		inventory: undefined,
		error: null,
		isLoading: false,
		isDeleting: false,
		isSaving: false,
		setProtection: async () => false,
		reload: async () => undefined,
		deleteSimulators: async () => undefined,
		...overrides,
	};
	return renderToStaticMarkup(
		createElement(FleetCleanup, { cleanup, onClose: () => undefined })
	);
}

describe('FleetCleanup', () => {
	it('starts with nothing selected and only offers its suggestions', () => {
		const markup = render({
			inventory: {
				simulators: [
					{ ...SIMULATOR, suggestion: 'never-used' },
					{
						...SIMULATOR,
						udid: 'AAAAAAAA-2222-3333-4444-555555555555',
						inUse: 'lane',
					},
				],
			},
		});
		expect(markup).toContain('2 Simulators · 4.0 GB');
		expect(markup).toContain('Select suggested (1)');
		expect(markup).toContain('2.0 GB suggested');
		expect(markup).toMatch(
			/<button[^>]*disabled=""[^>]*>[^<]*<svg[^>]*lucide-trash/
		);
	});

	it('distinguishes the full estimate from the number selected in one batch', () => {
		const markup = render({
			inventory: {
				simulators: Array.from({ length: 23 }, (_, i) => ({
					...SIMULATOR,
					udid: String(i),
					suggestion: 'unused',
				})),
			},
		});
		expect(markup).toContain('Select first 20 of 23');
		expect(markup).toContain('46.0 GB suggested');
	});

	it('does not count missing size measurements as zero bytes', () => {
		const { sizeBytes: _size, ...unknown } = SIMULATOR;
		expect(render({ inventory: { simulators: [unknown] } })).toContain(
			'1 Simulator · Size unknown'
		);
		expect(
			render({
				inventory: {
					simulators: [
						SIMULATOR,
						{ ...unknown, udid: 'AAAAAAAA-2222-3333-4444-555555555555' },
					],
				},
			})
		).toContain('2 Simulators · 2.0 GB + 1 unknown');
	});

	it('shows that it is looking, and what went wrong', () => {
		expect(render({ isLoading: true })).toContain('Looking for Simulators');
		const failed = render({ error: 'simctl failed.' });
		expect(failed).toContain('simctl failed.');
		expect(failed).not.toContain('Looking for Simulators</');
	});
});
