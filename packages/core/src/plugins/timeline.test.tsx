import { fireEvent, render, screen } from '@testing-library/react-native';
import { DevtoolsEventStore } from '../core/event-store';
import { createTimelinePlugin } from './timeline';

jest.mock('../components/nav-controls', () => ({ NavIconButton: () => null }));

it('focuses one interaction, filters sources and recovers when request detail expires', async () => {
	const store = new DevtoolsEventStore({ maxEvents: 20, maxBytes: 10000 });
	store.append({ at: 100, source: 'Startup', kind: 'phase', title: 'Ready' });
	store.append({
		at: 200,
		source: 'Action',
		kind: 'local',
		title: 'Save',
		correlationId: 'one',
	});
	store.append({
		at: 300,
		source: 'Network',
		kind: 'request',
		title: 'Failed request',
		level: 'error',
		correlationId: 'one',
		resourceRef: { toolId: 'network', resourceId: 'example' },
	});
	const openResource = jest.fn(() => false);
	const plugin = createTimelinePlugin({
		store,
		openResource,
		initialInteraction: () => 'one',
	});
	await render(
		<plugin.Panel
			actions={{ run: jest.fn() }}
			presentationMode="sheet"
			onPresentationModeChange={jest.fn()}
			onBack={jest.fn()}
			onClose={jest.fn()}
		/>,
	);
	await screen.findByText('Save');
	expect(screen.queryByText('Ready')).toBeNull();
	await fireEvent.press(screen.getByText('Show all'));
	expect(screen.getByText('Ready')).toBeOnTheScreen();
	await fireEvent.press(screen.getByText('Errors'));
	expect(screen.queryByText('Save')).toBeNull();
	await fireEvent.press(screen.getByText('Failed request'));
	expect(openResource).toHaveBeenCalledWith({
		toolId: 'network',
		resourceId: 'example',
	});
	expect(screen.getByText(/Request detail expired/)).toBeOnTheScreen();
	await fireEvent.changeText(screen.getByLabelText('Search events'), 'absent');
	await fireEvent.press(screen.getByText('Clear filters'));
	expect(screen.getByText('Save')).toBeOnTheScreen();
});

it('opens a linked event without changing future direct visits', async () => {
	const store = new DevtoolsEventStore({ maxEvents: 20, maxBytes: 10000 });
	store.append({ at: 100, source: 'Startup', kind: 'phase', title: 'Ready' });
	store.append({
		at: 200,
		source: 'Action',
		kind: 'local',
		title: 'Save',
		correlationId: 'one',
	});
	const { Panel } = createTimelinePlugin({ store });
	const props = {
		actions: { run: jest.fn() },
		presentationMode: 'sheet' as const,
		onPresentationModeChange: jest.fn(),
		onBack: jest.fn(),
		onClose: jest.fn(),
	};
	const linked = await render(<Panel {...props} initialInteractionId="one" />);
	expect(screen.queryByText('Ready')).toBeNull();
	expect(screen.getByText('1 event')).toBeOnTheScreen();
	await linked.unmount();
	await render(<Panel {...props} />);
	expect(screen.getByText('Ready')).toBeOnTheScreen();
	expect(screen.queryByText('Show all')).toBeNull();
});
