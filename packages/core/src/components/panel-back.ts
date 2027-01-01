import { useCallback, useEffect, useRef } from 'react';
import { BackHandler, Platform } from 'react-native';

// Modal sheets own onRequestClose. A floating window sits in the app tree,
// so it must also consume Back before the host navigator changes screens.
export function usePanelBack(
	mode: 'sheet' | 'window',
	selected: boolean,
	onBack: () => void,
	onClose: () => void,
) {
	const nested = useRef<(() => void) | null>(null);
	const registerBackHandler = useCallback((handler: () => void) => {
		nested.current = handler;
		return () => {
			if (nested.current === handler) nested.current = null;
		};
	}, []);
	const back = useCallback(() => {
		if (selected) (nested.current ?? onBack)();
		else onClose();
		return true;
	}, [selected, onBack, onClose]);
	useEffect(() => {
		if (mode !== 'window' || Platform.OS !== 'android') return;
		const subscription = BackHandler.addEventListener(
			'hardwareBackPress',
			back,
		);
		return () => subscription.remove();
	}, [mode, back]);
	return { back, registerBackHandler };
}
