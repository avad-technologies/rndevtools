import {
	useLayoutEffect,
	useMemo,
	useState,
	useSyncExternalStore,
} from 'react';
import {
	FlatList,
	Pressable,
	ScrollView,
	StyleSheet,
	Text,
	TextInput,
	View,
} from 'react-native';
import { NavIconButton } from '../components/nav-controls';
import { PanelShell } from '../components/panel-shell';
import { createPanelStyles, usePanelStyles } from '../components/panel-ui';
import type { DevtoolsEventStore } from '../core/event-store';
import { formatDuration } from '../core/format';
import type { DevtoolsEvent, DevtoolsEventResourceRef } from '../events/types';
import type { DevToolsPanelPlugin, DevToolsPanelProps } from '../types';
import { createLazyCustomPlugin } from './custom';

export type TimelinePluginOptions = {
	store: DevtoolsEventStore;
	title?: string;
	id?: string;
	section?: string;
	aliases?: readonly string[];
	/** Local links only. Return false when the referenced detail has expired. */
	openResource?: (ref: DevtoolsEventResourceRef) => boolean;
	/** Open focused on a host-selected interaction. The user can always show all. */
	initialInteraction?: () => string | undefined;
	onClear?: () => void;
};

export function createTimelinePlugin(
	options: TimelinePluginOptions,
): DevToolsPanelPlugin {
	const title = options.title ?? 'Timeline';
	const id = options.id ?? 'timeline';
	function Timeline({
		initialInteractionId,
		onBack,
		registerBackHandler,
		actions,
	}: DevToolsPanelProps) {
		const { colors, styles } = usePanelStyles(themes);
		const { store } = options;
		const events = useSyncExternalStore(
			store.subscribe,
			store.getEvents,
			store.getEvents,
		);
		const [query, setQuery] = useState('');
		const [source, setSource] = useState<string>();
		const [focus, setFocus] = useState(
			() => initialInteractionId ?? options.initialInteraction?.(),
		);
		const [detail, setDetail] = useState<DevtoolsEvent['id']>();
		const [notice, setNotice] = useState('');
		const current = events.find((event) => event.id === detail);
		const [onlyErrors, setOnlyErrors] = useState(false);
		const focused =
			focus && events.some((event) => event.correlationId === focus)
				? focus
				: undefined;
		const base = useMemo(
			() =>
				events
					.filter((event) => !focused || event.correlationId === focused)
					.sort((a, b) => a.at - b.at || a.sequence - b.sequence),
			[events, focused],
		);
		const sources = useMemo(
			() => Array.from(new Set(base.map((event) => event.source))),
			[base],
		);
		const matches = useMemo(() => {
			const needle = query.trim().toLowerCase();
			const rows = base.filter(
				(event) =>
					(!source || event.source === source) &&
					(!onlyErrors || event.level === 'error') &&
					(!needle ||
						[event.title, event.summary, event.source].some((value) =>
							value?.toLowerCase().includes(needle),
						)),
			);
			return focused ? rows : rows.reverse();
		}, [base, focused, query, onlyErrors, source]);
		const reset = () => {
			setQuery('');
			setSource(undefined);
			setOnlyErrors(false);
			setNotice('');
		};
		const showAll = () => {
			setFocus(undefined);
			reset();
		};
		const closeDetail = () => setDetail(undefined);
		useLayoutEffect(() => {
			if (detail && !current) {
				setDetail(undefined);
				setNotice('Event expired.');
			}
			if (current) return registerBackHandler?.(() => setDetail(undefined));
		}, [detail, current, registerBackHandler]);
		const open = (event: DevtoolsEvent) => {
			setNotice('');
			if (event.resourceRef && options.openResource) {
				if (!options.openResource(event.resourceRef))
					setNotice(
						'Request detail expired. The timeline still shows the outcome.',
					);
				return;
			}
			setDetail(event.id);
		};
		if (current)
			return (
				<PanelShell backLabel={title} onBack={closeDetail} title="Event">
					<ScrollView contentContainerStyle={styles.detail}>
						<Text style={styles.small}>
							{new Date(current.at).toLocaleTimeString()} · {current.source}
						</Text>
						<Text style={styles.heading}>{current.title}</Text>
						{current.summary ? (
							<Text selectable style={styles.copy}>
								{current.summary}
							</Text>
						) : null}
						{current.correlationId && current.correlationId !== focused ? (
							<Pressable
								accessibilityRole="button"
								style={styles.focus}
								onPress={() => {
									setFocus(current.correlationId);
									reset();
									closeDetail();
								}}
							>
								<Text style={styles.action}>Related events</Text>
							</Pressable>
						) : null}
					</ScrollView>
				</PanelShell>
			);
		const filter = (label: string, selected: boolean, press: () => void) => (
			<Pressable
				key={label}
				accessibilityRole="button"
				accessibilityState={{ selected }}
				onPress={press}
				style={styles.filter}
			>
				<Text style={selected ? styles.selected : styles.small}>{label}</Text>
			</Pressable>
		);
		const clear = () => {
			const confirmed = events.map((event) => event.id);
			void actions.run({
				pluginId: id,
				label: 'Clear timeline',
				confirmation: {
					title: 'Clear this timeline?',
					message: 'Only current timeline entries will be removed.',
					destructive: true,
					confirmLabel: 'Clear',
				},
				action: () => {
					store.removeEvents(confirmed);
					options.onClear?.();
					showAll();
				},
			});
		};
		const start = base[0]?.at ?? 0;
		return (
			<PanelShell
				title={title}
				onBack={onBack}
				trailing={
					events.length ? (
						<NavIconButton
							accessibilityLabel="Clear timeline"
							onPress={clear}
							destructive
							systemImage="trash"
						/>
					) : null
				}
			>
				<View style={styles.controls}>
					{focused ? (
						<Pressable
							accessibilityRole="button"
							style={styles.focus}
							onPress={showAll}
						>
							<View style={styles.grow}>
								<Text style={styles.copy}>{base.at(-1)?.title}</Text>
								<Text style={styles.small}>
									{base.length === 1
										? '1 event'
										: `${formatDuration((base.at(-1)?.at ?? start) - start)} · ${base.length} events`}
								</Text>
							</View>
							<Text style={styles.action}>Show all</Text>
						</Pressable>
					) : null}
					<TextInput
						style={styles.search}
						value={query}
						onChangeText={setQuery}
						autoCorrect={false}
						autoCapitalize="none"
						placeholder="Search events"
						placeholderTextColor={colors.secondaryLabel}
						accessibilityLabel="Search events"
						clearButtonMode="while-editing"
					/>
					<ScrollView
						keyboardShouldPersistTaps="handled"
						horizontal
						showsHorizontalScrollIndicator={false}
						style={{ flexGrow: 0 }}
					>
						{filter('All', !source && !onlyErrors, () => {
							setSource(undefined);
							setOnlyErrors(false);
						})}
						{filter('Errors', onlyErrors, () => {
							setOnlyErrors(true);
							setSource(undefined);
						})}
						{sources.map((label) =>
							filter(label, source === label, () => {
								setSource(label);
								setOnlyErrors(false);
							}),
						)}
					</ScrollView>
					{notice ? (
						<Text accessibilityRole="alert" style={styles.small}>
							{notice}
						</Text>
					) : null}
				</View>
				<FlatList
					data={matches}
					initialNumToRender={12}
					windowSize={5}
					keyboardShouldPersistTaps="handled"
					contentContainerStyle={styles.list}
					keyExtractor={(event) => event.id}
					ListEmptyComponent={
						<View style={styles.detail}>
							<Text style={styles.copy}>
								{events.length ? 'No matching events' : 'Waiting for activity'}
							</Text>
							{events.length ? (
								<Pressable
									accessibilityRole="button"
									onPress={showAll}
									style={styles.focus}
								>
									<Text style={styles.action}>Clear filters</Text>
								</Pressable>
							) : null}
						</View>
					}
					renderItem={({ item }) => {
						const elapsed = item.at - start;
						const color =
							item.level === 'error'
								? colors.red
								: item.level === 'warn'
									? colors.orange
									: colors.blue;
						return (
							<Pressable
								accessibilityRole="button"
								onPress={() => open(item)}
								style={({ pressed }) => [
									styles.row,
									pressed && { backgroundColor: colors.fill },
								]}
							>
								<View style={styles.time}>
									<Text style={styles.small}>
										{focused
											? `+${(elapsed / 1000).toFixed(2)}s`
											: new Date(item.at).toLocaleTimeString()}
									</Text>
									<Text style={[styles.small, { color }]}>{item.source}</Text>
								</View>
								<View style={[styles.dot, { backgroundColor: color }]} />
								<View style={styles.grow}>
									<Text style={styles.copy}>{item.title}</Text>
									{item.summary ? (
										<Text style={styles.small}>{item.summary}</Text>
									) : null}
								</View>
								<Text style={styles.action}>›</Text>
							</Pressable>
						);
					}}
				/>
			</PanelShell>
		);
	}
	return createLazyCustomPlugin({
		id,
		title,
		description: 'Local activity across instrumented sources',
		preferredSheetSize: 'large',
		systemImage: 'clock.arrow.circlepath',
		section: options.section,
		aliases: options.aliases ?? ['events', 'trace', 'activity'],
		load: async () => Timeline,
	});
}

const themes = createPanelStyles((colors) =>
	StyleSheet.create({
		controls: { paddingHorizontal: 16, gap: 4 },
		grow: { flex: 1, gap: 3 },
		heading: { fontWeight: '700', fontSize: 22, color: colors.label },
		copy: { fontWeight: '600', fontSize: 16, color: colors.label },
		small: {
			fontSize: 13,
			color: colors.secondaryLabel,
			fontVariant: ['tabular-nums'],
		},
		action: { color: colors.blue, fontSize: 16, fontWeight: '600' },
		detail: { padding: 20, gap: 12 },
		selected: { color: colors.blue, fontWeight: '700', fontSize: 14 },
		filter: { paddingHorizontal: 12, minHeight: 48, justifyContent: 'center' },
		search: {
			backgroundColor: colors.card,
			borderRadius: 14,
			minHeight: 48,
			paddingHorizontal: 14,
			color: colors.label,
			fontSize: 16,
		},
		list: { paddingHorizontal: 14, paddingBottom: 44 },
		focus: {
			flexDirection: 'row',
			padding: 14,
			alignItems: 'center',
			minHeight: 48,
			gap: 10,
			backgroundColor: colors.card,
			borderRadius: 16,
		},
		row: {
			flexDirection: 'row',
			paddingVertical: 10,
			paddingHorizontal: 12,
			gap: 10,
			alignItems: 'center',
			minHeight: 58,
			backgroundColor: colors.card,
			borderBottomWidth: StyleSheet.hairlineWidth,
			borderColor: colors.separator,
		},
		time: { maxWidth: '30%', gap: 4 },
		dot: { height: 8, width: 8, borderRadius: 4 },
	}),
);
