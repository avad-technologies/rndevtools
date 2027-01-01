import { describe, expect, it } from 'vitest';
import {
	analyzeRecipeApprovals,
	validateRecipeDefinition,
} from '@/simulator/recipe-model';
import { sessionKey, stableFallback } from '@/state/desktop-runtime';
import { visualCheck } from '@/state/recipe-editor';
import { createDemoDevice } from '../../shared/demo-data';
import type { LaneView } from '../../shared/lane-protocol';
import {
	createEmptyDeviceTools,
	type PerformanceSample,
} from '../../shared/protocol';
import { availablePair } from './evidence-comparison';
import { fpsCeiling, seriesPath } from './performance-series';
import { identityFor } from './session-identity';
import { handoffText, relatedEvents, sessionTrace } from './session-trace';

describe('session workflows', () => {
	it('keeps the connection stable under order changes and scopes metadata to the exact app', () => {
		const a = createDemoDevice(),
			b = createDemoDevice();
		a.status = b.status = 'online';
		a.info.id = 'a';
		b.info.id = 'b';
		expect(stableFallback(null, [a, b])).toBe('a');
		expect(stableFallback('a', [b, a])).toBe('a');
		a.status = 'offline';
		expect(stableFallback('a', [b, a])).toBe('b');
		expect(stableFallback('a', [])).toBeNull();
		const previous = sessionKey(b);
		b.connectedAt++;
		expect(sessionKey(b)).not.toBe(previous);
		const udid = 'fa1298c1-6768-4d53-b0af-3819cc099b42';
		const lane: LaneView = {
			id: `lane-${udid}`,
			branch: 'main',
			worktreePath: '/repo/app',
			simulatorUdid: udid,
			environment: 'local',
			metro: 'ready',
			port: 8081,
			startedAt: 1,
			logPath: '/test',
			bundleIdentifier: 'com.example.client',
		};
		const state = {
			lanes: [lane],
			worktrees: [
				{
					laneId: lane.id,
					branch: lane.branch,
					path: lane.worktreePath,
					repositoryRoot: '/repo',
					dirty: false,
				},
			],
		};
		expect(identityFor(b, state).scope).toBeNull();
		Object.assign(b.info, {
			bundleIdentifier: lane.bundleIdentifier,
			simulatorUdid: udid,
		});
		const matching = identityFor(b, state);
		expect(matching.scope).toBeTruthy();
		b.info.variant = 'preview';
		expect(identityFor(b, state).scope).not.toBe(matching.scope);
		b.info.platform = 'android';
		expect(identityFor(b, state).scope).toBeNull();
	});
	it('keeps irregular elapsed spacing, high refresh rates, gaps and empty samples distinct', () => {
		const samples: PerformanceSample[] = [60, 90, 120, 90].map((jsFps, i) => ({
			id: String(i),
			at: [0, 100, 200, 1000][i] ?? 0,
			jsFps,
			...(i === 1 ? {} : { uiFps: jsFps }),
			eventLoopLagMs: 10,
			maxFrameMs: 20,
			longFrames: 0,
		}));
		expect(fpsCeiling(samples)).toBe(120);
		expect(seriesPath(samples, 'jsFps', 100, 120, 120)).toBe(
			'M0.0,60.0h0.01L10.0,30.0L20.0,0.0M100.0,30.0h0.01'
		);
		expect(
			seriesPath(samples, 'uiFps', 100, 120, 120).match(/M/g)
		).toHaveLength(3);
		expect(seriesPath([], 'jsFps', 100, 120, 120)).toBe('');
	});
	it('distinguishes related events and lets only categorical fields into a handoff', () => {
		const t = createEmptyDeviceTools();
		const request = {
			id: 'private',
			at: 5000,
			url: 'https://private.test',
			method: 'private',
			path: '/private',
			host: 'private',
			state: 'error' as const,
			status: 503,
			requestBody: 'private',
			requestHeaders: { authorization: 'private' },
		};
		t.network = [
			request,
			{ ...request, id: 'retry', at: 5300, status: 200, state: 'success' },
		];
		t.console = [
			{
				id: 'log',
				at: 5030,
				message: 'private',
				level: 'warn',
				correlationId: 'explicit',
			},
		];
		t.routeEvents = [
			{ id: 'route', at: 5020, route: '/private', correlationId: 'explicit' },
		];
		const events = sessionTrace(t);
		const failed = events.find((e) => e.failed),
			log = events.find((e) => e.kind === 'Log');
		if (!failed || !log) throw Error('fixture');
		expect(relatedEvents(events, failed).next?.request?.status).toBe(200);
		expect(relatedEvents(events, failed).exact).toEqual([]);
		expect(relatedEvents(events, log).exact.map((e) => e.kind)).toEqual([
			'Route',
		]);
		const text = handoffText(events, failed, true, true, 5);
		expect(text).toContain('warn');
		expect(text).toContain('5 dropped');
		expect(text).not.toMatch(/private|authorization|explicit/i);
		expect(handoffText(events, failed, false, true, 5)).not.toContain('warn');
	});
	it.each([undefined, 'com.example.client'])(
		'builds an approval-gated visual check for %s',
		(bundle) => {
			const recipe = visualCheck('recipe-test', Date.now(), bundle);
			expect(validateRecipeDefinition(recipe)).toEqual([]);
			expect(analyzeRecipeApprovals(recipe).findings.length).toBeGreaterThan(0);
			expect(recipe.steps.filter((s) => s.kind === 'capture')).toHaveLength(2);
			expect(recipe.teardown).toHaveLength(bundle ? 3 : 2);
		}
	);
});

it('compares screenshots only from a single evidence target and requires both to remain available', () => {
	const pair = { target: 'A', first: 'first', last: 'last' };
	const first = { deviceUdid: 'A', id: 'first', kind: 'screenshot' as const };
	const last = { ...first, id: 'last' };
	expect(availablePair(pair, [first, last])).toBe(true);
	expect(availablePair(pair, [first])).toBe(false);
	expect(availablePair(pair, [first, { ...last, deviceUdid: 'B' }])).toBe(
		false
	);
});
