// Avoid allocating body-sized lower-cased strings for an empty search. The
// weak cache falls out of scope with a tool revision, including paused views.
export function entryIndex<T extends { at: number }>(
	entries: readonly T[],
	describe: (e: T) => unknown[]
) {
	const ordered = [...entries].sort((a, b) => b.at - a.at);
	const text = new WeakMap<T, string>();
	return {
		ordered,
		matches(e: T, needle: string) {
			if (!needle) return true;
			let value = text.get(e);
			if (value === undefined) {
				value = describe(e).join(' ').toLowerCase();
				text.set(e, value);
			}
			return value.includes(needle);
		},
	};
}
