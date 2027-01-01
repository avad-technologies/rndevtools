import { StyleSheet, Text, useColorScheme, View } from 'react-native';
import { formatDuration } from '../core/format';
import type {
	PerformanceReviewSnapshot,
	PerformanceSample,
} from './performance';

export function reviewClock(durationMs: number) {
	const seconds = Math.floor(durationMs / 1000);
	return `${Math.floor(seconds / 60)}:${String(seconds % 60).padStart(2, '0')}`;
}

/** Each bar covers the same amount of active time, even when a slow JS tick is late. */
export function cadenceBuckets(samples: readonly PerformanceSample[]) {
	const length = Math.min(
		120000,
		samples.reduce((sum, sample) => sum + sample.durationMs, 0),
	);
	const count = Math.min(36, Math.ceil(length / 1000));
	const interval = length / count;
	const buckets = Array.from({ length: count }, (_, index) => ({
		index,
		frames: 0,
		gap: false,
		stall: false,
	}));
	let elapsed = 0;
	for (let i = samples.length - 1; i >= 0 && elapsed < length; --i) {
		const sample = samples[i];
		if (!sample || sample.durationMs <= 0) continue;
		const end = length - elapsed;
		const start = Math.max(0, end - sample.durationMs);
		for (
			let j = Math.floor(start / interval);
			j < count && j * interval < end;
			j++
		) {
			const bucket = buckets[j];
			if (!bucket) continue;
			const overlap =
				Math.min(end, (j + 1) * interval) - Math.max(start, j * interval);
			bucket.frames += (sample.frameCount * overlap) / sample.durationMs;
			if (sample.frozenFrameCount > 0) bucket.stall = true;
			if (sample.gapBefore && start >= j * interval && end >= sample.durationMs)
				bucket.gap = true;
		}
		elapsed += sample.durationMs;
	}
	return {
		length,
		bars: buckets.map(({ index, frames, gap, stall }) => ({
			index,
			fps: Math.round((1000 * frames) / interval),
			gap,
			stall,
		})),
	};
}

export function PerformanceChart({
	review,
}: {
	review: PerformanceReviewSnapshot;
}) {
	const dark = useColorScheme() === 'dark';
	const primary = { color: dark ? '#F3F4F6' : '#191D23' };
	const secondary = { color: dark ? '#C1C8D2' : '#515964' };
	const { summary, gapCount, benchmark } = review;
	const { length, bars } = cadenceBuckets(review.samples);
	const peak = Math.max(60, ...bars.map((bar) => bar.fps));
	const prior = benchmark?.previous;
	const window = `${reviewClock(summary.durationMs - length)} – ${reviewClock(summary.durationMs)}`;
	return (
		<View style={styles.chart}>
			<View style={styles.line}>
				<Text style={[styles.timer, primary]}>
					{reviewClock(summary.durationMs)}
				</Text>
				<Text style={[styles.caption, secondary]}>
					Entire run · active time
				</Text>
			</View>
			<View style={styles.line}>
				<Text style={[styles.label, primary]}>JS frames per second</Text>
				<Text style={[styles.caption, secondary]}>{window}</Text>
			</View>
			{bars.length ? (
				<View
					accessible
					accessibilityLabel={`JS cadence, ${window}. Average ${summary.averageJsFps} frames per second over the full run. ${gapCount} pauses.`}
					style={styles.plot}
				>
					{bars.map(({ index, gap, stall, fps }) => (
						<View
							key={index}
							style={[
								styles.column,
								gap && { borderLeftColor: secondary.color, borderLeftWidth: 2 },
							]}
						>
							<View
								style={[
									styles.bar,
									{
										height: Math.max(2, (54 * fps) / peak),
										backgroundColor: stall
											? dark
												? '#FFAE74'
												: '#C5480B'
											: dark
												? '#6AABFE'
												: '#2565C2',
									},
								]}
							/>
						</View>
					))}
				</View>
			) : null}
			<Text style={[styles.caption, secondary]}>
				{`${summary.sampleCount} sample${summary.sampleCount === 1 ? '' : 's'} · ${review.samples.length} retained${review.droppedSampleCount ? ` · ${review.droppedSampleCount} expired` : ''}`}
				{gapCount
					? `\n${gapCount} background pause${gapCount === 1 ? '' : 's'} excluded. Lines mark returns.`
					: ''}
			</Text>
			{prior ? (
				<Text
					style={[styles.caption, secondary]}
				>{`Previous comparison · ${prior.averageJsFps} fps · ${prior.frozenFrameCount} stalls · ${formatDuration(prior.durationMs)}`}</Text>
			) : null}
		</View>
	);
}
const styles = StyleSheet.create({
	chart: { paddingVertical: 10, paddingHorizontal: 12, gap: 8 },
	line: {
		flexDirection: 'row',
		flexWrap: 'wrap',
		alignItems: 'baseline',
		justifyContent: 'space-between',
		columnGap: 8,
	},
	timer: { fontSize: 32, fontWeight: '700', fontVariant: ['tabular-nums'] },
	label: { fontSize: 15, fontWeight: '600' },
	caption: { fontSize: 13, lineHeight: 19, fontVariant: ['tabular-nums'] },
	plot: { height: 58, flexDirection: 'row', alignItems: 'flex-end', gap: 2 },
	column: { flex: 1, justifyContent: 'flex-end', height: 56 },
	bar: { borderRadius: 3 },
});
