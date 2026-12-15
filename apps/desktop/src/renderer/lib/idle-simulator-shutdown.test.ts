import { describe, expect, it } from 'vitest';
import {
	idleShutdownDeviceSummary,
	idleShutdownStatusPill,
} from './idle-simulator-shutdown';

const UDID = '11111111-2222-3333-4444-555555555555';
const MINUTE = 60_000;

describe('idle simulator shutdown presentation helpers', () => {
	it('formats the Settings status pill for enabled and disabled states', () => {
		expect(
			idleShutdownStatusPill({ enabled: true, timeoutMinutes: 30 })
		).toEqual({ label: 'On · 30 min', tone: 'success' });
		expect(
			idleShutdownStatusPill({ enabled: false, timeoutMinutes: 45 })
		).toEqual({ label: 'Off', tone: 'default' });
	});

	it('describes per-device idle protection, countdown, and shutdown states clearly', () => {
		const enabled = { enabled: true, timeoutMinutes: 30 };
		expect(
			idleShutdownDeviceSummary(
				{ enabled: false, timeoutMinutes: 30 },
				undefined,
				true,
				10 * MINUTE
			)
		).toBe('Off');
		expect(
			idleShutdownDeviceSummary(enabled, undefined, false, 10 * MINUTE)
		).toBe('After 30 min when booted');
		expect(
			idleShutdownDeviceSummary(
				enabled,
				{
					udid: UDID,
					lastActivityAt: 0,
					status: 'protected',
					protectionReason: 'lane-metro',
				},
				true,
				10 * MINUTE
			)
		).toBe('Protected · Active lane Metro');
		expect(
			idleShutdownDeviceSummary(
				enabled,
				{
					udid: UDID,
					lastActivityAt: 0,
					status: 'idle',
					idleUntilAt: 30 * MINUTE,
				},
				true,
				12 * MINUTE
			)
		).toBe('Shuts down in 18 min if idle');
		expect(
			idleShutdownDeviceSummary(
				enabled,
				{
					udid: UDID,
					lastActivityAt: 0,
					status: 'idle',
					idleUntilAt: 30 * MINUTE,
					deadHoldPresent: true,
				},
				true,
				31 * MINUTE
			)
		).toBe('Eligible on next sweep · stale hold');
		expect(
			idleShutdownDeviceSummary(
				enabled,
				{
					udid: UDID,
					lastActivityAt: 0,
					status: 'shutting-down',
				},
				true,
				31 * MINUTE
			)
		).toBe('Shutting down for inactivity…');
	});
});
