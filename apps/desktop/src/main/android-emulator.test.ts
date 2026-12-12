import {
	mkdir,
	mkdtemp,
	readFile,
	realpath,
	rm,
	writeFile,
} from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type { AndroidDevice } from '../shared/android-protocol';
import { laneDevClientLaunchUrl } from '../shared/lane-protocol';
import { AndroidEmulator } from './android-emulator';
import { metroSupervisor } from './lane-metro';

const device: AndroidDevice = {
	avd: 'ExamplePixel',
	serial: 'emulator-5554',
	transportId: '12',
	state: 'running',
};
const status =
	'emulator-5554 device product:sdk_gphone64_arm64 model:Example transport_id:12\n';
const packageName = 'com.example.app';
const url = laneDevClientLaunchUrl('example-app', 8401, '10.0.2.2');
let dir: string;
let provider: AndroidEmulator;

// Real subprocess boundaries, with no ADB daemon, SDK or live devices involved.
// Keep paths with spaces so shell-string execution fails the tests.
const program = [
	'#!/bin/sh',
	'set -eu',
	'cd "$ANDROID_HOME"',
	'if env | grep -qE "^(ANDROID_SERIAL|ADB_SERVER_SOCKET|CODEX_THREAD_ID)="; then exit 41; fi',
	'printf "%s\\n" "$*" >> calls',
	'case "$*" in',
	'  -list-avds) printf "ExamplePixel\\nExampleTablet\\n---\\n" ;;',
	'  "-avd ExampleTablet -port 5558") echo "emulator-5558 device transport_id:16" >> devices; exec sleep 2 ;;',
	'  "devices -l") echo "List of devices attached"; cat devices ;;',
	'  "-s emulator-5554 emu avd name") if test -f replacement; then cp replacement devices; fi; printf "ExamplePixel\\r\\nOK\\r\\n" ;;',
	'  "-s emulator-5556 emu avd name") echo ExamplePixel ;;',
	'  "-s emulator-5558 emu avd name") echo ExampleTablet ;;',
	'  "-s emulator-5554 emu kill") : > devices; echo OK ;;',
	'  "-t 12 shell getprop sys.boot_completed"|"-t 16 shell getprop sys.boot_completed") echo 1 ;;',
	'  "-t 13 shell getprop sys.boot_completed") echo 0 ;;',
	'  "-t 12 shell pm list packages "*) echo package:com.example.app ;;',
	'  "-t 12 exec-out screencap -p") cat screen ;;',
	'  "-t 12 shell input "*) ;;',
	'  "-t 12 install -r "*)',
	'    if test -f reject; then echo "Failure [INSTALL_FAILED_UPDATE_INCOMPATIBLE: private details]" >&2; exit 1; fi',
	'    test "$#" -eq 5 && test -f "$5" && echo Success ;;',
	'  "-t 12 shell am start "*) cat result ;;',
	'  *) exit 42 ;;',
	'esac',
].join('\n');

function file(name: string) {
	return path.join(dir, name);
}

async function calls() {
	return readFile(file('calls'), 'utf8');
}

beforeEach(async () => {
	dir = await realpath(await mkdtemp(path.join(tmpdir(), 'android test sdk-')));
	vi.stubEnv('RNDEVTOOLS_ANDROID_SDK', dir);
	vi.stubEnv('ADB_SERVER_SOCKET', 'tcp:192.0.2.1:5037');
	vi.stubEnv('ANDROID_SERIAL', 'physical');
	vi.stubEnv('CODEX_THREAD_ID', 'test-session');
	for (const binary of ['platform-tools/adb', 'emulator/emulator']) {
		await mkdir(path.dirname(file(binary)));
		await writeFile(file(binary), program, { mode: 0o700 });
	}
	await writeFile(file('devices'), status);
	await writeFile(file('calls'), '');
	await writeFile(file('result'), 'Starting: Intent\nStatus: ok\nComplete\n');
	// screencap uses the current orientation, in this case landscape 800x400.
	const png = Buffer.alloc(64);
	Buffer.from('89504e470d0a1a0a0000000d49484452', 'hex').copy(png);
	png.writeUInt32BE(800, 16);
	png.writeUInt32BE(400, 20);
	png.write('IEND', 56);
	await writeFile(file('screen'), png);
	provider = new AndroidEmulator();
});

afterEach(async () => {
	vi.restoreAllMocks();
	vi.unstubAllEnvs();
	await rm(dir, { recursive: true, force: true });
});

describe('Android emulator inventory', () => {
	it('reports absent SDK tools without falling through to another installation', async () => {
		await rm(file('platform-tools/adb'));
		await expect(provider.list()).rejects.toThrow(/Platform-Tools/);
	});
	it('uses ANDROID_HOME when there is no explicit SDK override', async () => {
		vi.stubEnv('ANDROID_HOME', dir);
		vi.stubEnv('RNDEVTOOLS_ANDROID_SDK', undefined);
		await expect(provider.list()).resolves.toContainEqual(device);
	});
	it('keys instances of one AVD by serial, hides physical devices and reports stopped AVDs', async () => {
		await writeFile(
			file('devices'),
			[
				status,
				'physical device usb:1 transport_id:8',
				'192.0.2.1:5555 device transport_id:9',
				'emulator-5560 device usb:2 transport_id:10',
				'emulator-5556 device transport_id:13',
			].join('\n')
		);
		expect(await provider.list()).toEqual([
			device,
			{
				...device,
				serial: 'emulator-5556',
				transportId: '13',
				state: 'booting',
			},
			{ avd: 'ExampleTablet', state: 'stopped' },
		]);
		expect(await calls()).not.toMatch(/physical|5560|192\.0\.2\.1/);
	});
	it('refuses to touch emulators without a unique transport', async () => {
		await writeFile(
			file('devices'),
			`${status}emulator-5556 device transport_id:12\n`
		);
		await expect(provider.list()).rejects.toThrow(/duplicate/);
		await writeFile(file('devices'), 'emulator-5554 device product:sdk\n');
		await expect(provider.list()).rejects.toThrow(/transport/);
	});
	it('boots the selected stopped AVD on a free pair and waits for Android startup', async () => {
		vi.spyOn(metroSupervisor, 'isPortFree').mockImplementation(
			async (port) => port !== 5557
		);
		const first = provider.boot('ExampleTablet');
		await expect(provider.boot('ExampleTablet')).rejects.toThrow(
			/already starting/
		);
		await expect(first).resolves.toMatchObject({
			avd: 'ExampleTablet',
			serial: 'emulator-5558',
			state: 'running',
			transportId: '16',
		});
		expect(await calls()).toContain('-avd ExampleTablet -port 5558');
	});
	it('keeps an identified device visible when a boot probe temporarily fails', async () => {
		await writeFile(file('devices'), 'emulator-5554 device transport_id:24\n');
		await expect(provider.list()).resolves.toContainEqual({
			...device,
			transportId: '24',
			state: 'offline',
		});
	});
	it('never boots an active or unknown AVD', async () => {
		await expect(provider.boot('ExamplePixel')).rejects.toThrow(/stopped/);
		await expect(provider.boot('Missing')).rejects.toThrow(/stopped/);
		await expect(provider.boot('-wipe-data')).rejects.toThrow(/Invalid/);
		expect(await calls()).not.toContain('-avd ');
	});
	it('refuses to start when every emulator port pair is occupied', async () => {
		vi.spyOn(metroSupervisor, 'isPortFree').mockResolvedValue(false);
		await expect(provider.boot('ExampleTablet')).rejects.toThrow(/port pair/);
		expect(await calls()).not.toContain('-avd ');
	});
	it('does not presume an AVD stopped when a connected console cannot answer', async () => {
		await writeFile(
			file('devices'),
			`${status}emulator-5560 offline transport_id:13\n`
		);
		expect(await provider.list()).toEqual([device]);
		await expect(provider.boot('ExampleTablet')).rejects.toThrow(/unavailable/);
		expect(await calls()).not.toContain('-avd ');
	});
});

describe('Android emulator targeting', () => {
	it('refuses missing transport IDs, reused ports, changed names and physical devices', async () => {
		for (const stale of [
			{ ...device, transportId: '9' },
			{ avd: device.avd, serial: device.serial ?? '', state: device.state },
			{ ...device, avd: 'Other' },
			{ ...device, serial: 'physical' },
		]) {
			await expect(provider.input(stale, { kind: 'back' })).rejects.toThrow(
				/disconnected/
			);
		}
		expect(await calls()).not.toContain('shell input');
	});
	it('rechecks the transport after the console probe before shutting down a device', async () => {
		await writeFile(
			file('replacement'),
			status.replace('transport_id:12', 'transport_id:90')
		);
		await expect(provider.shutdown(device)).rejects.toThrow(/reconnected/);
		expect(await calls()).not.toContain('emu kill');
	});
	it('issues the console shutdown only for the selected AVD', async () => {
		await provider.shutdown(device);
		expect(await calls()).toContain('-s emulator-5554 emu kill');
	});
	it('uses exact package matching and pins the complete Expo link to that app', async () => {
		expect(await provider.installed(device, packageName)).toBe(true);
		expect(await provider.installed(device, 'com.example')).toBe(false);
		await provider.launch(device, packageName, url, true);
		expect(await calls()).toContain(
			`-t 12 shell am start -W -S -a android.intent.action.VIEW -d '${url}' -p com.example.app`
		);
	});
	it('rejects shell syntax, malformed identifiers and unexpected Metro addresses before invoking ADB', async () => {
		await expect(
			provider.launch(device, 'com.example;reboot', url, false)
		).rejects.toThrow(/package/);
		for (const link of [
			`${url}&payload='`,
			`${url};reboot`,
			url.replace('10.0.2.2', '127.0.0.1'),
			url.replace('8401', '90000'),
		]) {
			await expect(
				provider.launch(device, packageName, link, false)
			).rejects.toThrow(/URL/);
		}
		expect(await calls()).toBe('');
	});
	it('detects non-launches even when am start exits successfully', async () => {
		await writeFile(file('result'), 'Error: Activity not found\n');
		await expect(
			provider.launch(device, packageName, url, false)
		).rejects.toThrow(/development client/);
	});
	it('keeps a slow launch unconfirmed without sending another start or restart', async () => {
		await writeFile(file('result'), 'Starting: Intent\nStatus: timeout\n');
		await expect(
			provider.launch(device, packageName, url, true)
		).rejects.toThrow(/lane is still reserved/);
		expect((await calls()).match(/shell am start/g)).toHaveLength(1);
	});
	it('installs a regular APK as one argument and bounds error details', async () => {
		const apk = file('Example App.apk');
		await expect(provider.install(device, apk)).rejects.toThrow(/missing/);
		await writeFile(apk, 'APK');
		await provider.install(device, apk);
		expect(await calls()).toContain(`-t 12 install -r ${apk}`);
		await writeFile(file('reject'), '');
		await expect(provider.install(device, apk)).rejects.toThrow(
			/^Android rejected this APK \(INSTALL_FAILED_UPDATE_INCOMPATIBLE\)\.$/
		);
	});
	it('returns binary PNGs and scales normalized taps and swipes to visible pixels', async () => {
		expect(await provider.screenshot(device)).toEqual(
			await readFile(file('screen'))
		);
		await provider.input(device, { kind: 'tap', x: 1, y: 0 });
		await provider.input(device, {
			kind: 'swipe',
			fromX: 0,
			fromY: 0.5,
			toX: 0.5,
			toY: 1,
			durationMs: 300,
		});
		await provider.input(device, { kind: 'home' });
		await provider.input(device, { kind: 'back' });
		const log = await calls();
		expect(log).toContain('-t 12 shell input tap 799 0');
		expect(log).toContain('-t 12 shell input swipe 0 200 400 399 300');
		expect(log).toContain('-t 12 shell input keyevent KEYCODE_HOME');
		expect(log).toContain('-t 12 shell input keyevent KEYCODE_BACK');
	});
	it('refuses invalid coordinates or damaged frame data without sending input', async () => {
		await expect(
			provider.input(device, { kind: 'tap', x: Number.NaN, y: 1 })
		).rejects.toThrow(/coordinates/);
		await writeFile(file('screen'), 'invalid');
		await expect(
			provider.input(device, { kind: 'tap', x: 0.5, y: 0.5 })
		).rejects.toThrow(/PNG/);
		expect(await calls()).not.toContain('shell input');
	});
	it('bounds both encoded and decoded screenshot sizes', async () => {
		const png = await readFile(file('screen'));
		png.writeUInt32BE(8192, 16);
		png.writeUInt32BE(8192, 20);
		await writeFile(file('screen'), png);
		await expect(provider.screenshot(device)).rejects.toThrow(/dimensions/);
		await writeFile(file('screen'), Buffer.alloc(8 * 1024 * 1024 + 1));
		await expect(provider.screenshot(device)).rejects.toThrow(/size limit/);
	});
});
