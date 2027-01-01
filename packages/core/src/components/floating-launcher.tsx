import { Host, Image } from '@expo/ui/swift-ui';
import { frame, glassEffect } from '@expo/ui/swift-ui/modifiers';
import {
	useCallback,
	useEffect,
	useMemo,
	useRef,
	useState,
	useSyncExternalStore,
} from 'react';
import {
	Keyboard,
	Platform,
	PlatformColor,
	Pressable,
	StyleSheet,
	Text,
	useWindowDimensions,
	View,
} from 'react-native';
import { Gesture, GestureDetector } from 'react-native-gesture-handler';
import Animated, {
	ReduceMotion,
	useAnimatedStyle,
	useSharedValue,
	withSpring,
} from 'react-native-reanimated';
import { useSafeAreaInsets } from 'react-native-safe-area-context';
import { scheduleOnRN } from 'react-native-worklets';
import type {
	DevToolsBranding,
	DevToolsPosition,
	DevToolsRecording,
} from '../types';
import { createPanelStyles, usePanelStyles } from './panel-ui';
import { SystemIcon } from './system-icon';

const SIZE = 56;
const EDGE_MARGIN = 10;

const idleSubscribe = () => () => {};
const idleSnapshot = () => null;

type FloatingLauncherProps = {
	branding?: DevToolsBranding;
	recording?: DevToolsRecording;
	onOpenRecording?: () => void;
	label: string;
	onOpen: () => void;
	initialPosition?: DevToolsPosition;
	onPositionChange?: (position: DevToolsPosition) => void;
	bottomObstructionInset?: number;
};

function clamp(value: number, minimum: number, maximum: number): number {
	'worklet';
	return Math.min(Math.max(value, minimum), maximum);
}

export function FloatingLauncher({
	branding,
	recording,
	onOpenRecording,
	label,
	onOpen,
	initialPosition,
	onPositionChange,
	bottomObstructionInset = 0,
}: FloatingLauncherProps) {
	const { styles, colors } = usePanelStyles(themes);
	const { width, height, fontScale } = useWindowDimensions();
	const insets = useSafeAreaInsets();
	const [keyboardTop, setKeyboardTop] = useState<number | undefined>(
		() => Keyboard.metrics?.()?.screenY,
	);
	useEffect(() => {
		const shown = Keyboard.addListener('keyboardDidShow', (event) =>
			setKeyboardTop(event.endCoordinates.screenY),
		);
		const hidden = Keyboard.addListener('keyboardDidHide', () =>
			setKeyboardTop(undefined),
		);
		return () => {
			shown.remove();
			hidden.remove();
		};
	}, []);
	const time = useSyncExternalStore(
		recording?.subscribe ?? idleSubscribe,
		recording?.getSnapshot ?? idleSnapshot,
		idleSnapshot,
	);
	const recordingWidth = Math.min(
		width - insets.left - insets.right - 20,
		Math.max(157, 148 * Math.min(fontScale, 1.7)),
	);
	const sizeX = time ? recordingWidth : SIZE;
	const minimumX = insets.left + EDGE_MARGIN;
	const maximumX = Math.max(
		minimumX,
		width - insets.right - sizeX - EDGE_MARGIN,
	);
	const minimumY = insets.top + EDGE_MARGIN;
	const maximumY = Math.max(
		minimumY,
		Math.min(height - insets.bottom, keyboardTop ?? height) -
			SIZE -
			bottomObstructionInset -
			EDGE_MARGIN,
	);
	const resolvedX = clamp(initialPosition?.x ?? maximumX, minimumX, maximumX);
	const resolvedY = clamp(
		initialPosition?.y ?? Math.max(minimumY, maximumY - 72),
		minimumY,
		maximumY,
	);
	const translateX = useSharedValue(resolvedX);
	const translateY = useSharedValue(resolvedY);
	const startX = useSharedValue(resolvedX);
	const startY = useSharedValue(resolvedY);
	const committedPosition = useRef<DevToolsPosition | null>(null);
	const commitPosition = useCallback(
		(x: number, y: number) => {
			committedPosition.current = { x, y };
			onPositionChange?.({ x, y });
		},
		[onPositionChange],
	);

	useEffect(() => {
		const committed = committedPosition.current;
		committedPosition.current = null;
		// The host echoing the position a drag just committed must not restart
		// the launcher there: that write cancels the running snap spring.
		if (committed?.x === resolvedX && committed.y === resolvedY) return;
		translateX.value = resolvedX;
		translateY.value = resolvedY;
		startX.value = resolvedX;
		startY.value = resolvedY;
	}, [resolvedX, resolvedY, startX, startY, translateX, translateY]);

	const dragGesture = useMemo(
		() =>
			Gesture.Pan()
				.minDistance(5)
				.onBegin(() => {
					startX.value = translateX.value;
					startY.value = translateY.value;
				})
				.onUpdate((event) => {
					translateX.value = clamp(
						startX.value + event.translationX,
						minimumX,
						maximumX,
					);
					translateY.value = clamp(
						startY.value + event.translationY,
						minimumY,
						maximumY,
					);
				})
				.onEnd(() => {
					const snapX =
						translateX.value + sizeX / 2 < width / 2 ? minimumX : maximumX;
					const finalY = translateY.value;
					translateX.value = withSpring(snapX, {
						dampingRatio: 0.82,
						duration: 280,
						reduceMotion: ReduceMotion.System,
					});
					scheduleOnRN(commitPosition, snapX, finalY);
				}),
		[
			commitPosition,
			maximumX,
			maximumY,
			minimumX,
			minimumY,
			sizeX,
			startX,
			startY,
			translateX,
			translateY,
			width,
		],
	);

	const animatedStyle = useAnimatedStyle(() => ({
		transform: [
			{ translateX: translateX.value },
			{ translateY: translateY.value },
		],
	}));

	const supportsLiquidGlass =
		Platform.OS === 'ios' && Number(Platform.Version) >= 26;
	const imageModifiers = supportsLiquidGlass
		? [
				frame({ width: SIZE, height: SIZE }),
				// Untinted glass: the accent belongs on the glyph, not poured
				// through the whole surface.
				glassEffect({
					glass: {
						interactive: true,
						variant: 'regular',
					},
					shape: 'circle',
					cornerRadius: SIZE / 2,
				}),
			]
		: [frame({ width: SIZE, height: SIZE })];

	return (
		<GestureDetector gesture={dragGesture}>
			<Animated.View style={[styles.positioner, animatedStyle]}>
				{recording && time ? (
					<View
						style={[styles.recording, { width: recordingWidth }]}
						testID="devtools-recording"
					>
						<Pressable
							accessibilityRole="button"
							accessibilityLabel={`Open recording, ${time}`}
							onPress={onOpenRecording}
							style={styles.clock}
						>
							<View style={styles.dot} />
							<Text adjustsFontSizeToFit numberOfLines={1} style={styles.time}>
								{time}
							</Text>
						</Pressable>
						<Pressable
							accessibilityRole="button"
							accessibilityLabel="Stop recording"
							style={styles.stop}
							onPress={recording.stop}
							testID="devtools-recording-stop"
						>
							<Text
								adjustsFontSizeToFit
								numberOfLines={1}
								style={styles.stopLabel}
							>
								Stop
							</Text>
						</Pressable>
					</View>
				) : (
					<Pressable
						accessibilityLabel={label}
						accessibilityRole="button"
						onPress={onOpen}
						style={[
							Platform.OS === 'ios'
								? styles.fallbackSurface
								: styles.androidSurface,
							supportsLiquidGlass && styles.liquidGlassSurface,
						]}
					>
						<View pointerEvents="none">
							{Platform.OS === 'ios' ? (
								<Host style={styles.host}>
									<Image
										color={branding?.accent ?? PlatformColor('systemBlueColor')}
										modifiers={imageModifiers}
										size={22}
										systemName={
											branding?.launcherIcon ?? 'wrench.and.screwdriver.fill'
										}
									/>
								</Host>
							) : (
								<View style={styles.androidIcon}>
									<SystemIcon
										color={branding?.accent ?? colors.blue}
										size={22}
										systemName={
											branding?.launcherIcon ?? 'wrench.and.screwdriver.fill'
										}
									/>
								</View>
							)}
						</View>
					</Pressable>
				)}
			</Animated.View>
		</GestureDetector>
	);
}

const themes = createPanelStyles((colors) =>
	StyleSheet.create({
		recording: {
			backgroundColor: '#20232B',
			borderRadius: 28,
			padding: 4,
			height: SIZE,
			flexDirection: 'row',
			alignItems: 'center',
			elevation: 8,
			shadowColor: '#000000',
			shadowRadius: 12,
			shadowOpacity: 0.25,
			shadowOffset: { width: 0, height: 5 },
		},
		clock: {
			height: 48,
			flex: 1.25,
			justifyContent: 'center',
			alignItems: 'center',
			flexDirection: 'row',
			gap: 7,
			paddingHorizontal: 8,
		},
		dot: { height: 9, width: 9, backgroundColor: '#FF7269', borderRadius: 5 },
		time: {
			fontVariant: ['tabular-nums'],
			fontWeight: '600',
			fontSize: 17,
			color: '#FFFFFF',
			flexShrink: 1,
		},
		stop: {
			flex: 1,
			minWidth: 50,
			height: 48,
			alignItems: 'center',
			justifyContent: 'center',
			backgroundColor: '#B7252D',
			paddingHorizontal: 8,
			borderRadius: 24,
		},
		stopLabel: { fontSize: 16, fontWeight: '700', color: '#FFFFFF' },
		androidIcon: {
			alignItems: 'center',
			height: SIZE,
			justifyContent: 'center',
			width: SIZE,
		},
		androidSurface: {
			backgroundColor: colors.card,
			borderColor: colors.separator,
			borderRadius: SIZE / 2,
			borderWidth: StyleSheet.hairlineWidth,
			elevation: 6,
			height: SIZE,
			overflow: 'hidden',
			width: SIZE,
		},
		positioner: {
			left: 0,
			position: 'absolute',
			top: 0,
			zIndex: 10_000,
		},
		// A floating control, not an accent disc: a card-coloured circle carries
		// the tinted glyph. Untinted glass alone disappears over a light screen.
		fallbackSurface: {
			backgroundColor: PlatformColor('secondarySystemGroupedBackgroundColor'),
			borderColor: PlatformColor('separatorColor'),
			borderRadius: SIZE / 2,
			borderWidth: StyleSheet.hairlineWidth,
			height: SIZE,
			overflow: 'hidden',
			shadowColor: PlatformColor('blackColor'),
			shadowOffset: { width: 0, height: 6 },
			shadowOpacity: 0.2,
			shadowRadius: 14,
			width: SIZE,
		},
		liquidGlassSurface: {
			shadowOpacity: 0.16,
		},
		host: {
			height: SIZE,
			width: SIZE,
		},
	}),
);
