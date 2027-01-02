import type { SimulatorCapture } from '../../shared/simulator-protocol';

type Comparison = { target: string; first: string; last: string };
let pending: Comparison | undefined;
export function compareEvidence(pair: Comparison) {
	pending = pair;
	window.location.hash = 'simulator/captures';
}
export function requestedComparison() {
	return pending;
}
export function settleComparison(pair: Comparison) {
	if (pending === pair) pending = undefined;
}
export function availablePair(
	pair: Comparison,
	captures: readonly Pick<SimulatorCapture, 'id' | 'deviceUdid' | 'kind'>[]
) {
	return (
		pair.first !== pair.last &&
		[pair.first, pair.last].every((id) =>
			captures.some(
				(c) =>
					c.id === id &&
					c.kind === 'screenshot' &&
					c.deviceUdid.toLowerCase() === pair.target.toLowerCase()
			)
		)
	);
}
