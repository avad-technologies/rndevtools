import { describe, expect, it } from 'vitest';
import { createDemoDevice } from '../shared/demo-data';
import {
	createDesktopStateParser,
	createEmptyDeviceTools,
	DESKTOP_PROTOCOL_VERSION,
	type DesktopState,
	desktopInterestSchema,
	deviceSessionSchema,
} from '../shared/protocol';
import { DesktopStream, projectDesktopState } from './desktop-stream';

function fixture(): DesktopState {
	const devices = ['alpha', 'bravo'].map((id) => {
		const d = createDemoDevice();
		d.info.id = id;
		return d;
	});
	return {
		devices,
		protocolVersion: DESKTOP_PROTOCOL_VERSION,
		diagnostics: [],
		broker: {
			status: 'listening',
			host: '127.0.0.1',
			access: 'loopback',
			port: 47931,
			urls: [],
		},
	};
}
describe('per-window desktop telemetry', () => {
	it('recovers independently across gaps, summary switches, traffic interest and reconnects', () => {
		const state = fixture();
		const parse = createDesktopStateParser();
		const read = (id: string | null, rev: number, includeTraffic = false) => {
			const result = parse(
				projectDesktopState(
					state,
					{ deviceId: id, includeTraffic },
					rev,
					createEmptyDeviceTools()
				)
			);
			if (!result.success) throw result.error;
			return result.data.devices.map((d) => d.tools);
		};
		expect(read('alpha', 1)[1]?.network).toEqual([]);
		const traffic = read('alpha', 2, true)[1];
		expect(traffic?.network.length).toBeGreaterThan(0);
		expect(traffic?.network[0]).not.toHaveProperty('requestHeaders');
		expect(traffic?.console).toEqual([]);
		const next = read('bravo', 7);
		expect(next[0]?.console).toEqual([]);
		expect(next[1]?.console.length).toBeGreaterThan(0);
		const bravo = state.devices[1];
		if (!bravo) throw Error('fixture');
		bravo.connectedAt++;
		bravo.tools = createEmptyDeviceTools();
		expect(read('bravo', 8)[1]?.console).toEqual([]);
		expect(read(null, 9)[0]?.console).toEqual([]);
	});
	it('keeps independent revisions and reports only numeric sample metadata', () => {
		const state = fixture();
		const a = new DesktopStream(
			{ deviceId: 'alpha', includeTraffic: false },
			createEmptyDeviceTools()
		);
		const b = new DesktopStream(
			{ deviceId: 'bravo', includeTraffic: false },
			createEmptyDeviceTools()
		);
		const seen: DesktopState[] = [];
		const send = (frame: DesktopState) => seen.push(frame);
		a.send(state, send);
		a.send(state, send);
		b.send(state, send);
		expect(seen.map((f) => f.stream?.revision)).toEqual([1, 2, 1]);
		expect(seen[1]?.stream?.bytes).toBeGreaterThan(0);
		expect(seen[1]?.stream?.sendMs).toBeGreaterThanOrEqual(0);
		expect(seen[2]?.devices[0]?.tools.network).toEqual([]);
		expect(state.devices[0]?.tools.network.length).toBeGreaterThan(0);
		expect(
			desktopInterestSchema.safeParse({ ...a.interest, path: '/file' }).success
		).toBe(false);
	});
	it('accepts versioned display hints and refuses external icons and unknown versions', () => {
		const d = createDemoDevice();
		for (const display of [
			{ version: 1, icon: 'https://example.invalid' },
			{ version: 2, shortName: 'Other' },
		]) {
			expect(
				deviceSessionSchema.safeParse({ ...d, info: { ...d.info, display } })
					.success
			).toBe(false);
		}
		expect(
			deviceSessionSchema.safeParse({
				...d,
				info: {
					...d.info,
					display: {
						version: 1,
						shortName: 'Example',
						environment: 'Local',
						icon: 'globe',
					},
				},
			}).success
		).toBe(true);
	});
});
