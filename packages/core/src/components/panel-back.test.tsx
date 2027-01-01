import { renderHook } from '@testing-library/react-native';
import { BackHandler, Platform } from 'react-native';
import { usePanelBack } from './panel-back';

it('uses nested, panel and host back actions in order and releases Android listeners', async () => {
	const original = Platform.OS;
	Object.defineProperty(Platform, 'OS', {
		configurable: true,
		value: 'android',
	});
	let press: (() => boolean | null | undefined) | undefined;
	const remove = jest.fn();
	const subscribe = jest
		.spyOn(BackHandler, 'addEventListener')
		.mockImplementation((_, callback) => {
			press = () =>
				callback({ type: 'hardwareBackPress', timeStamp: Date.now() });
			return { remove };
		});
	try {
		const close = jest.fn(),
			back = jest.fn(),
			previous = jest.fn(),
			nested = jest.fn();
		const view = await renderHook(
			({ panel, mode }: { panel: boolean; mode: 'window' | 'sheet' }) =>
				usePanelBack(mode, panel, back, close),
			{ initialProps: { panel: true, mode: 'window' as 'window' | 'sheet' } },
		);
		const stale = view.result.current.registerBackHandler(previous);
		const clear = view.result.current.registerBackHandler(nested);
		stale();
		expect(press?.()).toBe(true);
		expect(nested).toHaveBeenCalledTimes(1);
		expect(back).not.toHaveBeenCalled();
		clear();
		expect(press?.()).toBe(true);
		expect(back).toHaveBeenCalledTimes(1);
		await view.rerender({ panel: false, mode: 'window' });
		expect(press?.()).toBe(true);
		expect(close).toHaveBeenCalledTimes(1);
		await view.rerender({ panel: false, mode: 'sheet' });
		expect(remove).toHaveBeenCalledTimes(subscribe.mock.calls.length);
		expect(view.result.current.back()).toBe(true);
		expect(close).toHaveBeenCalledTimes(2);
		await view.unmount();
	} finally {
		subscribe.mockRestore();
		Object.defineProperty(Platform, 'OS', {
			configurable: true,
			value: original,
		});
	}
});
