import { Button } from '@heroui/react/button';
import { Clipboard, Pause, Play } from 'lucide-react';
import { useDeferredValue, useEffect, useMemo, useRef, useState } from 'react';
import { InspectorSplit } from '@/components/inspector-split';
import { ReviewDialog } from '@/components/review-dialog';
import { PanelHeader, SearchControl, Toolbar } from '@/components/ui';
import { copyText, formatClock } from '@/lib/format';
import {
	clearTraceFocus,
	handoffText,
	relatedEvents,
	sessionTrace,
	type TraceEvent,
	traceFocus,
} from '@/lib/session-trace';
import { sessionKey, useDesktopRuntime } from '@/state/desktop-runtime';
import type { DeviceSession, DeviceTools } from '../../shared/protocol';

function Handoff({
	events,
	selected,
	dropped,
	close,
}: {
	events: TraceEvent[];
	selected: TraceEvent;
	dropped: number;
	close: () => void;
}) {
	const [logs, setLogs] = useState(false);
	const [frames, setFrames] = useState(true);
	const [status, report] = useState('');
	const text = handoffText(events, selected, logs, frames, dropped);
	return (
		<ReviewDialog title="Review handoff" close={close}>
			<p>
				Only relative timing and diagnostic categories. App names, paths,
				identifiers, log text and payloads stay here.
			</p>
			<div className="review-options">
				<label>
					<input
						type="checkbox"
						checked={logs}
						onChange={() => {
							setLogs(!logs);
							report('');
						}}
					/>{' '}
					Log levels
				</label>
				<label>
					<input
						type="checkbox"
						checked={frames}
						onChange={() => {
							setFrames(!frames);
							report('');
						}}
					/>{' '}
					Frame metrics
				</label>
			</div>
			<pre>{text}</pre>
			<div className="review-options justify-end">
				<output>{status}</output>
				<Button
					size="sm"
					variant="primary"
					onPress={async () =>
						report(
							(await copyText(text))
								? 'Copied'
								: 'Copy failed. Select the preview to copy manually.'
						)
					}
				>
					<Clipboard size={14} />
					Copy handoff
				</Button>
			</div>
		</ReviewDialog>
	);
}

type PickEvent = (event: TraceEvent) => void;
const tracks = ['Routes', 'Requests', 'JS lag', 'Logs & queries'];
function track(e: TraceEvent) {
	return e.kind === 'Route'
		? 0
		: e.kind === 'Request'
			? 1
			: e.kind === 'Frame'
				? 2
				: 3;
}
function Timeline({
	events,
	selected,
	pick,
}: {
	events: TraceEvent[];
	selected: TraceEvent;
	pick: PickEvent;
}) {
	const last = events[0]?.at ?? selected.at;
	const stop = Math.min(last, selected.at + 10000);
	const start = Math.max(events.at(-1)?.at ?? stop, stop - 30000);
	const span = Math.max(1, stop - start);
	const x = (at: number) => (100 * (at - start)) / span;
	const view = events.filter((e) => e.at >= start && e.at <= stop);
	const rows = tracks.map((_, i) =>
		view
			.filter((e) => track(e) === i)
			.sort(
				(a, b) => Math.abs(a.at - selected.at) - Math.abs(b.at - selected.at)
			)
			.slice(0, 150)
	);
	const peak = Math.max(1, ...(rows[2] ?? []).map((e) => e.lag ?? 0));
	const omitted = view.length - rows.reduce((n, r) => n + r.length, 0);
	return (
		<div className="trace-timeline">
			<div className="trace-axis">
				<span>{(span / 1000).toFixed(1)} s</span>
				<div>
					<span>{formatClock(start)}</span>
					<span>
						{omitted ? `${omitted} marks omitted · ` : ''}peak lag{' '}
						{Math.round(peak)} ms
					</span>
					<span>{formatClock(stop)}</span>
				</div>
			</div>
			{rows.map((row, i) => (
				<div className="trace-track" key={tracks[i]}>
					<span>{tracks[i]}</span>
					<div>
						{row.map((e, j) => (
							<button
								key={e.id}
								tabIndex={-1}
								title={`${formatClock(e.at)} · ${e.label} · ${e.value}`}
								type="button"
								onClick={() => pick(e)}
								aria-label={`${e.kind} ${e.label}`}
								className={
									'trace-mark t' +
									i +
									(e.failed ? ' failed' : '') +
									(selected.id === e.id ? ' focused' : '')
								}
								style={{
									left: `${x(e.at)}%`,
									width: e.request
										? `${(100 * (e.request.durationMs ?? 0)) / span}%`
										: undefined,
									bottom: i === 2 ? 2 : i === 1 ? 3 + (j % 3) * 6 : 8,
									height:
										i === 2
											? Math.max(2, ((e.lag ?? 0) / peak) * 21)
											: undefined,
								}}
							/>
						))}
						<i style={{ left: `${x(selected.at)}%` }} />
					</div>
				</div>
			))}
		</div>
	);
}
function EventDetail({
	selected,
	events,
	pick,
}: {
	selected: TraceEvent;
	events: TraceEvent[];
	pick: PickEvent;
}) {
	const { next, exact, nearby } = relatedEvents(events, selected);
	function link(e: TraceEvent) {
		return (
			<button
				key={e.id}
				className="trace-link"
				type="button"
				onClick={() => pick(e)}
			>
				<span>
					{e.kind} · {e.at - selected.at > 0 ? '+' : ''}
					{e.at - selected.at} ms · {e.value}
				</span>
				<strong>{e.label}</strong>
			</button>
		);
	}
	return (
		<div className="trace-detail">
			<div className="trace-caption">
				{selected.kind} · {formatClock(selected.at)}
			</div>
			<h2>{selected.label}</h2>
			<div className={selected.failed ? 'trace-failure' : 'text-brand-text'}>
				{selected.value}
			</div>
			{next && (
				<>
					<h3>Possible retry · same endpoint</h3>
					{link(next)}
				</>
			)}
			{!!exact.length && (
				<>
					<h3>Same correlation ID</h3>
					{exact.map(link)}
				</>
			)}
			<h3>Nearby · within 2 s</h3>
			{nearby.length ? (
				nearby.map(link)
			) : (
				<p>No nearby requests, logs, routes or queries.</p>
			)}
			<p className="mt-3">
				Device timestamps. Clock offset is unknown. Proximity and matching
				endpoints do not establish causality. Query time is the last cache
				update.
			</p>
		</div>
	);
}

function SessionTrace({ device }: { device: DeviceSession }) {
	const [id, setId] = useState(() => traceFocus(sessionKey(device)));
	const [paused, pause] = useState<DeviceTools | null>(
		id ? device.tools : null
	);
	useEffect(() => clearTraceFocus(), []);
	const [handoff, review] = useState<null | {
		events: TraceEvent[];
		selected: TraceEvent;
		dropped: number;
	}>(null);
	const tools = paused ?? device.tools;
	const events = useMemo(() => sessionTrace(tools), [tools]);
	const [query, search] = useState('');
	const term = useDeferredValue(query.toLowerCase().trim());
	const [filter, setFilter] = useState('All');
	const size = 80;
	const list = useRef<HTMLDivElement>(null);
	const [page, go] = useState(() =>
		Math.max(0, Math.floor(events.findIndex((e) => e.id === id) / size))
	);
	useEffect(() => {
		if (id)
			list.current
				?.querySelector('[aria-pressed=true]')
				?.scrollIntoView({ block: 'nearest' });
	}, [id]);
	const matches = useMemo(
		() =>
			events.filter(
				(e) =>
					(filter === 'All' ||
						(filter === 'Issues' ? e.failed : e.kind === filter)) &&
					(!term ||
						`${e.kind} ${e.label} ${e.value}`.toLowerCase().includes(term))
			),
		[events, filter, term]
	);

	const offset = page * size >= matches.length ? 0 : page * size;
	const selected =
		matches.find((e) => e.id === id) ??
		matches.slice(offset, offset + size).find((e) => e.failed && e.request) ??
		matches[offset];
	function pick(e: TraceEvent) {
		pause(tools);
		setId(e.id);
		const index = matches.indexOf(e);
		if (index < 0) {
			search('');
			setFilter('All');
			go(Math.floor(events.indexOf(e) / size));
		} else go(Math.floor(index / size));
	}
	const dropped = tools.performance.droppedSampleCount;
	return (
		<section className="panel-root">
			<PanelHeader
				title="Session trace"
				description="Select an event to freeze the timeline. Samples, queries, requests, routes and logs share the device clock. The list includes retained data only."
				meta={
					<span>
						{paused ? 'Paused' : 'Live'} · {events.length} events · {dropped}{' '}
						dropped samples
					</span>
				}
				actions={
					<>
						<Button
							size="sm"
							variant="secondary"
							onPress={() => {
								pause(paused ? null : tools);
								if (paused) {
									setId(undefined);
									go(0);
								}
							}}
						>
							{paused ? <Play size={14} /> : <Pause size={14} />}
							{paused ? 'Resume' : 'Pause'}
						</Button>
						<Button
							size="sm"
							isDisabled={!selected}
							onPress={() => selected && review({ events, selected, dropped })}
						>
							Handoff
						</Button>
					</>
				}
			/>
			<Toolbar>
				<SearchControl
					ariaLabel="Search trace"
					placeholder="Filter events…"
					value={query}
					onChange={(s) => {
						search(s);
						go(0);
						setId(undefined);
					}}
					widthClassName="w-[190px]"
				/>
				<div className="sim-layout-toggle">
					{['All', 'Issues', 'Request', 'Log', 'Route', 'Query', 'Frame'].map(
						(f) => (
							<Button
								size="sm"
								aria-pressed={filter === f}
								variant={filter === f ? 'secondary' : 'ghost'}
								key={f}
								onPress={() => {
									setFilter(f);
									go(0);
									setId(undefined);
								}}
							>
								{f}
							</Button>
						)
					)}
				</div>
			</Toolbar>
			{selected ? (
				<>
					<Timeline selected={selected} events={events} pick={pick} />
					<InspectorSplit
						detail={
							<EventDetail selected={selected} events={events} pick={pick} />
						}
					>
						<div className="trace-results">
							<div className="trace-list" key={offset} ref={list}>
								{matches.slice(offset, offset + size).map((e) => (
									<button
										key={e.id}
										onClick={() => pick(e)}
										className="trace-row"
										type="button"
										aria-pressed={selected.id === e.id}
									>
										<time>{formatClock(e.at)}</time>
										<span className={`t${track(e)}`}>{e.kind}</span>
										<strong>{e.label}</strong>
										<span className={e.failed ? 'trace-failure' : ''}>
											{e.value}
										</span>
									</button>
								))}
							</div>
							<div className="trace-pages">
								<span>
									{offset + 1}–{Math.min(offset + size, matches.length)} of{' '}
									{matches.length} · retained events
								</span>
								<Button
									size="sm"
									variant="ghost"
									isDisabled={offset === 0}
									onPress={() => {
										go(page - 1);
										setId(undefined);
									}}
								>
									Newer
								</Button>
								<Button
									size="sm"
									variant="ghost"
									isDisabled={offset + size >= matches.length}
									onPress={() => {
										go(page + 1);
										setId(undefined);
									}}
								>
									Older
								</Button>
							</div>
						</div>
					</InspectorSplit>
				</>
			) : (
				<div className="p-6 text-sm text-muted">
					{events.length
						? 'No matching events. Clear filters or resume the live trace.'
						: 'Waiting for requests, logs, routes, cache updates or frame samples.'}
				</div>
			)}
			{handoff && <Handoff {...handoff} close={() => review(null)} />}
		</section>
	);
}
export default function TracePanel() {
	const { selectedDevice } = useDesktopRuntime();
	return selectedDevice ? <SessionTrace device={selectedDevice} /> : null;
}
