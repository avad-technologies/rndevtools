import { Platform, PlatformColor, useColorScheme } from 'react-native';

const nativeColor = (iosName: string, androidColor: string) =>
	Platform.OS === 'ios' ? PlatformColor(iosName) : androidColor;

/**
 * iOS system palette for the shell's React Native chrome (launcher, pill,
 * floating window). Panel content renders in Expo UI and takes system
 * colors natively — do not build new panel UI from these tokens.
 */
export const colors = {
	background: nativeColor('systemGroupedBackgroundColor', '#FFFBFE'),
	card: nativeColor('secondarySystemGroupedBackgroundColor', '#F7F2FA'),
	label: nativeColor('labelColor', '#1D1B20'),
	secondaryLabel: nativeColor('secondaryLabelColor', '#49454F'),
	separator: nativeColor('separatorColor', '#CAC4D0'),
	fill: nativeColor('tertiarySystemFillColor', '#E8DEF8'),
	groupedFill: nativeColor('tertiarySystemGroupedBackgroundColor', '#F3EDF7'),
	blue: nativeColor('systemBlueColor', '#6750A4'),
	green: nativeColor('systemGreenColor', '#386A20'),
	orange: nativeColor('systemOrangeColor', '#8B5000'),
	red: nativeColor('systemRedColor', '#BA1A1A'),
	// PlatformColor('whiteColor') resolves unreliably on iOS 26.
	onAccent: '#FFFFFF',
	shadow: nativeColor('blackColor', '#000000'),
};

const night: typeof colors = {
	...colors,
	background: '#121318',
	card: '#202228',
	label: '#F4F4F6',
	secondaryLabel: '#BFC2CC',
	separator: '#41424C',
	fill: '#353640',
	groupedFill: '#27282E',
	blue: '#BEB1FF',
	green: '#74D58A',
	orange: '#FFB870',
	red: '#FF8E8D',
	onAccent: '#181426',
};

/** Both themes are built once. SwiftUI uses dynamic platform colors. */
export function createPanelStyles<T>(build: (palette: typeof colors) => T) {
	const light = { colors, styles: build(colors) };
	const dark = { colors: night, styles: build(night) };
	return { light, dark };
}

export function usePanelStyles<T>(themes: { light: T; dark: T }) {
	const mode = useColorScheme();
	return Platform.OS === 'android' && mode === 'dark'
		? themes.dark
		: themes.light;
}
