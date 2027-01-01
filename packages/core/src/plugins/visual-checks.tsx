import {
	type ComponentType,
	useEffect,
	useState,
	useSyncExternalStore,
} from 'react';
import {
	AppState,
	Image,
	Pressable,
	ScrollView,
	StyleSheet,
	Text,
	View,
} from 'react-native';
import { PanelShell } from '../components/panel-shell';
import { createPanelStyles, usePanelStyles } from '../components/panel-ui';
import { ExternalStore } from '../core/external-store';
import { createRefCountedInstaller } from '../core/ref-counted-installer';
import type { DevToolsPanelPlugin, DevToolsPanelProps } from '../types';
import {
	createImageOverlayController,
	type ImageOverlaySourceInput,
} from './image-overlay';

export type VisualChecksOptions = {
	targets: readonly string[];
	id?: string;
	title?: string;
	section?: string;
	/** The host owns the picker, permissions and the lifetime of its file. */
	pickReference?: () => Promise<ImageOverlaySourceInput | undefined>;
};

export type VisualChecks = {
	plugin: DevToolsPanelPlugin;
	Overlay: ComponentType;
	/** Call after a commit from one of the registered targets. */
	rendered: (
		target: string,
		node: {
			measureInWindow: (
				callback: (x: number, y: number, width: number, height: number) => void,
			) => void;
		} | null,
	) => void;
	isHighlighting: () => boolean;
	setHighlighting: (active: boolean) => void;
	reset: () => void;
};

type Highlight = {
	name: string;
	x: number;
	y: number;
	width: number;
	height: number;
	count: number;
};

/** No tree traversal, prop inspection, screen captures or network imports. */
export function createVisualChecks(options: VisualChecksOptions): VisualChecks {
	const targets = Array.from(
		new Set(
			options.targets.filter((name) => name.length > 0 && name.length <= 48),
		),
	).slice(0, 24);
	const title = options.title ?? 'Visual checks';
	const image = createImageOverlayController({
		maxBytes: 8 * 1024 * 1024,
		maxDimension: 4096,
		maxPixels: 12000000,
	});
	const enabled = new ExternalStore(false);
	const marks = new ExternalStore<readonly Highlight[]>([]);
	const counts = new Map<string, number>();
	const last = new Map<string, number>();
	const timers = new Map<string, ReturnType<typeof setTimeout>>();
	let installed = false;
	let generation = 0;
	let picker = 0;
	const setHighlighting = (value: boolean) => {
		generation++;
		for (const timer of timers.values()) clearTimeout(timer);
		timers.clear();
		last.clear();
		counts.clear();
		marks.set([]);
		enabled.set(installed && value);
	};
	const reset = () => {
		picker++;
		setHighlighting(false);
		image.clear();
	};
	const rendered: VisualChecks['rendered'] = (target, node) => {
		if (
			!installed ||
			!enabled.getSnapshot() ||
			!node ||
			!targets.includes(target)
		)
			return;
		const now = Date.now();
		counts.set(target, (counts.get(target) ?? 0) + 1);
		const previous = last.get(target);
		if (previous !== undefined && now >= previous && now - previous < 125)
			return;
		last.set(target, now);
		const epoch = generation;
		try {
			node.measureInWindow((x, y, width, height) => {
				if (
					epoch !== generation ||
					last.get(target) !== now ||
					![x, y, width, height].every(
						(v) => Number.isFinite(v) && Math.abs(v) < 100000,
					) ||
					width <= 0 ||
					height <= 0
				)
					return;
				const without = () =>
					marks.getSnapshot().filter((mark) => mark.name !== target);
				marks.set([
					...without(),
					{ name: target, x, y, width, height, count: counts.get(target) ?? 1 },
				]);
				clearTimeout(timers.get(target));
				timers.set(
					target,
					setTimeout(() => {
						if (epoch === generation) {
							marks.set(without());
							timers.delete(target);
						}
					}, 450),
				);
			});
		} catch {
			// An unmounted or flattened native view has no rectangle.
		}
	};
	const install = createRefCountedInstaller(({ addCleanup }) => {
		installed = true;
		addCleanup(() => {
			installed = false;
			reset();
		});
		const subscription = AppState.addEventListener('change', (state) => {
			if (state === 'background') {
				// Opening the Android system picker can background the app. Drop the
				// current overlay, but let a still-mounted picker return a new file.
				setHighlighting(false);
				image.clear();
			}
		});
		addCleanup(() => subscription.remove());
	});
	function Overlay() {
		const highlights = useSyncExternalStore(
			marks.subscribe,
			marks.getSnapshot,
			marks.getServerSnapshot,
		);
		const state = useSyncExternalStore(
			image.subscribe,
			image.getSnapshot,
			image.getServerSnapshot,
		);
		if (!state.source && !highlights.length) return null;
		return (
			<View
				pointerEvents="none"
				accessibilityElementsHidden
				importantForAccessibility="no-hide-descendants"
				style={StyleSheet.absoluteFill}
			>
				{state.source ? (
					<Image
						resizeMode={state.fit}
						source={{ uri: state.source.uri }}
						accessible={false}
						style={[
							StyleSheet.absoluteFill,
							{ width: '100%', height: '100%', opacity: state.opacity },
						]}
					/>
				) : null}
				{highlights.map((mark) => (
					<View
						key={mark.name}
						style={[
							overlay.frame,
							{
								top: mark.y,
								left: mark.x,
								width: mark.width,
								height: mark.height,
							},
						]}
					>
						<Text style={overlay.label}>
							{mark.name} · {mark.count}
						</Text>
					</View>
				))}
			</View>
		);
	}
	function Panel({ onBack, onClose }: DevToolsPanelProps) {
		const { styles } = usePanelStyles(themes);
		const highlighting = useSyncExternalStore(
			enabled.subscribe,
			enabled.getSnapshot,
			enabled.getServerSnapshot,
		);
		const state = useSyncExternalStore(
			image.subscribe,
			image.getSnapshot,
			image.getServerSnapshot,
		);
		const [error, setError] = useState(false);
		const [busy, setBusy] = useState(false);
		useEffect(
			() => () => {
				picker++;
			},
			[],
		);
		const choose = async () => {
			if (!options.pickReference || busy) return;
			const current = ++picker;
			setBusy(true);
			setError(false);
			try {
				const source = await options.pickReference();
				if (!source || current !== picker || !installed) return;
				if (source.kind !== 'file' || source.uri.length > 4096)
					throw Error('Invalid local reference');
				image.setSource({
					kind: 'file',
					uri: source.uri,
					mimeType: source.mimeType,
					bytes: source.bytes,
					width: source.width,
					height: source.height,
				});
			} catch {
				if (current === picker) setError(true);
			} finally {
				setBusy(false);
			}
		};
		const row = (label: string, action: () => void, disabled = false) => (
			<Pressable
				key={label}
				accessibilityRole="button"
				disabled={disabled}
				style={styles.row}
				onPress={action}
			>
				<Text style={styles.link}>{label}</Text>
			</Pressable>
		);
		return (
			<PanelShell title={title} onBack={onBack}>
				<ScrollView contentContainerStyle={styles.content}>
					{targets.length ? (
						<>
							<Text style={styles.title}>Render highlights</Text>
							<Text style={styles.note}>{targets.join(' · ')}</Text>
							{row(
								highlighting ? 'Stop highlighting' : 'Highlight renders',
								() => setHighlighting(!highlighting),
							)}
							<Text style={styles.note}>
								Outlines mark commits to these views. Counts reset when
								highlighting stops.
							</Text>
						</>
					) : null}
					{options.pickReference ? (
						<>
							<Text style={styles.title}>Reference overlay</Text>
							{row(
								busy
									? 'Choosing…'
									: state.source
										? 'Replace image'
										: 'Choose local image',
								() => void choose(),
								busy,
							)}
							{error ? (
								<Text accessibilityRole="alert" style={styles.note}>
									Choose a local JPEG, PNG or WebP up to 8 MiB and 12
									megapixels.
								</Text>
							) : null}
							{state.source ? (
								<>
									<View style={styles.options}>
										{[0.25, 0.5, 0.75, 1].map((opacity) => (
											<Pressable
												accessibilityRole="button"
												accessibilityState={{
													selected: opacity === state.opacity,
												}}
												key={opacity}
												style={[
													styles.option,
													opacity === state.opacity && styles.active,
												]}
												onPress={() => image.patch({ opacity })}
											>
												<Text style={styles.copy}>{opacity * 100}%</Text>
											</Pressable>
										))}
									</View>
									{row(
										state.fit === 'contain' ? 'Fill screen' : 'Fit image',
										() =>
											image.patch({
												fit: state.fit === 'contain' ? 'cover' : 'contain',
											}),
									)}
									{row('Remove image', () => image.clear())}
								</>
							) : null}
						</>
					) : null}
					<Text style={styles.note}>
						Both checks clear when the app goes into the background.
					</Text>
					{highlighting || state.source ? row('View over app', onClose) : null}
				</ScrollView>
			</PanelShell>
		);
	}
	return {
		plugin: {
			id: options.id ?? 'visual-checks',
			title,
			description: 'Render highlights and a local reference image',
			aliases: ['renders', 'highlight', 'reference', 'image', 'overlay'],
			preferredSheetSize: 'large',
			systemImage: 'square.on.square',
			section: options.section,
			Panel,
			install,
		},
		Overlay,
		rendered,
		isHighlighting: enabled.getSnapshot,
		setHighlighting,
		reset,
	};
}
const overlay = StyleSheet.create({
	frame: {
		position: 'absolute',
		borderColor: '#006FCC',
		borderWidth: 2,
		alignItems: 'flex-start',
	},
	label: {
		color: '#FFFFFF',
		backgroundColor: '#005BA9',
		fontSize: 12,
		paddingHorizontal: 6,
		paddingVertical: 2,
	},
});
const themes = createPanelStyles((colors) =>
	StyleSheet.create({
		content: { padding: 16, gap: 10, paddingBottom: 48 },
		title: {
			fontSize: 18,
			fontWeight: '600',
			marginTop: 8,
			color: colors.label,
		},
		note: { fontSize: 14, lineHeight: 20, color: colors.secondaryLabel },
		row: {
			backgroundColor: colors.card,
			paddingHorizontal: 16,
			borderRadius: 13,
			minHeight: 50,
			justifyContent: 'center',
		},
		link: { fontSize: 16, fontWeight: '600', color: colors.blue },
		copy: { fontSize: 15, color: colors.label },
		options: { flexDirection: 'row', flexWrap: 'wrap', gap: 4 },
		option: {
			minHeight: 48,
			minWidth: 56,
			flexGrow: 1,
			alignItems: 'center',
			justifyContent: 'center',
			borderRadius: 12,
			backgroundColor: colors.card,
		},
		active: { borderWidth: 2, borderColor: colors.blue },
	}),
);
