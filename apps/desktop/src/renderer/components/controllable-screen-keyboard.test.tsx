// @vitest-environment jsdom
import { act } from 'react';
import { createRoot } from 'react-dom/client';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { ControllableScreen } from './controllable-screen';

vi.mock('@/state/simulator-stream-runtime', () => ({
	useLiveScreen: () => ({}),
}));

const UDID = 'AAAAAAAA-0000-4000-8000-000000000001';

describe('Simulator keyboard capture', () => {
	const sendSimulatorInput = vi.fn(async () => ({}));
	const host = document.createElement('div');
	let root: ReturnType<typeof createRoot>;
	let button: HTMLButtonElement;

	beforeEach(async () => {
		vi.stubGlobal('IS_REACT_ACT_ENVIRONMENT', true);
		vi.stubGlobal('rnDevtools', { sendSimulatorInput });
		document.body.append(host);
		root = createRoot(host);
		await act(async () => {
			root.render(<ControllableScreen name="Test device" udid={UDID} live />);
		});
		const control = host.querySelector<HTMLButtonElement>(
			'button[aria-pressed]'
		);
		if (!control) throw new Error('Missing keyboard control');
		button = control;
		await act(async () => button.click());
		expect(button.getAttribute('aria-pressed')).toBe('true');
	});

	afterEach(async () => {
		await act(async () => root.unmount());
		host.remove();
		sendSimulatorInput.mockClear();
		vi.restoreAllMocks();
		vi.unstubAllGlobals();
	});

	async function press(target: Element, code: string) {
		const event = new KeyboardEvent('keydown', {
			code,
			bubbles: true,
			cancelable: true,
		});
		await act(async () => {
			target.dispatchEvent(event);
		});
		return event.defaultPrevented;
	}

	it('forwards keys only from the focused control until Escape', async () => {
		expect(document.activeElement).toBe(button);
		expect(await press(button, 'KeyA')).toBe(true);
		expect(sendSimulatorInput).toHaveBeenCalledWith({
			kind: 'key',
			udid: UDID,
			usage: 4,
			modifiers: [],
		});
		expect(await press(button, 'Escape')).toBe(true);
		expect(await press(button, 'KeyB')).toBe(false);
		expect(sendSimulatorInput).toHaveBeenCalledTimes(1);
	});

	it('leaves typing in the desktop search field alone', async () => {
		const search = document.createElement('input');
		search.type = 'search';
		host.append(search);
		await act(async () => search.focus());
		expect(await press(search, 'KeyA')).toBe(false);
		expect(button.getAttribute('aria-pressed')).toBe('false');
		expect(sendSimulatorInput).not.toHaveBeenCalled();
		search.remove();
	});

	it('drops capture when the screen closes and reopens', async () => {
		await act(async () => root.render(null));
		await act(async () => {
			root.render(<ControllableScreen name="Test device" udid={UDID} live />);
		});
		const reopened = host.querySelector('button[aria-pressed]');
		expect(reopened?.getAttribute('aria-pressed')).toBe('false');
		expect(await press(document.body, 'KeyA')).toBe(false);
		expect(sendSimulatorInput).not.toHaveBeenCalled();
	});

	it.each(['blur', 'hidden'])(
		'releases capture on window %s',
		async (reason) => {
			await act(async () => {
				if (reason === 'hidden') {
					vi.spyOn(document, 'hidden', 'get').mockReturnValue(true);
					document.dispatchEvent(new Event('visibilitychange'));
				} else {
					window.dispatchEvent(new Event('blur'));
				}
			});
			expect(button.getAttribute('aria-pressed')).toBe('false');
			expect(await press(button, 'KeyA')).toBe(false);
			expect(sendSimulatorInput).not.toHaveBeenCalled();
		}
	);
});
