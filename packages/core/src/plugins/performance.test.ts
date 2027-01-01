import {
	createPerformancePlugin,
	type PerformanceSample,
	type PerformanceScheduler,
	summarizePerformanceSamples,
} from './performance';

import { cadenceBuckets } from './performance-chart';

describe('summarizePerformanceSamples', () => {
	it('projects an actual bounded active-time chart with gaps and weighted bars', () => {
		const sample = {
			at: 10,
			durationMs: 200000,
			frameCount: 10000,
			slowFrameCount: 0,
			frozenFrameCount: 0,
			longestFrameMs: 20,
			worstEventLoopDelayMs: 0,
		};
		const { length, bars } = cadenceBuckets([
			sample,
			{
				...sample,
				durationMs: 10000,
				frameCount: 250,
				gapBefore: true,
				frozenFrameCount: 1,
			},
		]);
		expect(length).toBe(120000);
		expect(bars).toHaveLength(36);
		expect(bars[0]?.fps).toBe(50);
		expect(bars.at(-1)).toMatchObject({ fps: 25, stall: true });
		expect(bars.filter((b) => b.gap)).toHaveLength(1);
		expect(cadenceBuckets([])).toEqual({ length: 0, bars: [] });
	});

	it('grades a responsive JS review as healthy', () => {
		const summary = summarizePerformanceSamples([
			{
				at: 1,
				durationMs: 1_000,
				frameCount: 60,
				slowFrameCount: 1,
				frozenFrameCount: 0,
				longestFrameMs: 24,
				worstEventLoopDelayMs: 12,
			},
		]);

		expect(summary).toEqual(
			expect.objectContaining({
				grade: 'healthy',
				averageJsFps: 60,
				frozenFrameCount: 0,
			}),
		);
	});

	it('marks severe stalls as critical', () => {
		const summary = summarizePerformanceSamples([
			{
				at: 1,
				durationMs: 1_000,
				frameCount: 20,
				slowFrameCount: 8,
				frozenFrameCount: 1,
				longestFrameMs: 300,
				worstEventLoopDelayMs: 275,
			},
		]);

		expect(summary.grade).toBe('critical');
	});
});

describe('createPerformancePlugin', () => {
	it('keeps five active minutes after eviction, including both early and late stalls', () => {
		const plugin = createPerformancePlugin({ maxSamples: 120 });
		let durationMs = 0;
		for (let i = 0; i < 300; i++) {
			const duration = i % 2 === 0 ? 750 : 1250;
			const stall = i === 0 || i === 299 ? 1 : 0;
			durationMs += duration;
			plugin.recordSample({
				at: durationMs,
				durationMs: duration,
				frameCount: i % 2 === 0 ? 30 : 75,
				slowFrameCount: stall,
				frozenFrameCount: stall,
				longestFrameMs: i === 0 ? 880 : stall ? 110 : 20,
				worstEventLoopDelayMs: i === 0 ? 560 : 2,
			});
			expect(plugin.getSnapshot().summary.durationMs).toBe(durationMs);
		}
		expect(plugin.getSnapshot().samples).toHaveLength(120);
		expect(plugin.getSnapshot().droppedSampleCount).toBe(180);
		expect(plugin.getSnapshot().summary).toMatchObject({
			grade: 'critical',
			durationMs: 300000,
			frameCount: 15750,
			slowFrameCount: 2,
			sampleCount: 300,
			averageJsFps: 52.5,
			frozenFrameCount: 2,
			longestFrameMs: 880,
			worstEventLoopDelayMs: 560,
		});
	});

	it('discards warmup, auto-stops timed comparisons and drops the baseline on teardown', () => {
		let now = 0;
		let tick = () => {};
		const scheduler: PerformanceScheduler = {
			now: () => now,
			requestFrame: () => 0,
			cancelFrame: () => {},
			setTimer: (callback, delay) => {
				if (delay === 1000) tick = callback;
				return 0;
			},
			clearTimer: () => {},
		};
		const diagnostics = createPerformancePlugin({
			scheduler,
			benchmark: { durationMs: 2000, warmupMs: 1000 },
			appState: { getCurrentState: () => 'active', subscribe: () => () => {} },
		});
		const dispose = diagnostics.plugin.install?.();
		diagnostics.startBenchmark();
		expect(diagnostics.plugin.recording?.getSnapshot()).toBe('In 1s');
		now = 1000;
		tick();
		expect(diagnostics.getSnapshot().samples).toHaveLength(0);
		now = 2000;
		tick();
		expect(diagnostics.plugin.recording?.getSnapshot()).toBe('0:01');
		now = 3000;
		tick();
		expect(diagnostics.getSnapshot()).toMatchObject({
			status: 'stopped',
			summary: { durationMs: 2000, sampleCount: 2 },
		});
		expect(diagnostics.plugin.recording?.getSnapshot()).toBeNull();
		diagnostics.startBenchmark();
		expect(diagnostics.getSnapshot().benchmark?.previous?.durationMs).toBe(
			2000,
		);
		dispose?.();
		expect(diagnostics.getSnapshot()).toMatchObject({
			samples: [],
			summary: { durationMs: 0 },
		});
		expect(diagnostics.getSnapshot().benchmark).toBeUndefined();
	});

	it('captures a frame across sample boundaries and excludes background time, even on Stop', () => {
		let now = 0;
		let frame = (_at: number) => {};
		let tick = () => {};
		let transition = (_value: string) => {};
		const scheduler: PerformanceScheduler = {
			now: () => now,
			requestFrame: (next) => {
				frame = next;
				return 1;
			},
			cancelFrame: () => {},
			setTimer: (callback, delay) => {
				if (delay === 1000) tick = callback;
				return 2;
			},
			clearTimer: () => {},
		};
		const diagnostics = createPerformancePlugin({
			scheduler,
			appState: {
				getCurrentState: () => 'active',
				subscribe: (listener) => {
					transition = listener;
					return () => {};
				},
			},
		});
		const dispose = diagnostics.plugin.install?.();
		diagnostics.startReview();
		frame(975);
		now = 1000;
		tick();
		frame(1125);
		now = 1300;
		transition('background');
		expect(diagnostics.plugin.recording?.getSnapshot()).toBe('Paused');
		now = 62000;
		transition('active');
		frame(62015);
		frame(62031);
		now = 62700;
		transition('background');
		now = 188000;
		diagnostics.plugin.recording?.stop();
		const review = diagnostics.getSnapshot();
		expect(review.summary).toMatchObject({
			durationMs: 2000,
			longestFrameMs: 150,
			frozenFrameCount: 1,
		});
		expect(review.samples.at(-1)?.gapBefore).toBe(true);
		expect(review.gapCount).toBe(2);
		dispose?.();
	});

	it('starts only while installed and stops sampling on disposal', () => {
		let now = 0;
		const cancelled = new Set<unknown>();
		const scheduler: PerformanceScheduler = {
			now: () => now,
			requestFrame: () => 'frame',
			cancelFrame: (handle) => cancelled.add(handle),
			setTimer: (_callback, delayMs) => `timer:${delayMs}`,
			clearTimer: (handle) => cancelled.add(handle),
		};
		const diagnostics = createPerformancePlugin({
			scheduler,
			appState: { getCurrentState: () => 'active', subscribe: () => () => {} },
		});

		expect(() => diagnostics.startReview()).toThrow('tools are disabled');
		const dispose = diagnostics.plugin.install?.();
		diagnostics.startReview();
		expect(diagnostics.getSnapshot().status).toBe('recording');
		expect(() => diagnostics.startReview()).toThrow('already recording');
		now = 1_000;
		dispose?.();

		expect(diagnostics.getSnapshot().status).toBe('stopped');
		expect(cancelled).toEqual(new Set(['frame', 'timer:250', 'timer:1000']));
	});

	it('pauses scheduling while backgrounded and resumes with a fresh window', () => {
		let appStateListener: ((state: string) => void) | undefined;
		let now = 0;
		let frameCallback: ((timestamp: number) => void) | undefined;
		const cancelled: unknown[] = [];
		const scheduler: PerformanceScheduler = {
			now: () => now,
			requestFrame: (callback) => {
				frameCallback = callback;
				return `frame-${now}`;
			},
			cancelFrame: (handle) => cancelled.push(handle),
			setTimer: (_callback, delay) => `timer-${delay}-${now}`,
			clearTimer: (handle) => cancelled.push(handle),
		};
		const diagnostics = createPerformancePlugin({
			scheduler,
			appState: {
				getCurrentState: () => 'active',
				subscribe: (listener) => {
					appStateListener = listener;
					return () => {
						appStateListener = undefined;
					};
				},
			},
		});
		const dispose = diagnostics.plugin.install?.();
		diagnostics.startReview();
		frameCallback?.(16);
		now = 50;
		appStateListener?.('background');
		now = 10_000;
		appStateListener?.('active');
		frameCallback?.(10_016);
		diagnostics.stopReview();

		expect(diagnostics.getSnapshot().summary.longestFrameMs).toBeLessThan(100);
		expect(cancelled.length).toBeGreaterThan(0);
		dispose?.();
	});

	it('ignores cancelled callbacks after backgrounding and rescheduling', () => {
		let appStateListener: ((state: string) => void) | undefined;
		const frameCallbacks: Array<(timestamp: number) => void> = [];
		const timerCallbacks: Array<() => void> = [];
		const scheduler: PerformanceScheduler = {
			now: () => 0,
			requestFrame: (callback) => {
				frameCallbacks.push(callback);
				return frameCallbacks.length;
			},
			cancelFrame: () => {},
			setTimer: (callback) => {
				timerCallbacks.push(callback);
				return timerCallbacks.length;
			},
			clearTimer: () => {},
		};
		const diagnostics = createPerformancePlugin({
			scheduler,
			appState: {
				getCurrentState: () => 'active',
				subscribe: (listener) => {
					appStateListener = listener;
					return () => {};
				},
			},
		});
		const dispose = diagnostics.plugin.install?.();
		diagnostics.startReview();
		const staleFrame = frameCallbacks[0];
		const staleTimers = timerCallbacks.slice();

		appStateListener?.('background');
		appStateListener?.('active');
		expect(frameCallbacks).toHaveLength(2);
		expect(timerCallbacks).toHaveLength(4);

		staleFrame?.(16);
		for (const callback of staleTimers) callback();

		expect(frameCallbacks).toHaveLength(2);
		expect(timerCallbacks).toHaveLength(4);
		dispose?.();
	});

	it('rejects invalid thresholds and samples', () => {
		expect(() =>
			createPerformancePlugin({
				slowFrameThresholdMs: 100,
				frozenFrameThresholdMs: 50,
			}),
		).toThrow('greater than or equal');
		const diagnostics = createPerformancePlugin();
		expect(() =>
			diagnostics.recordSample({
				at: Number.NaN,
				durationMs: 1,
				frameCount: 1,
				slowFrameCount: 0,
				frozenFrameCount: 0,
				longestFrameMs: 1,
				worstEventLoopDelayMs: 0,
			}),
		).toThrow('non-negative safe number');
	});

	it('retains a detached sample instead of a caller-owned object', () => {
		const diagnostics = createPerformancePlugin();
		const sample = {
			at: 1,
			durationMs: 1_000,
			frameCount: 60,
			slowFrameCount: 1,
			frozenFrameCount: 0,
			longestFrameMs: 20,
			worstEventLoopDelayMs: 5,
		};

		diagnostics.recordSample(sample);
		sample.frameCount = 0;

		expect(diagnostics.getSnapshot().samples[0]?.frameCount).toBe(60);
	});

	it('does not invoke sample accessors', () => {
		const diagnostics = createPerformancePlugin();
		const getter = jest.fn(() => 1);
		const sample = {
			durationMs: 1,
			frameCount: 1,
			slowFrameCount: 0,
			frozenFrameCount: 0,
			longestFrameMs: 1,
			worstEventLoopDelayMs: 0,
		} as Record<string, unknown>;
		Object.defineProperty(sample, 'at', { enumerable: true, get: getter });

		expect(() =>
			diagnostics.recordSample(sample as unknown as PerformanceSample),
		).toThrow('sample at');
		expect(getter).not.toHaveBeenCalled();
	});

	it('rolls back installation when the app-state source fails', () => {
		const diagnostics = createPerformancePlugin({
			appState: {
				getCurrentState: () => {
					throw new Error('state failed');
				},
				subscribe: () => () => {},
			},
		});

		expect(() => diagnostics.plugin.install?.()).toThrow('state failed');
		expect(() => diagnostics.startReview()).toThrow('tools are disabled');
	});

	it('rejects unsafe performance retention limits', () => {
		expect(() => createPerformancePlugin({ maxSamples: 10_001 })).toThrow(
			'maxSamples cannot exceed',
		);
		expect(() =>
			createPerformancePlugin({ maxSampleBytes: 16 * 1024 * 1024 + 1 }),
		).toThrow('maxSampleBytes cannot exceed');
	});

	it('stops safely when an asynchronous scheduler callback fails', () => {
		let frameCallback: ((timestamp: number) => void) | undefined;
		let frameRequests = 0;
		const scheduler: PerformanceScheduler = {
			now: () => 0,
			requestFrame: (callback) => {
				frameRequests += 1;
				if (frameRequests > 1) throw new Error('frame scheduler failed');
				frameCallback = callback;
				return 'frame';
			},
			cancelFrame: () => {},
			setTimer: () => 'timer',
			clearTimer: () => {},
		};
		const diagnostics = createPerformancePlugin({
			scheduler,
			appState: { getCurrentState: () => 'active', subscribe: () => () => {} },
		});
		diagnostics.plugin.install?.();
		diagnostics.startReview();

		expect(() => frameCallback?.(16)).not.toThrow();
		expect(diagnostics.getSnapshot()).toMatchObject({
			status: 'stopped',
			error: expect.stringContaining('frame scheduler failed'),
		});
	});
});
