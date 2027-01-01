import {
	forwardRef,
	useCallback,
	useEffect,
	useImperativeHandle,
	useMemo,
	useRef,
	useState,
	useSyncExternalStore,
} from 'react';
import { StyleSheet, View } from 'react-native';
import { useSafeAreaInsets } from 'react-native-safe-area-context';
import { createActionServices } from '../core/action-services';
import {
	DEFAULT_PERSISTENCE_KEY,
	parsePersistedState,
	SerializedPersistenceWriter,
} from '../core/persistence';
import { PluginInstallerRegistry } from '../core/plugin-installer-registry';
import {
	assertUniquePluginIds,
	hasPillQuickAction,
	isPanelPlugin,
} from '../core/plugins';
import type {
	DevToolsPersistenceStorage,
	DevToolsPlugin,
	DevToolsPosition,
	DevToolsPresentationMode,
	DevToolsRuntimeErrorContext,
	DevToolsSize,
	InternalToolsHandle,
	InternalToolsProps,
} from '../types';
import { FloatingLauncher } from './floating-launcher';
import { FloatingWindow } from './floating-window';
import { MiniPill } from './mini-pill';
import { ToolsSheet } from './tools-sheet';

export const InternalTools = forwardRef<
	InternalToolsHandle,
	InternalToolsProps
>(function InternalTools(
	{
		enabled,
		visible = enabled,
		launcherHidden = false,
		branding,
		primaryActionId,
		plugins,
		homeStatus,
		title = branding?.name?.trim()
			? `${branding.name.trim()} tools`
			: 'Developer Tools',
		launcherLabel = 'Open developer tools',
		pillLabel,
		defaultPresentationMode = 'sheet',
		presentationMode: controlledPresentationMode,
		onPresentationModeChange,
		persistence,
		bottomObstructionInset = 0,
		onError,
		onAuditEvent,
	},
	ref,
) {
	const safeAreaInsets = useSafeAreaInsets();
	const validatedPlugins = useMemo(() => {
		assertUniquePluginIds(plugins);
		return plugins;
	}, [plugins]);
	const onErrorRef = useRef(onError);
	onErrorRef.current = onError;
	const reportRuntimeError = useCallback(
		(error: unknown, context: DevToolsRuntimeErrorContext) => {
			try {
				onErrorRef.current?.(error, context);
			} catch {
				// Host reporting must never escape the developer-tools boundary.
			}
		},
		[],
	);
	const onAuditEventRef = useRef(onAuditEvent);
	onAuditEventRef.current = onAuditEvent;
	const localStateVersionRef = useRef(0);
	const persistenceWriterRef = useRef(new SerializedPersistenceWriter());
	const markLocalStateChange = useCallback(() => {
		localStateVersionRef.current += 1;
	}, []);
	const actionServices = useMemo(
		() =>
			createActionServices({
				onError: (error, pluginId) =>
					reportRuntimeError(error, { kind: 'action', pluginId }),
				onAuditEvent: (event) => onAuditEventRef.current?.(event),
			}),
		[reportRuntimeError],
	);
	const controlledPresentationModeRef = useRef(controlledPresentationMode);
	controlledPresentationModeRef.current = controlledPresentationMode;
	const [isPresented, setIsPresented] = useState(false);
	const installerRegistry = useRef<PluginInstallerRegistry | null>(null);
	if (installerRegistry.current === null) {
		installerRegistry.current = new PluginInstallerRegistry();
	}
	const [selection, setSelection] = useState<{
		id: string;
		interactionId?: string;
	} | null>(null);
	const selectedPluginId = selection?.id;
	const [uncontrolledPresentationMode, setUncontrolledPresentationMode] =
		useState<DevToolsPresentationMode>(defaultPresentationMode);
	const presentationMode =
		controlledPresentationMode ?? uncontrolledPresentationMode;
	const [restoreMode, setRestoreMode] = useState<'sheet' | 'window'>(
		defaultPresentationMode === 'window' ? 'window' : 'sheet',
	);
	const [launcherPosition, setLauncherPosition] = useState<DevToolsPosition>();
	const [windowPosition, setWindowPosition] = useState<DevToolsPosition>();
	const [windowSize, setWindowSize] = useState<DevToolsSize>();
	const [pillPosition, setPillPosition] = useState<DevToolsPosition>();
	const [pinnedPillQuickActionIds, setPinnedPillQuickActionIds] = useState<
		readonly string[]
	>([]);
	const [hydratedPersistenceKey, setHydratedPersistenceKey] = useState<
		string | null
	>(null);
	const [hydratedPersistenceStorage, setHydratedPersistenceStorage] =
		useState<DevToolsPersistenceStorage | null>(null);
	const persistenceKey = persistence?.key ?? DEFAULT_PERSISTENCE_KEY;
	const persistenceStorage = persistence?.storage;
	const selectedPluginCandidate = validatedPlugins.find(
		(plugin) => plugin.id === selectedPluginId,
	);
	const selectedPlugin =
		selectedPluginCandidate && isPanelPlugin(selectedPluginCandidate)
			? selectedPluginCandidate
			: undefined;
	const pinnedPillQuickActionPlugins = pinnedPillQuickActionIds
		.map((pluginId) =>
			validatedPlugins.find((plugin) => plugin.id === pluginId),
		)
		.filter((plugin) => plugin !== undefined && hasPillQuickAction(plugin));

	useEffect(() => {
		installerRegistry.current?.setErrorHandler((error, pluginId) => {
			reportRuntimeError(error, { kind: 'collector', pluginId });
		});
		installerRegistry.current?.update(enabled, validatedPlugins);
	}, [enabled, reportRuntimeError, validatedPlugins]);

	useEffect(
		() => () => {
			installerRegistry.current?.dispose();
		},
		[],
	);

	useEffect(() => {
		if (!persistenceStorage) {
			setHydratedPersistenceKey(null);
			setHydratedPersistenceStorage(null);
			return;
		}
		let active = true;
		const localStateVersion = localStateVersionRef.current;
		Promise.resolve()
			.then(() => persistenceStorage.getItem(persistenceKey))
			.then(
				(value) => {
					if (!active) return;
					const state = parsePersistedState(value);
					if (value !== null && !state) {
						reportRuntimeError(
							new Error('Persisted developer-tools state is invalid.'),
							{ kind: 'persistence' },
						);
						return;
					}
					if (state && localStateVersionRef.current === localStateVersion) {
						if (controlledPresentationModeRef.current === undefined) {
							setUncontrolledPresentationMode(state.presentationMode);
						}
						setRestoreMode(state.restoreMode);
						setLauncherPosition(state.launcherPosition);
						setWindowPosition(state.windowPosition);
						setWindowSize(state.windowSize);
						setPillPosition(state.pillPosition);
						setPinnedPillQuickActionIds(state.pinnedPillQuickActionIds ?? []);
					}
					setHydratedPersistenceKey(persistenceKey);
					setHydratedPersistenceStorage(persistenceStorage);
				},
				(error: unknown) => {
					if (!active) return;
					// Stay unhydrated on a failed read: writes would persist default
					// in-memory state over a stored layout we were unable to read.
					reportRuntimeError(error, { kind: 'persistence' });
				},
			);
		return () => {
			active = false;
		};
	}, [persistenceKey, persistenceStorage, reportRuntimeError]);

	useEffect(() => {
		if (
			!persistenceStorage ||
			hydratedPersistenceKey !== persistenceKey ||
			hydratedPersistenceStorage !== persistenceStorage
		)
			return;
		const state = JSON.stringify({
			version: 1,
			presentationMode,
			restoreMode,
			launcherPosition,
			windowPosition,
			windowSize,
			pillPosition,
			pinnedPillQuickActionIds,
		});
		persistenceWriterRef.current
			.write(persistenceStorage, persistenceKey, state)
			.catch((error: unknown) =>
				reportRuntimeError(error, { kind: 'persistence' }),
			);
	}, [
		hydratedPersistenceKey,
		hydratedPersistenceStorage,
		launcherPosition,
		persistenceKey,
		persistenceStorage,
		pillPosition,
		pinnedPillQuickActionIds,
		presentationMode,
		reportRuntimeError,
		restoreMode,
		windowPosition,
		windowSize,
	]);

	const setQuickActionPinned = useCallback(
		(pluginId: string, isPinned: boolean) => {
			const plugin = validatedPlugins.find((entry) => entry.id === pluginId);
			if (!plugin || !hasPillQuickAction(plugin)) return;
			markLocalStateChange();
			setPinnedPillQuickActionIds((current) => {
				const withoutPlugin = current.filter((id) => id !== pluginId);
				return isPinned ? [...withoutPlugin, pluginId] : withoutPlugin;
			});
		},
		[markLocalStateChange, validatedPlugins],
	);

	useEffect(() => {
		if (selectedPluginId && !selectedPluginCandidate) {
			setSelection(null);
		}
	}, [selectedPluginCandidate, selectedPluginId]);

	const setPresentationMode = useCallback(
		(nextMode: DevToolsPresentationMode) => {
			markLocalStateChange();
			if (nextMode === 'sheet' || nextMode === 'window') {
				setRestoreMode(nextMode);
			} else if (presentationMode !== 'pill') {
				setRestoreMode(presentationMode);
			}
			if (controlledPresentationMode === undefined) {
				setUncontrolledPresentationMode(nextMode);
			}
			onPresentationModeChange?.(nextMode);
		},
		[
			controlledPresentationMode,
			markLocalStateChange,
			onPresentationModeChange,
			presentationMode,
		],
	);

	const setPersistedPosition = useCallback(
		(
			setter: (position: DevToolsPosition) => void,
			position: DevToolsPosition,
		) => {
			markLocalStateChange();
			setter(position);
		},
		[markLocalStateChange],
	);

	const setPersistedSize = useCallback(
		(size: DevToolsSize) => {
			markLocalStateChange();
			setWindowSize(size);
		},
		[markLocalStateChange],
	);

	const close = useCallback(() => {
		setIsPresented(false);
		setSelection(null);
	}, []);

	const open = useCallback(() => {
		if (presentationMode === 'pill') {
			setPresentationMode(restoreMode);
		}
		setIsPresented(true);
	}, [presentationMode, restoreMode, setPresentationMode]);

	const restore = useCallback(() => {
		setPresentationMode(restoreMode);
	}, [restoreMode, setPresentationMode]);

	const selectPlugin = useCallback(
		(plugin: DevToolsPlugin, interactionId?: string) => {
			if (isPanelPlugin(plugin)) {
				setSelection({ id: plugin.id, interactionId });
				return;
			}
			void actionServices.run({
				pluginId: plugin.id,
				label: plugin.title,
				confirmation: plugin.confirmation,
				action: () =>
					plugin.onPress({
						close,
						presentationMode,
						setPresentationMode,
					}),
			});
		},
		[actionServices, close, presentationMode, setPresentationMode],
	);

	const openPlugin = useCallback(
		(pluginId: string, interactionId?: string) => {
			const plugin = validatedPlugins.find((entry) => entry.id === pluginId);
			if (!plugin) return;
			if (presentationMode === 'pill') setPresentationMode(restoreMode);
			setIsPresented(true);
			selectPlugin(plugin, interactionId);
		},
		[
			presentationMode,
			restoreMode,
			selectPlugin,
			setPresentationMode,
			validatedPlugins,
		],
	);

	useImperativeHandle(
		ref,
		() => ({ open, close, openPlugin, setPresentationMode }),
		[close, open, openPlugin, setPresentationMode],
	);

	const handlePluginError = useCallback(
		(error: unknown, pluginId: string) => {
			reportRuntimeError(error, { kind: 'panel', pluginId });
		},
		[reportRuntimeError],
	);

	const recordings = useMemo(
		() =>
			enabled ? validatedPlugins.filter((plugin) => plugin.recording) : [],
		[enabled, validatedPlugins],
	);
	const subscribeRecording = useCallback(
		(listener: () => void) => {
			const cleanups = recordings.map((plugin) =>
				plugin.recording?.subscribe(listener),
			);
			return () => {
				for (const unsubscribe of cleanups) unsubscribe?.();
			};
		},
		[recordings],
	);
	const readRecording = () =>
		recordings.find((plugin) => plugin.recording?.getSnapshot() != null);
	const active = useSyncExternalStore(
		subscribeRecording,
		readRecording,
		readRecording,
	);
	if (!enabled || !visible) return null;
	const showLauncher =
		(!isPresented && (!launcherHidden || active)) ||
		(isPresented && presentationMode === 'pill' && active);

	return (
		<View pointerEvents="box-none" style={styles.overlay}>
			{!showLauncher ? null : (
				<FloatingLauncher
					branding={branding}
					recording={active?.recording}
					onOpenRecording={active ? () => openPlugin(active.id) : undefined}
					initialPosition={launcherPosition}
					label={launcherLabel}
					onOpen={open}
					onPositionChange={(position) =>
						setPersistedPosition(setLauncherPosition, position)
					}
					bottomObstructionInset={bottomObstructionInset}
				/>
			)}
			{isPresented && presentationMode === 'sheet' ? (
				<ToolsSheet
					branding={branding}
					primaryActionId={primaryActionId}
					isPresented
					safeAreaTop={safeAreaInsets.top}
					safeAreaBottom={safeAreaInsets.bottom}
					onBack={() => setSelection(null)}
					onClose={close}
					onPresentationModeChange={setPresentationMode}
					onSelectPlugin={selectPlugin}
					plugins={validatedPlugins}
					selectedPlugin={selectedPlugin}
					pinnedPillQuickActionIds={pinnedPillQuickActionIds}
					onQuickActionPinnedChange={setQuickActionPinned}
					title={title}
					onPluginError={handlePluginError}
					actions={actionServices}
					homeStatus={homeStatus}
					initialInteractionId={selection?.interactionId}
					onOpenPlugin={openPlugin}
				/>
			) : null}
			{isPresented && presentationMode === 'window' ? (
				<FloatingWindow
					branding={branding}
					initialPosition={windowPosition}
					initialSize={windowSize}
					onBack={() => setSelection(null)}
					onClose={close}
					onPresentationModeChange={setPresentationMode}
					onSelectPlugin={selectPlugin}
					plugins={validatedPlugins}
					selectedPlugin={selectedPlugin}
					pinnedPillQuickActionIds={pinnedPillQuickActionIds}
					onQuickActionPinnedChange={setQuickActionPinned}
					title={title}
					onPluginError={handlePluginError}
					onPositionChange={(position) =>
						setPersistedPosition(setWindowPosition, position)
					}
					onSizeChange={setPersistedSize}
					actions={actionServices}
					homeStatus={homeStatus}
					initialInteractionId={selection?.interactionId}
					onOpenPlugin={openPlugin}
				/>
			) : null}
			{isPresented && presentationMode === 'pill' && !active ? (
				<MiniPill
					branding={branding}
					initialPosition={pillPosition}
					label={selectedPlugin?.title ?? pillLabel ?? title}
					actions={actionServices}
					onRestore={restore}
					onQuickActionPinnedChange={setQuickActionPinned}
					quickActionPlugins={pinnedPillQuickActionPlugins}
					onOpenPlugin={openPlugin}
					onPositionChange={(position) =>
						setPersistedPosition(setPillPosition, position)
					}
					bottomObstructionInset={bottomObstructionInset}
				/>
			) : null}
		</View>
	);
});

const styles = StyleSheet.create({
	overlay: {
		bottom: 0,
		left: 0,
		position: 'absolute',
		right: 0,
		top: 0,
		zIndex: 10_000,
	},
});
