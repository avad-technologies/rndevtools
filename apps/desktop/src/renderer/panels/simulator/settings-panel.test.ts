import { createElement } from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import { describe, expect, it } from 'vitest';
import { formatClock } from '@/lib/format';
import { createSupabaseDemoState } from '../../../shared/supabase-demo-data';
import {
	capabilityGuidance,
	capabilityOnboardingAction,
	capabilityReadiness,
	IdleSimulatorShutdownSurface,
	KeptAwakeRow,
	localSupabaseReadiness,
	movePick,
	PickOrderSurface,
	persistentCaptureProviderStatus,
} from './settings-panel';

describe('Simulator Settings capability guidance', () => {
	it('shows concrete permission guidance without claiming an unavailable action', () => {
		expect(
			capabilityGuidance(
				{
					status: 'unavailable',
					unavailableGuidance:
						'Grant access in macOS System Settings > Privacy & Security, then restart it.',
				},
				true
			)
		).toBe(
			'Grant access in macOS System Settings > Privacy & Security, then restart it.'
		);
	});

	it('gives visible desktop and discovery recovery steps', () => {
		const capability = {
			status: 'checking' as const,
			unavailableGuidance: 'Install the required capability.',
		};
		expect(capabilityGuidance(capability, false)).toContain(
			'installed desktop app'
		);
		expect(capabilityGuidance(capability, true)).toContain('still running');
	});

	it('directs available integrations to their feature-owned workspace', () => {
		expect(
			capabilityGuidance(
				{
					status: 'available',
					unavailableGuidance: 'Not used while available.',
				},
				true
			)
		).toContain('feature-owned workspace');
	});

	it('maps only supported main-owned onboarding operations', () => {
		expect(capabilityOnboardingAction('xcode')).toMatchObject({
			operation: { kind: 'toolchain.selectXcode' },
		});
		expect(capabilityOnboardingAction('screen-recording')).toMatchObject({
			operation: {
				kind: 'privacy.openSettings',
				permission: 'screen_recording',
			},
		});
		expect(capabilityOnboardingAction('audio-capture')).toMatchObject({
			operation: { kind: 'privacy.openSettings', permission: 'microphone' },
		});
		expect(capabilityOnboardingAction('agent-cli')).toMatchObject({
			label: 'Reveal CLI',
			operation: { kind: 'agentCli.reveal' },
		});
		expect(capabilityOnboardingAction('physical-devices')).toBeNull();
	});

	it('does not call API or hardware probes ready before a persistent provider exists', () => {
		expect(persistentCaptureProviderStatus(false, true)).toBe('unavailable');
		expect(persistentCaptureProviderStatus(undefined, true)).toBe(
			'unavailable'
		);
		expect(persistentCaptureProviderStatus(true, false)).toBe('unavailable');
		expect(persistentCaptureProviderStatus(true, true)).toBe('available');
	});
});

describe('capability readiness pills', () => {
	it('keeps the Settings words on the shared readiness statuses', () => {
		expect(
			capabilityReadiness({ status: 'available', required: true })
		).toEqual({ status: 'ready', label: 'Ready' });
		expect(capabilityReadiness({ status: 'checking', required: true })).toEqual(
			{ status: 'checking', label: 'Checking' }
		);
		expect(
			capabilityReadiness({ status: 'unavailable', required: true })
		).toEqual({ status: 'needs-fix', label: 'Needs setup' });
		expect(
			capabilityReadiness({ status: 'unavailable', required: false })
		).toEqual({ status: 'optional', label: 'Not available' });
	});
});

describe('global Local Supabase row', () => {
	it('shows the platform verdict and the switch, never as a requirement', () => {
		const off = createSupabaseDemoState({ variant: 'off' });
		expect(localSupabaseReadiness(off, true)).toEqual({
			status: 'optional',
			label: 'Off',
			detail:
				'This Mac can run it (Apple silicon · macOS 15.1). Off means off: nothing runs or polls.',
		});
		expect(
			localSupabaseReadiness(
				createSupabaseDemoState({ variant: 'unsupported' }),
				true
			)
		).toEqual({
			status: 'optional',
			label: 'Not available',
			detail:
				'Native Supabase needs Apple silicon and macOS 14 or later. This Mac: Intel · macOS 13.6.',
		});
		expect(localSupabaseReadiness(off, false)).toMatchObject({
			status: 'optional',
			label: 'Not available',
		});
	});

	it('reads On with the running count, or Needs setup with nothing ready', () => {
		const on = createSupabaseDemoState();
		expect(localSupabaseReadiness(on, true)).toMatchObject({
			status: 'ready',
			label: 'On · 3 running',
		});
		const idle = {
			...on,
			capacity: { ...on.capacity, running: 0 },
		};
		expect(localSupabaseReadiness(idle, true)).toMatchObject({
			status: 'check',
			label: 'Needs setup',
		});
		expect(
			localSupabaseReadiness({ ...idle, repositories: [] }, true)
		).toMatchObject({ status: 'ready', label: 'On' });
		expect(
			localSupabaseReadiness(
				{
					...createSupabaseDemoState({ variant: 'off' }),
					feature: { enabled: false, policyHealth: 'quarantined' },
				},
				true
			)
		).toMatchObject({ status: 'check', label: 'Off' });
	});
});

describe('Idle simulator shutdown Settings surface', () => {
	it('renders the auto-shutdown controls with the 30-minute default and presets', () => {
		const html = renderToStaticMarkup(
			createElement(IdleSimulatorShutdownSurface, { devices: [] })
		);
		expect(html).toContain('Idle simulator shutdown');
		expect(html).toContain('On · 30 min');
		expect(html).toContain('Auto-shutdown inactive simulators');
		expect(html).toContain('Inactivity timeout');
		expect(html).toContain('15m');
		expect(html).toContain('30m');
		expect(html).toContain('60m');
		expect(html).toContain('120m');
		expect(html).toContain('Custom inactivity timeout in minutes');
		expect(html).not.toContain('Kept awake');
	});

	it('puts the auto-shutdown track inside the label that holds its input', () => {
		const html = renderToStaticMarkup(
			createElement(IdleSimulatorShutdownSurface, { devices: [] })
		);
		const [label] = html.match(/<label.*?<\/label>/s) ?? [];
		expect(label).toContain('role="switch"');
		expect(label).toContain('aria-label="Auto-shutdown inactive simulators"');
		expect(label).toContain('switch__control');
	});

	it('names the Simulators that are kept awake, each with a way to stop it', () => {
		const html = renderToStaticMarkup(
			createElement(KeptAwakeRow, {
				isDisabled: false,
				simulators: [
					{ udid: 'udid-1', name: 'Test Phone' },
					{ udid: 'udid-2', name: 'Test Pad', snoozedUntil: 3_600_000 },
				],
				onStop: () => undefined,
			})
		);
		expect(html).toContain('Kept awake');
		expect(html).toContain('Test Phone · Always');
		expect(html).toContain(`Test Pad · Until ${formatClock(3_600_000)}`);
		expect(html).toContain(
			'when the Simulator shuts down or RN Devtools quits'
		);
		expect(html).toContain('aria-label="Stop keeping Test Phone awake"');
		expect(html).toContain('aria-label="Stop keeping Test Pad awake"');
	});
});

describe('the Simulator order for new lanes', () => {
	const runtimeIdentifier = 'com.apple.CoreSimulator.SimRuntime.iOS-26-0';
	const device = (udid: string, name: string, isAvailable = true) => ({
		udid,
		name,
		state: 'shutdown' as const,
		runtimeIdentifier,
		isAvailable,
	});
	const A = 'AAAAAAAA-2222-3333-4444-555555555555';
	const B = 'BBBBBBBB-2222-3333-4444-555555555555';
	const C = 'CCCCCCCC-2222-3333-4444-555555555555';
	const render = (
		order: string[] | undefined,
		devices = [
			device(A, 'Example Phone A'),
			device(B, 'Example Phone B'),
			device(C, 'Example Phone C', false),
		]
	) =>
		renderToStaticMarkup(
			createElement(PickOrderSurface, {
				devices,
				isDisabled: false,
				order,
				runtimes: [
					{
						identifier: runtimeIdentifier,
						name: 'iOS 26.0',
						isAvailable: true,
					},
				],
				onSave: async () => undefined,
			})
		);
	const names = (markup: string) =>
		[...markup.matchAll(/<strong[^>]*>([^<]*)<\/strong>/g)].map(
			([, name]) => name
		);

	it('moves one Simulator a place, and stops at either end', () => {
		expect(movePick([A, B, C], C, -1)).toEqual([A, C, B]);
		expect(movePick([A, B, C], A, 1)).toEqual([B, A, C]);
		expect(movePick([A, B, C], A, -1)).toEqual([A, B, C]);
		expect(movePick([A, B, C], C, 1)).toEqual([A, B, C]);
		expect(movePick([A, B], C, 1)).toEqual([A, B]);
	});

	it('lists what a lane can take, and offers the default order only over a saved one', () => {
		const byDefault = render(undefined);
		expect(names(byDefault)).toEqual(['Example Phone A', 'Example Phone B']);
		expect(byDefault).not.toContain('Use default order');
		expect(byDefault).toMatch(
			/<button[^>]*(aria-label="Move Example Phone A up"[^>]*disabled=""|disabled=""[^>]*aria-label="Move Example Phone A up")/
		);
		const saved = render([B]);
		expect(names(saved)).toEqual(['Example Phone B', 'Example Phone A']);
		expect(saved).toContain('Use default order');
	});

	it('distinguishes duplicate names in both the list and move buttons', () => {
		const html = render(undefined, [
			device(A, 'Example Phone'),
			device(B, 'Example Phone'),
		]);
		expect(names(html)).toEqual([
			'Example Phone · AAAAAAAA',
			'Example Phone · BBBBBBBB',
		]);
		expect(html).toContain('aria-label="Move Example Phone · BBBBBBBB up"');
	});

	it('stays away with nothing to order', () => {
		expect(render(undefined, [device(A, 'Example Phone A')])).toBe('');
	});
});
