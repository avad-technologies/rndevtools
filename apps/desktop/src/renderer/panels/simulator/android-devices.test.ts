import { describe, expect, it } from 'vitest';
import type {
	AndroidDevice,
	AndroidLane,
} from '../../../shared/android-protocol';
import { rowKey, rowsFor } from './android-devices';

const device: AndroidDevice = {
	avd: 'Pixel_9',
	serial: 'emulator-6010',
	transportId: '14',
	state: 'running',
};
const lane: AndroidLane = {
	avd: 'Pixel_9',
	serial: 'emulator-6010',
	transportId: '14',
	worktree: '/Users/example/ExampleApp',
	port: 8401,
	metro: 'ready',
};

describe('Android lane transport identity', () => {
	it('attaches a lane to its exact emulator', () => {
		expect(rowsFor({ devices: [device], lanes: [lane], projects: [] })).toEqual(
			[{ ...device, lane }]
		);
	});
	it('leaves an unrelated active transport accessible next to a stale lease', () => {
		const other = {
			...device,
			avd: 'Tablet',
			serial: 'emulator-6012',
			transportId: '21',
		};
		const active = {
			...lane,
			avd: other.avd,
			serial: other.serial,
			transportId: other.transportId,
			port: 8402,
			worktree: '/Users/example/ExampleApp2',
		};
		expect(
			rowsFor({ devices: [other], lanes: [lane, active], projects: [] })
		).toEqual([
			{ ...other, lane: active },
			{ ...device, state: 'disconnected', lane },
		]);
	});
	it.each<AndroidDevice>([
		{ ...device, transportId: '15' },
		{ ...device, serial: 'emulator-6012' },
		{ ...device, avd: 'Pixel_10' },
		{ avd: device.avd, state: 'stopped' },
	])(
		'isolates a replaced device from the previous Metro lease ($avd, $serial, $transportId)',
		(replacement) => {
			const rows = rowsFor({
				devices: [replacement],
				lanes: [lane],
				projects: [],
			});
			expect(rows).toEqual([
				{ ...replacement, conflict: lane },
				{ ...device, state: 'disconnected', lane },
			]);
			expect(rows.map(rowKey)).not.toContain(rowKey(device));
		}
	);
	it('preserves the original transport to stop a disconnected emulator lane', () => {
		expect(rowsFor({ devices: [], lanes: [lane], projects: [] })).toEqual([
			{ ...device, state: 'disconnected', lane },
		]);
	});
});
