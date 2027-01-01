import type { PerformanceSample } from '../../shared/protocol';

export function fpsCeiling(samples: readonly PerformanceSample[]) {
	const peak = samples.reduce(
		(max, s) => Math.max(max, s.jsFps, s.uiFps ?? 0),
		0
	);
	return [60, 90, 120, 144, 165, 240].find((n) => n >= peak) ?? 240;
}
export function seriesPath(
	samples: readonly PerformanceSample[],
	key: 'jsFps' | 'uiFps' | 'eventLoopLagMs' | 'cpuPercent' | 'memoryMb',
	width: number,
	height: number,
	max?: number
) {
	const start = samples[0]?.at ?? 0;
	const span = (samples.at(-1)?.at ?? start) - start;
	const limit = max ?? samples.reduce((n, s) => Math.max(n, s[key] ?? 0), 1);
	const intervals = samples
		.slice(1)
		.map((s, i) => s.at - (samples[i]?.at ?? s.at))
		.filter((n) => n > 0)
		.sort((a, b) => a - b);
	const gap =
		(intervals[Math.floor((intervals.length - 1) / 2)] ?? Infinity) * 3;
	let move = true;
	return samples
		.map((s, i) => {
			const value = s[key];
			if (value === undefined) {
				move = true;
				return '';
			}
			const x = span > 0 ? ((s.at - start) / span) * width : width / 2;
			const y = height * (1 - Math.min(1, value / limit));
			const jump = move || s.at - (samples[i - 1]?.at ?? s.at) > gap;
			move = false;
			return (
				(jump ? 'M' : 'L') +
				x.toFixed(1) +
				',' +
				y.toFixed(1) +
				(jump ? 'h0.01' : '')
			);
		})
		.join('');
}
