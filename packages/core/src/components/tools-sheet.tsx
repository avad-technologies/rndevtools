import { MenuView } from '@expo/ui/community/menu';
import {
	BottomSheet,
	Button,
	ContextMenu,
	Group,
	Host,
	HStack,
	Image,
	LabeledContent,
	List,
	Menu,
	RNHostView,
	Section,
	Spacer,
	TextField,
	Text as UIText,
	VStack,
} from '@expo/ui/swift-ui';
import {
	autocorrectionDisabled,
	backgroundOverlay,
	buttonStyle,
	clipShape,
	fixedSize,
	font,
	foregroundStyle,
	frame,
	listSectionMargins,
	listSectionSpacing,
	padding,
	presentationDetents,
	presentationDragIndicator,
	scrollContentBackground,
} from '@expo/ui/swift-ui/modifiers';
import { useCallback, useRef, useState } from 'react';
import {
	type ColorValue,
	Modal,
	Image as NativeImage,
	Platform,
	PlatformColor,
	Pressable,
	StyleSheet,
	Text,
	TextInput,
	useColorScheme,
	useWindowDimensions,
	View,
} from 'react-native';
import { groupPlugins, hasPillQuickAction, matchesTool } from '../core/plugins';
import type {
	DevToolsActionServices,
	DevToolsBranding,
	DevToolsHomeStatusRow,
	DevToolsPanelPlugin,
	DevToolsPlugin,
	DevToolsPresentationMode,
} from '../types';
import { createPanelStyles, usePanelStyles } from './panel-ui';
import { PluginPanelRenderer } from './plugin-panel-renderer';
import { SystemIcon } from './system-icon';
import { ToolList } from './tool-list';

const HEADER_CONTROL_SIZE = 44;

const CHIP_COLORS = [
	'#007AFF',
	'#AF52DE',
	'#8E8E93',
	'#30B0C7',
	'#FF9500',
	'#5856D6',
	'#FF2D55',
	'#34C759',
] as const;

const BADGE_TONES = {
	info: '#0E7E93',
	success: '#1D8A3E',
	warning: '#C93400',
	danger: '#D70015',
} as const;

function chipColor(plugin: DevToolsPlugin): ColorValue {
	if (plugin.tint) return plugin.tint;
	let hash = 0;
	for (let index = 0; index < plugin.id.length; index += 1) {
		hash = (hash * 31 + plugin.id.charCodeAt(index)) | 0;
	}
	return CHIP_COLORS[Math.abs(hash) % CHIP_COLORS.length] as string;
}

type ToolsSheetProps = {
	branding?: DevToolsBranding;
	primaryActionId?: string;
	isPresented: boolean;
	plugins: readonly DevToolsPlugin[];
	selectedPlugin?: DevToolsPanelPlugin;
	onSelectPlugin: (plugin: DevToolsPlugin) => void;
	onBack: () => void;
	onClose: () => void;
	onPresentationModeChange: (mode: DevToolsPresentationMode) => void;
	title: string;
	onPluginError?: (error: unknown, pluginId: string) => void;
	actions: DevToolsActionServices;
	pinnedPillQuickActionIds: readonly string[];
	onQuickActionPinnedChange: (pluginId: string, isPinned: boolean) => void;
	safeAreaTop: number;
	safeAreaBottom?: number;
	homeStatus?: readonly DevToolsHomeStatusRow[];
	initialInteractionId?: string;
	onOpenPlugin?: (pluginId: string, interactionId?: string) => void;
};

export function ToolsSheet({
	branding,
	primaryActionId,
	isPresented,
	plugins,
	selectedPlugin,
	onSelectPlugin,
	onBack,
	onClose,
	onPresentationModeChange,
	title,
	onPluginError,
	actions,
	pinnedPillQuickActionIds,
	onQuickActionPinnedChange,
	safeAreaTop,
	safeAreaBottom = 0,
	homeStatus = [],
	initialInteractionId,
	onOpenPlugin,
}: ToolsSheetProps) {
	const { styles, colors } = usePanelStyles(themes);
	const [query, setQuery] = useState('');
	const [fieldKey, setFieldKey] = useState(0);
	const logo = branding?.logo ? (
		<NativeImage
			accessible={false}
			source={branding.logo}
			resizeMode="contain"
			style={styles.logo}
			testID="devtools-brand-logo"
		/>
	) : null;
	const colorScheme = useColorScheme();
	const window = useWindowDimensions();
	// SwiftUI quaternary-fill approximation for the circular header controls
	// (Maps/Find My-style sheet dismiss buttons).
	const headerControlFill = colorScheme === 'dark' ? '#7676803D' : '#7676801F';
	const normalizedQuery = query.trim().toLowerCase();
	const primary =
		!normalizedQuery &&
		plugins.find(
			(plugin) => plugin.kind === 'action' && plugin.id === primaryActionId,
		);
	const sections = groupPlugins(plugins)
		.map((section) => ({
			...section,
			plugins: section.plugins.filter(
				(plugin) => plugin !== primary && matchesTool(plugin, normalizedQuery),
			),
		}))
		.filter((section) => section.plugins.length > 0);
	const nestedBack = useRef<(() => void) | null>(null);
	const registerBackHandler = useCallback((handler: () => void) => {
		nestedBack.current = handler;
		return () => {
			if (nestedBack.current === handler) nestedBack.current = null;
		};
	}, []);
	const panelProps = {
		initialInteractionId,
		registerBackHandler,
		onBack,
		onClose,
		presentationMode: 'sheet' as const,
		safeAreaTop,
		onPresentationModeChange,
		actions,
	};
	// The search field is native-owned and unmounts with the home branch, so a
	// query that outlived it would filter the tool list behind an empty box.
	const selectPlugin = (plugin: DevToolsPlugin) => {
		setQuery('');
		onSelectPlugin(plugin);
	};
	if (Platform.OS !== 'ios') {
		const visiblePlugins = sections.flatMap((section) => section.plugins);
		const sheetHeight = Math.min(
			window.height,
			Math.max(360, window.height - safeAreaTop - 24),
		);
		return (
			<Modal
				animationType="slide"
				onRequestClose={() =>
					selectedPlugin ? (nestedBack.current ?? onBack)() : onClose()
				}
				presentationStyle="overFullScreen"
				statusBarTranslucent
				transparent
				visible={isPresented}
			>
				<View style={styles.androidBackdrop}>
					<View
						style={[
							styles.androidSheet,
							{
								height: sheetHeight,
								paddingBottom: Math.max(8, safeAreaBottom),
							},
						]}
						testID="devtools-sheet"
					>
						<View style={styles.androidDragIndicator} />
						{selectedPlugin ? (
							<PluginPanelRenderer
								onError={onPluginError}
								panelProps={panelProps}
								plugin={selectedPlugin}
							/>
						) : (
							<>
								<View style={styles.androidHeader}>
									<MenuView
										actions={[
											{ id: 'sheet', state: 'on', title: 'Sheet' },
											{ id: 'window', title: 'Window' },
											{ id: 'pill', title: 'Pill' },
										]}
										onPressAction={(event) =>
											onPresentationModeChange(
												event.nativeEvent.event as DevToolsPresentationMode,
											)
										}
										testID="devtools-presentation-menu"
									>
										<View
											accessible
											accessibilityLabel="Tool presentation"
											style={styles.androidHeaderControl}
										>
											{logo ?? (
												<SystemIcon
													color={branding?.accent ?? colors.blue}
													size={20}
													systemName={
														branding?.launcherIcon ??
														'wrench.and.screwdriver.fill'
													}
												/>
											)}
										</View>
									</MenuView>
									<View style={{ flex: 1 }}>
										<Text numberOfLines={1} style={styles.androidTitle}>
											{title}
										</Text>
										{branding?.subtitle ? (
											<Text numberOfLines={2} style={styles.subtitle}>
												{branding.subtitle}
											</Text>
										) : null}
									</View>
									<Pressable
										accessibilityLabel="Close developer tools"
										accessibilityRole="button"
										onPress={onClose}
										style={styles.androidHeaderControl}
										testID="devtools-sheet-close"
									>
										<SystemIcon
											color={colors.secondaryLabel}
											size={20}
											systemName="xmark"
										/>
									</Pressable>
								</View>
								<View style={styles.androidSearch}>
									<SystemIcon
										color={colors.secondaryLabel}
										size={18}
										systemName="magnifyingglass"
									/>
									<TextInput
										autoCapitalize="none"
										autoCorrect={false}
										onChangeText={setQuery}
										placeholder="Search tools"
										placeholderTextColor={colors.secondaryLabel}
										style={styles.androidSearchInput}
										value={query}
									/>
								</View>
								{homeStatus.length > 0 && (!normalizedQuery || !branding) ? (
									<View style={styles.androidStatusGroup}>
										{homeStatus.map((row) => {
											const content = (
												<>
													<Text
														style={[
															styles.androidStatusLabel,
															row.featured && styles.featuredTitle,
														]}
													>
														{row.label}
													</Text>
													<View
														style={[
															styles.androidStatusValueWrap,
															row.featured && styles.featuredValue,
														]}
													>
														{row.badge ? (
															<Text
																style={[
																	styles.androidBadge,
																	{
																		color:
																			BADGE_TONES[row.badge.tone ?? 'info'],
																	},
																]}
															>
																{row.badge.label}
															</Text>
														) : null}
														<Text
															numberOfLines={1}
															style={styles.androidStatusValue}
														>
															{row.value}
														</Text>
													</View>
												</>
											);
											return row.onPressPluginId && onOpenPlugin ? (
												<Pressable
													key={row.id}
													onPress={() => {
														setQuery('');
														onOpenPlugin(
															row.onPressPluginId ?? '',
															row.interactionId,
														);
													}}
													style={[
														styles.androidStatusRow,
														row.featured && styles.featured,
													]}
												>
													{content}
												</Pressable>
											) : (
												<View
													key={row.id}
													style={[
														styles.androidStatusRow,
														row.featured && styles.featured,
													]}
												>
													{content}
												</View>
											);
										})}
									</View>
								) : null}
								<View style={styles.androidList}>
									<ToolList
										onClearSearch={() => setQuery('')}
										onQuickActionPinnedChange={onQuickActionPinnedChange}
										onSelect={selectPlugin}
										pinnedPillQuickActionIds={pinnedPillQuickActionIds}
										plugins={visiblePlugins}
									/>
								</View>
								{primary ? (
									<Pressable
										accessibilityRole="button"
										style={[
											styles.primary,
											{ backgroundColor: branding?.accent ?? colors.blue },
										]}
										onPress={() => selectPlugin(primary)}
									>
										<Text style={styles.primaryLabel}>{primary.title}</Text>
									</Pressable>
								) : null}
							</>
						)}
					</View>
				</View>
			</Modal>
		);
	}

	return (
		<Host matchContents style={styles.host}>
			<BottomSheet
				isPresented={isPresented}
				onIsPresentedChange={(next) => {
					if (!next) onClose();
				}}
			>
				<Group
					modifiers={[
						presentationDetents(['medium', 'large'], {
							selection: selectedPlugin?.preferredSheetSize,
						}),
						presentationDragIndicator('visible'),
					]}
				>
					{selectedPlugin ? (
						<RNHostView>
							<View style={styles.panel}>
								<PluginPanelRenderer
									plugin={selectedPlugin}
									panelProps={panelProps}
									onError={onPluginError}
								/>
							</View>
						</RNHostView>
					) : (
						<VStack alignment="leading" spacing={0}>
							<HStack
								modifiers={[
									padding({ leading: 20, trailing: 16, top: 14, bottom: 10 }),
								]}
								spacing={12}
							>
								<Menu
									label={
										logo ? (
											<RNHostView matchContents>{logo}</RNHostView>
										) : (
											<Image
												color={
													branding?.accent ?? PlatformColor('systemBlueColor')
												}
												modifiers={[
													frame({
														width: HEADER_CONTROL_SIZE,
														height: HEADER_CONTROL_SIZE,
													}),
													backgroundOverlay({ color: headerControlFill }),
													clipShape('circle'),
												]}
												size={17}
												systemName={
													branding?.launcherIcon ??
													'wrench.and.screwdriver.fill'
												}
											/>
										)
									}
								>
									<Button
										label="Sheet"
										onPress={() => onPresentationModeChange('sheet')}
										systemImage="checkmark"
									/>
									<Button
										label="Window"
										onPress={() => onPresentationModeChange('window')}
										systemImage="macwindow"
									/>
									<Button
										label="Pill"
										onPress={() => onPresentationModeChange('pill')}
										systemImage="capsule"
									/>
								</Menu>
								<VStack alignment="leading" spacing={2}>
									<UIText
										modifiers={[font({ textStyle: 'title2', weight: 'bold' })]}
									>
										{title}
									</UIText>
									{branding?.subtitle ? (
										<UIText
											modifiers={[
												font({ textStyle: 'subheadline' }),
												foregroundStyle('secondary'),
											]}
										>
											{branding.subtitle}
										</UIText>
									) : null}
								</VStack>
								<Spacer />
								<Button
									modifiers={[buttonStyle('plain')]}
									onPress={onClose}
									testID="devtools-sheet-close"
								>
									<Image
										color={PlatformColor('secondaryLabelColor')}
										modifiers={[
											frame({
												width: HEADER_CONTROL_SIZE,
												height: HEADER_CONTROL_SIZE,
											}),
											backgroundOverlay({ color: headerControlFill }),
											clipShape('circle'),
										]}
										size={15}
										systemName="xmark"
									/>
								</Button>
							</HStack>
							{/* Search belongs to the header, not the list: pinned above the
							    scroll it filters, and free of the grouped list's top inset
							    that pushed it away from the title. */}
							<HStack
								modifiers={[padding({ leading: 20, trailing: 16, bottom: 0 })]}
								spacing={0}
							>
								<HStack
									modifiers={[
										padding({ horizontal: 10, vertical: 8 }),
										backgroundOverlay({ color: headerControlFill }),
										clipShape('capsule'),
									]}
									spacing={6}
								>
									<Image
										color={PlatformColor('secondaryLabelColor')}
										size={15}
										systemName="magnifyingglass"
									/>
									<TextField
										key={fieldKey}
										modifiers={[autocorrectionDisabled(true)]}
										onTextChange={setQuery}
										placeholder="Search tools"
									/>
								</HStack>
							</HStack>
							{/* Hidden scroll background keeps the whole sheet on the same
							    glass material as the header row. */}
							<List
								modifiers={[
									scrollContentBackground('hidden'),
									listSectionSpacing('compact'),
									// The grouped list's own top margin sits under a header that
									// already spaced itself; without this the first card floats.
									listSectionMargins({ edges: 'top', length: 4 }),
								]}
							>
								{homeStatus.length > 0 && (!normalizedQuery || !branding) ? (
									<Section>
										{homeStatus.map((row) =>
											row.onPressPluginId && onOpenPlugin ? (
												<Button
													key={row.id}
													modifiers={[buttonStyle('plain')]}
													onPress={() => {
														setQuery('');
														onOpenPlugin(
															row.onPressPluginId ?? '',
															row.interactionId,
														);
													}}
												>
													<HomeStatusRowContent row={row} />
												</Button>
											) : (
												<HomeStatusRowContent key={row.id} row={row} />
											),
										)}
									</Section>
								) : null}
								{sections.length === 0 ? (
									<Section>
										<UIText>No tools found</UIText>
										{normalizedQuery ? (
											<Button
												label="Clear search"
												onPress={() => {
													setQuery('');
													setFieldKey((key) => key + 1);
												}}
											/>
										) : null}
									</Section>
								) : null}
								{sections.map((section) => (
									<Section key={section.title} title={section.title}>
										{section.plugins.map((plugin) => (
											<ToolRow
												isPinned={pinnedPillQuickActionIds.includes(plugin.id)}
												key={plugin.id}
												onPinnedChange={(isPinned) =>
													onQuickActionPinnedChange(plugin.id, isPinned)
												}
												onPress={() => selectPlugin(plugin)}
												plugin={plugin}
											/>
										))}
									</Section>
								))}
							</List>
							{primary ? (
								<HStack
									modifiers={[padding({ horizontal: 20, top: 4, bottom: 8 })]}
								>
									<Button
										onPress={() => selectPlugin(primary)}
										modifiers={[buttonStyle('borderedProminent')]}
									>
										<HStack
											spacing={8}
											modifiers={[
												frame({ maxWidth: window.width, minHeight: 36 }),
											]}
										>
											<Image systemName={primary.systemImage} size={17} />
											<UIText modifiers={[font({ textStyle: 'headline' })]}>
												{primary.title}
											</UIText>
										</HStack>
									</Button>
								</HStack>
							) : null}
						</VStack>
					)}
				</Group>
			</BottomSheet>
		</Host>
	);
}

function ToolRow({
	plugin,
	onPress,
	isPinned,
	onPinnedChange,
}: {
	plugin: DevToolsPlugin;
	onPress: () => void;
	isPinned: boolean;
	onPinnedChange: (isPinned: boolean) => void;
}) {
	const row = (
		<Button onPress={onPress} testID={`devtools-tool-row-${plugin.id}`}>
			<HStack spacing={12}>
				<Image
					color="#FFFFFF"
					modifiers={[
						frame({ width: 30, height: 30 }),
						backgroundOverlay({ color: chipColor(plugin) }),
						clipShape('roundedRectangle'),
					]}
					size={16}
					systemName={plugin.systemImage}
				/>
				<UIText modifiers={[foregroundStyle(PlatformColor('labelColor'))]}>
					{plugin.title}
				</UIText>
				<Spacer />
				{plugin.status ? (
					<UIText
						modifiers={[
							font({ textStyle: 'subheadline' }),
							foregroundStyle('secondary'),
						]}
					>
						{plugin.status}
					</UIText>
				) : null}
				<Image
					color={PlatformColor('tertiaryLabelColor')}
					modifiers={[fixedSize()]}
					size={13}
					systemName={
						plugin.kind === 'action' ? 'arrow.up.forward' : 'chevron.right'
					}
				/>
			</HStack>
		</Button>
	);
	if (!hasPillQuickAction(plugin)) return row;
	return (
		<ContextMenu>
			<ContextMenu.Items>
				<Button
					label={isPinned ? 'Remove from Pill' : 'Pin to Pill'}
					onPress={() => onPinnedChange(!isPinned)}
					systemImage={isPinned ? 'pin.slash' : 'pin'}
				/>
			</ContextMenu.Items>
			<ContextMenu.Trigger>{row}</ContextMenu.Trigger>
		</ContextMenu>
	);
}

function HomeStatusRowContent({ row }: { row: DevToolsHomeStatusRow }) {
	if (row.featured)
		return (
			<HStack spacing={12}>
				<Image
					size={24}
					systemName="waveform.path.ecg"
					color={BADGE_TONES[row.badge?.tone ?? 'info']}
				/>
				<VStack alignment="leading" spacing={3}>
					<UIText modifiers={[font({ textStyle: 'headline' })]}>
						{row.label}
					</UIText>
					<UIText
						modifiers={[
							font({ textStyle: 'subheadline' }),
							foregroundStyle('secondary'),
						]}
					>
						{row.value}
					</UIText>
				</VStack>
				<Spacer />
				<Image
					size={13}
					systemName="chevron.right"
					color={PlatformColor('secondaryLabelColor')}
				/>
			</HStack>
		);
	return (
		<LabeledContent
			label={
				<UIText modifiers={[foregroundStyle(PlatformColor('labelColor'))]}>
					{row.label}
				</UIText>
			}
		>
			<HStack spacing={8}>
				{row.badge ? (
					<UIText
						modifiers={[
							font({ size: 12, weight: 'semibold' }),
							foregroundStyle(BADGE_TONES[row.badge.tone ?? 'info']),
						]}
					>
						{row.badge.label}
					</UIText>
				) : null}
				<UIText>{row.value}</UIText>
			</HStack>
		</LabeledContent>
	);
}

const themes = createPanelStyles((colors) =>
	StyleSheet.create({
		logo: { width: 44, height: 44, borderRadius: 11 },
		subtitle: { fontSize: 13, color: colors.secondaryLabel },
		primary: {
			borderRadius: 16,
			alignItems: 'center',
			justifyContent: 'center',
			minHeight: 50,
			margin: 8,
		},
		primaryLabel: { color: colors.onAccent, fontWeight: '600', fontSize: 16 },
		featured: {
			flexDirection: 'column',
			alignItems: 'flex-start',
			gap: 4,
			paddingVertical: 12,
		},
		featuredValue: { flex: 0, marginLeft: 0, justifyContent: 'flex-start' },
		featuredTitle: { fontSize: 16, fontWeight: '600' },
		androidBackdrop: {
			backgroundColor: '#00000066',
			flex: 1,
			justifyContent: 'flex-end',
		},
		androidBadge: {
			fontSize: 11,
			fontWeight: '700',
		},
		androidDragIndicator: {
			alignSelf: 'center',
			backgroundColor: colors.secondaryLabel,
			borderRadius: 2,
			height: 4,
			marginBottom: 4,
			marginTop: 8,
			opacity: 0.55,
			width: 36,
		},
		androidHeader: {
			alignItems: 'center',
			flexDirection: 'row',
			gap: 12,
			minHeight: 56,
			paddingHorizontal: 4,
		},
		androidHeaderControl: {
			alignItems: 'center',
			backgroundColor: colors.fill,
			borderRadius: 22,
			height: 48,
			justifyContent: 'center',
			width: 48,
		},
		androidList: {
			flex: 1,
		},
		androidSearch: {
			alignItems: 'center',
			backgroundColor: colors.groupedFill,
			borderColor: colors.separator,
			borderRadius: 24,
			borderWidth: StyleSheet.hairlineWidth,
			flexDirection: 'row',
			gap: 8,
			marginBottom: 10,
			paddingHorizontal: 14,
		},
		androidSearchInput: {
			color: colors.label,
			flex: 1,
			fontSize: 16,
			height: 48,
		},
		androidSheet: {
			backgroundColor: colors.background,
			borderTopLeftRadius: 28,
			borderTopRightRadius: 28,
			overflow: 'hidden',
			paddingBottom: 8,
			paddingHorizontal: 12,
		},
		androidStatusGroup: {
			backgroundColor: colors.card,
			borderRadius: 12,
			marginBottom: 8,
			overflow: 'hidden',
		},
		androidStatusLabel: {
			color: colors.label,
			fontSize: 14,
			fontWeight: '500',
		},
		androidStatusRow: {
			alignItems: 'center',
			borderBottomColor: colors.separator,
			borderBottomWidth: StyleSheet.hairlineWidth,
			flexDirection: 'row',
			justifyContent: 'space-between',
			minHeight: 48,
			paddingHorizontal: 14,
		},
		androidStatusValue: {
			color: colors.secondaryLabel,
			flexShrink: 1,
			fontSize: 13,
		},
		androidStatusValueWrap: {
			alignItems: 'center',
			flex: 1,
			flexDirection: 'row',
			gap: 8,
			justifyContent: 'flex-end',
			marginLeft: 12,
		},
		androidTitle: {
			color: colors.label,
			fontSize: 22,
			fontWeight: '700',
		},
		host: {
			height: 1,
			width: 1,
		},
		panel: {
			flex: 1,
		},
	}),
);
