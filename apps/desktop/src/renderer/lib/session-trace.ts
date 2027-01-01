import type { DeviceTools, NetworkEntry } from '../../shared/protocol';

export type TraceEvent = {
	id: string;
	at: number;
	kind: 'Request' | 'Log' | 'Route' | 'Query' | 'Frame';
	label: string;
	value: string;
	failed: boolean;
	correlation?: string | undefined;
	request?: NetworkEntry;
	lag?: number;
	fps?: number;
};
let focus: { session: string; id: string } | undefined;
export function traceRequest(session: string, id: string) {
	focus = { session, id: `request/${id}` };
	window.location.hash = 'connected/trace';
}
export function traceFocus(session: string) {
	return focus?.session === session ? focus.id : undefined;
}
export function clearTraceFocus() {
	focus = undefined;
}

export function sessionTrace(tools: DeviceTools) {
	const events: TraceEvent[] = [];
	for (const request of tools.network)
		events.push({
			id: `request/${request.id}`,
			at: request.at,
			kind: 'Request',
			label: `${request.method} ${request.path.split('?')[0]}`,
			request,
			value: [
				request.status ?? request.state,
				request.durationMs === undefined
					? ''
					: `${Math.round(request.durationMs)} ms`,
			]
				.join(' · ')
				.replace(/ · $/, ''),
			failed:
				request.state === 'error' ||
				request.state === 'aborted' ||
				(request.status ?? 0) >= 400,
		});
	for (const e of tools.console)
		events.push({
			id: `log/${e.id}`,
			at: e.at,
			kind: 'Log',
			label: e.message.slice(0, 512),

			value: e.level,
			correlation: e.correlationId,
			failed: e.level === 'error',
		});
	for (const e of tools.routeEvents)
		events.push({
			id: `route/${e.id}`,
			at: e.at,
			kind: 'Route',
			label: e.route.slice(0, 256),
			value: e.phase ?? 'visited',
			correlation: e.correlationId,
			failed: e.phase === 'failed',
		});
	for (const e of tools.queries)
		if (e.updatedAt > 0)
			events.push({
				id: `query/${e.id}`,
				at: e.updatedAt,
				kind: 'Query',
				label: e.keyText.slice(0, 256),
				value: e.status,
				failed: e.status === 'error',
			});
	for (const e of tools.performance.samples)
		events.push({
			id: `frame/${e.id}`,
			at: e.at,
			kind: 'Frame',
			label:
				Math.round(e.jsFps) +
				' JS FPS' +
				(e.uiFps === undefined ? '' : ` · ${Math.round(e.uiFps)} UI FPS`),
			value: `${Math.round(e.eventLoopLagMs)} ms lag`,
			lag: e.eventLoopLagMs,
			fps: e.jsFps,
			failed: e.longFrames > 0,
		});
	return events.sort((a, b) => b.at - a.at);
}
export function relatedEvents(
	events: readonly TraceEvent[],
	selected: TraceEvent
) {
	const request = selected.request;
	const other = events.filter((e) => e !== selected);
	const next = request
		? other.findLast(
				(e) =>
					e.at > selected.at &&
					e.at - selected.at <= 60000 &&
					e.request?.method === request.method &&
					e.request.host === request.host &&
					e.request.path === request.path
			)
		: undefined;
	const exact = selected.correlation
		? other.filter((e) => e.correlation === selected.correlation)
		: [];
	const nearby = other
		.filter(
			(e) =>
				e !== next &&
				e.kind !== 'Frame' &&
				Math.abs(e.at - selected.at) <= 2000 &&
				!(selected.correlation && e.correlation === selected.correlation)
		)
		.sort(
			(a, b) => Math.abs(a.at - selected.at) - Math.abs(b.at - selected.at)
		);
	return { next, exact: exact.slice(0, 6), nearby: nearby.slice(0, 8) };
}

// No free-form input, URLs, headers, identifiers, stack frames or user labels.
export function handoffText(
	events: readonly TraceEvent[],
	selected: TraceEvent,
	logs: boolean,
	frames: boolean,
	dropped: number
) {
	const { next } = relatedEvents(events, selected);
	const lines = events
		.filter((e) => e === next || Math.abs(e.at - selected.at) <= 2000)
		.filter((e) =>
			e.kind === 'Log' ? logs : e.kind === 'Frame' ? frames : true
		);
	const include = lines
		.slice()
		.sort(
			(a, b) =>
				Number(b === selected || b === next) -
					Number(a === selected || a === next) ||
				Math.abs(a.at - selected.at) - Math.abs(b.at - selected.at)
		)
		.slice(0, 24)
		.sort((a, b) => a.at - b.at);
	return [
		`RN Devtools · ${selected.kind} incident · device-relative time`,
		'±2 seconds and next matching request if available. Timing does not prove causality.',
		...include.map((e) => {
			const r = e.request;
			const summary = r
				? [
						/^(GET|POST|PUT|PATCH|HEAD|DELETE|OPTIONS)$/.test(r.method)
							? r.method
							: 'HTTP',
						r.status ?? r.state,
						r.durationMs === undefined ? '' : `${Math.round(r.durationMs)} ms`,
					]
						.join(' ')
						.trim()
				: e.kind === 'Frame'
					? Math.round(e.fps ?? 0) +
						' JS FPS · ' +
						Math.round(e.lag ?? 0) +
						' ms lag'
					: /^(debug|info|warn|error|requested|committed|focused|failed|visited|pending|success)$/.test(
								e.value
							)
						? e.value
						: 'event';
			return (
				(e.at >= selected.at ? '+' : '') +
				(e.at - selected.at) +
				' ms · ' +
				e.kind +
				' · ' +
				summary +
				(e === selected ? ' (selected)' : e === next ? ' (possible retry)' : '')
			);
		}),
		'Omitted ' +
			(events.length - include.length) +
			' other events · ' +
			dropped +
			' dropped samples · capture may be incomplete',
	].join('\n');
}
