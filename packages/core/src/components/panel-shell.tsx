import type { PropsWithChildren, ReactNode } from 'react';
import {
	Platform,
	PlatformColor,
	Pressable,
	StyleSheet,
	Text,
	View,
} from 'react-native';
import { createPanelStyles, usePanelStyles } from './panel-ui';
import { SystemIcon } from './system-icon';

/**
 * The single piece of custom chrome in the tools: a navigation row on the
 * same grouped background as the panel body (never a contrasting bar), with
 * everything below it rendered by Expo UI. Kept in React Native because
 * Expo UI has no navigation container and the row must host both SwiftUI
 * and Jetpack Compose accessories.
 */
export type PanelShellProps = PropsWithChildren<{
	title: string;
	onBack: () => void;
	backLabel?: string;
	trailing?: ReactNode;
}>;

export const iosColor = (name: string, fallback: string) =>
	Platform.OS === 'ios' ? PlatformColor(name) : fallback;

export const shellColors = {
	background: iosColor('systemGroupedBackgroundColor', '#F2F2F7'),
	label: iosColor('labelColor', '#000000'),
	tint: iosColor('systemBlueColor', '#007AFF'),
};

export function PanelShell({
	title,
	onBack,
	backLabel = 'Tools',
	trailing,
	children,
}: PanelShellProps) {
	const { styles, colors } = usePanelStyles(themes);
	return (
		<View style={styles.screen}>
			<View style={styles.nav}>
				<Pressable
					accessibilityRole="button"
					accessibilityLabel={`Back to ${backLabel}`}
					hitSlop={8}
					onPress={onBack}
					style={styles.back}
					testID="devtools-panel-back"
				>
					<SystemIcon color={colors.blue} size={17} systemName="chevron.left" />
					<Text numberOfLines={1} style={styles.backLabel}>
						{backLabel}
					</Text>
				</Pressable>
				<View pointerEvents="none" style={styles.titleWrap}>
					<Text numberOfLines={1} style={styles.title}>
						{title}
					</Text>
				</View>
				<View style={styles.trailing}>{trailing}</View>
			</View>
			<View style={styles.body}>{children}</View>
		</View>
	);
}

const themes = createPanelStyles((colors) =>
	StyleSheet.create({
		screen: {
			backgroundColor: colors.background,
			flex: 1,
		},
		nav: {
			alignItems: 'center',
			flexDirection: 'row',
			minHeight: 52,
			justifyContent: 'space-between',
			paddingHorizontal: 16,
		},
		back: {
			alignItems: 'center',
			flexDirection: 'row',
			gap: 3,
			minWidth: 54,
			maxWidth: '28%',
			minHeight: 48,
		},
		backLabel: {
			color: colors.blue,
			fontSize: 17,
		},
		titleWrap: {
			alignItems: 'center',
			bottom: 0,
			justifyContent: 'center',
			left: '28%',
			position: 'absolute',
			right: '28%',
			top: 0,
		},
		title: {
			color: colors.label,
			fontSize: 17,
			fontWeight: '600',
		},
		trailing: {
			alignItems: 'center',
			flexDirection: 'row',
			gap: 0,
			justifyContent: 'flex-end',
			minWidth: 54,
			minHeight: 48,
		},
		body: {
			flex: 1,
		},
	}),
);
