import {
	buildCurlCommand,
	collapseNetworkEvents,
	createNetworkPlugin,
	detailStatusText,
	matchesNetworkSegment,
	type NetworkEvent,
	networkEventLabel,
	networkStatusPresentation,
	summarizeNetworkEvents,
	summarizeNetworkInsights,
} from './network';

describe('host-owned network observations', () => {
	it('stores only known operations, methods, attempts and outcomes', () => {
		const network = createNetworkPlugin({ operations: ['save', 'sync'] });
		expect(network.observe('save')).toBeUndefined();
		const dispose = network.plugin.install?.();
		const first = network.observe('save', 'post', 1);
		expect(network.getEvents()[0]?.state).toBe('pending');
		expect(first?.finish({ status: 503 })).toBe(true);
		expect(first?.finish({ status: 200 })).toBe(false);
		network.observe('save', 'POST', 2)?.finish({ status: 204 });
		network.observe('sync', 'GET')?.finish({ status: 401 });
		network.observe('private/path', 'PRIVATE')?.finish({ status: 0 });
		network.observe('private/path2', 'PRIVATE')?.finish({});
		network.observe('sync', 'GET')?.finish({ failure: 'cancelled' });
		network.observe('sync', 'GET')?.finish({ failure: 'timeout' });
		const rows = network.getEvents();
		expect(rows).toHaveLength(7);
		expect(rows[0]).toMatchObject({
			status: 503,
			method: 'POST',
			observation: { operation: 'save', attempt: 1 },
		});
		expect(JSON.stringify(rows)).not.toMatch(/private/i);
		expect(
			rows.filter((row) => matchesNetworkSegment(row, 'unknown')),
		).toHaveLength(2);
		expect(
			rows
				.filter((row) => matchesNetworkSegment(row, 'errors'))
				.map((row) => row.status),
		).toEqual([503, 401, undefined]);
		const unknown = rows[3] as NetworkEvent;
		expect(unknown.method).toBe('Unknown');
		expect(networkStatusPresentation(unknown)).toEqual({
			text: 'Unknown',
			tone: 'info',
		});
		expect(detailStatusText(unknown)).toBe('Unknown');
		expect(networkEventLabel(unknown).label).toBe('Other request');
		expect(buildCurlCommand(unknown)).not.toContain('curl');
		expect(collapseNetworkEvents(rows)).toHaveLength(7);
		expect(summarizeNetworkEvents(rows, Date.now())).toContain(
			'3 failed · 2 unknown · 1 cancelled',
		);
		expect(
			summarizeNetworkInsights(rows.slice(0, 5)).some(
				(insight) => insight.id === 'duplicates',
			),
		).toBe(false);
		expect(network.selectRequest(first?.resourceId ?? '')).toBe(true);
		dispose?.();
		expect(network.getEvents()).toHaveLength(0);
	});

	it('respects pause, eviction, clear, disposal and authority changes during a request', () => {
		let owner: string | null = 'a';
		const network = createNetworkPlugin({
			maxEvents: 1,
			captureAuthority: () => owner,
			operations: ['load'],
		});
		const off = network.plugin.install?.();
		const evicted = network.observe('load', 'GET');
		network.pause();
		expect(network.observe('load', 'GET')).toBeUndefined();
		network.resume();
		const cleared = network.observe('load', 'GET');
		expect(evicted?.finish({ status: 503 })).toBe(false);
		expect(network.getEvents()[0]?.state).toBe('pending');
		expect(network.selectRequest(evicted?.resourceId ?? '')).toBe(false);
		network.clear();
		expect(cleared?.finish({ status: 200 })).toBe(false);
		expect(network.getEvents()).toEqual([]);
		const revoked = network.observe('load', 'GET');
		owner = 'b';
		network.observe('load', 'GET')?.finish({ status: 204 });
		expect(revoked?.finish({ status: 503 })).toBe(false);
		expect(network.getEvents().map((event) => event.status)).toEqual([204]);
		owner = null;
		expect(network.observe('load')).toBeUndefined();
		expect(network.getEvents()).toEqual([]);
		off?.();
	});

	it('does not invent methods or consume opaque bodies and omits free-form exceptions on request', async () => {
		const network = createNetworkPlugin({ errorMode: 'category' });
		const dispose = network.plugin.install?.();
		const clone = jest.fn();
		const response = { status: 503, clone } as unknown as Response;
		const request = { method: 'POST', body: 'must stay private' };
		expect(
			await network.instrumentFetch(async () => response)(
				'https://example.com',
				request,
			),
		).toBe(response);
		expect(network.getEvents()[0]).toMatchObject({
			method: 'Unknown',
			status: undefined,
		});
		expect(clone).not.toHaveBeenCalled();
		const error = Object.assign(new Error('must stay private'), {
			name: 'AbortError',
		});
		await expect(
			network.instrumentFetch(async () => {
				throw error;
			})('https://example.com'),
		).rejects.toBe(error);
		expect(network.getEvents()[1]).toMatchObject({
			state: 'aborted',
			error: 'Cancelled',
		});
		expect(JSON.stringify(network.getEvents())).not.toContain('private');
		dispose?.();
	});
});
