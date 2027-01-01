import { act, fireEvent, render, screen } from '@testing-library/react-native';
import type { DevToolsPanelProps } from '../types';
import { createVisualChecks } from './visual-checks';

const props: DevToolsPanelProps = {
	onBack: jest.fn(),
	onClose: jest.fn(),
	actions: { run: jest.fn() },
	presentationMode: 'sheet',
	onPresentationModeChange: jest.fn(),
};

it('never measures disabled or unknown views, coalesces commits and drops late callbacks', async () => {
	const checks = createVisualChecks({ targets: ['Card'] });
	const off = checks.plugin.install?.();
	let reply = () => {};
	const measureInWindow = jest.fn(
		(callback: (x: number, y: number, w: number, h: number) => void) => {
			reply = () => callback(1, 2, 40, 60);
		},
	);
	const node = { measureInWindow };
	await render(<checks.Overlay />);
	checks.rendered('Card', node);
	expect(checks.isHighlighting()).toBe(false);
	checks.setHighlighting(true);
	expect(checks.isHighlighting()).toBe(true);
	checks.rendered('Other', node);
	expect(measureInWindow).not.toHaveBeenCalled();
	checks.rendered('Card', node);
	checks.rendered('Card', node);
	expect(measureInWindow).toHaveBeenCalledTimes(1);
	await act(() => reply());
	expect(
		screen.getByText('Card · 2', { includeHiddenElements: true }),
	).toBeTruthy();
	await act(() => {
		checks.reset();
		reply();
	});
	expect(
		screen.queryByText('Card · 2', { includeHiddenElements: true }),
	).toBeNull();
	await act(() => off?.());
	expect(checks.isHighlighting()).toBe(false);
	checks.setHighlighting(true);
	checks.rendered('Card', node);
	expect(measureInWindow).toHaveBeenCalledTimes(1);
});

it('refuses remote or oversized reference images without displaying the input', async () => {
	const checks = createVisualChecks({
		targets: [],
		pickReference: async () => ({
			kind: 'file',
			uri: 'https://example.com/private.jpg',
			mimeType: 'image/jpeg',
			width: 100,
			height: 100,
			bytes: 1000,
		}),
	});
	const off = checks.plugin.install?.();
	await render(<checks.plugin.Panel {...props} />);
	await fireEvent.press(screen.getByText('Choose local image'));
	expect(await screen.findByRole('alert')).toBeOnTheScreen();
	expect(screen.queryByText(/private/)).toBeNull();
	await act(() => off?.());
});
