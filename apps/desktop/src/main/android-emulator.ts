import { execFile, spawn } from 'node:child_process';
import { constants } from 'node:fs';
import { access, realpath, stat } from 'node:fs/promises';
import { homedir } from 'node:os';
import path from 'node:path';
import { setTimeout as delay } from 'node:timers/promises';
import { promisify } from 'node:util';
import {
	type AndroidDevice,
	type AndroidInput,
	androidAvdSchema,
	androidPackageSchema,
	androidPathSchema,
	androidSerialSchema,
	androidTransportSchema,
} from '../shared/android-protocol';
import {
	laneDevClientLaunchUrl,
	laneSchemeSchema,
} from '../shared/lane-protocol';
import { metroSupervisor } from './lane-metro';

export interface AndroidEmulatorPort {
	list(): Promise<AndroidDevice[]>;
	boot(avd: string): Promise<AndroidDevice>;
	shutdown(device: AndroidDevice): Promise<void>;
	installed(device: AndroidDevice, packageName: string): Promise<boolean>;
	launch(
		device: AndroidDevice,
		packageName: string,
		url: string,
		restart: boolean
	): Promise<void>;
	install(device: AndroidDevice, apkPath: string): Promise<void>;
	input(device: AndroidDevice, input: AndroidInput): Promise<void>;
	screenshot(device: AndroidDevice): Promise<Buffer>;
}

const PNG = Buffer.from('89504e470d0a1a0a0000000d49484452', 'hex');
const MAX_PNG_BYTES = 8 * 1024 * 1024;
const MAX_TEXT_BYTES = 64 * 1024;
const COMMAND_MS = 4_000;
// am start -W waits for Activity Manager during cold boot. Two parallel
// emulators can take longer than 30s even after accepting the intent.
const LAUNCH_MS = 65_000;
const UNCONFIRMED_LAUNCH =
	'Android has not confirmed the launch. The lane is still reserved. Check the emulator screen before retrying Launch.';
const exec = promisify(execFile);

type SDK = { adb: string; emulator: string; env: NodeJS.ProcessEnv };
type Transport = { serial: string; transportId: string; online: boolean };

async function findSDK(): Promise<SDK> {
	const override = process.env.RNDEVTOOLS_ANDROID_SDK;
	const roots = override
		? [override]
		: [
				process.env.ANDROID_HOME,
				process.env.ANDROID_SDK_ROOT,
				path.join(homedir(), 'Library/Android/sdk'),
				path.join(homedir(), 'Android/Sdk'),
			];
	for (const root of roots) {
		if (!root || !path.isAbsolute(root)) continue;
		const adb = path.join(root, 'platform-tools/adb');
		const emulator = path.join(root, 'emulator/emulator');
		try {
			await Promise.all(
				[adb, emulator].map(async (file) => {
					await access(file, constants.X_OK);
					if (!(await stat(file)).isFile())
						throw new Error('Invalid SDK executable');
				})
			);
		} catch {
			continue;
		}
		// No inherited serial, remote ADB server, shell options or agent credentials.
		const env: NodeJS.ProcessEnv = {
			ANDROID_HOME: root,
			ANDROID_SDK_ROOT: root,
			PATH: `${path.dirname(adb)}:/usr/bin:/bin:/usr/sbin:/sbin`,
			LC_ALL: 'C',
			HOME: homedir(),
		};
		for (const key of [
			'TMPDIR',
			'USER',
			'LOGNAME',
			'ANDROID_USER_HOME',
			'ANDROID_AVD_HOME',
			'ANDROID_EMULATOR_HOME',
		]) {
			if (process.env[key]) env[key] = process.env[key];
		}
		return { adb, emulator, env };
	}
	throw new Error(
		'Install Android Emulator and Android SDK Platform-Tools in Android Studio, or set ANDROID_HOME to your SDK and reopen RN Devtools.'
	);
}

async function run(
	sdk: SDK,
	tool: 'adb' | 'emulator',
	args: string[],
	timeout = COMMAND_MS,
	maxBuffer = MAX_TEXT_BYTES
): Promise<Buffer> {
	try {
		const { stdout } = await exec(sdk[tool], args, {
			encoding: 'buffer',
			timeout,
			maxBuffer,
			env: sdk.env,
			cwd: path.dirname(sdk[tool]),
			killSignal: 'SIGKILL',
		});
		return stdout;
	} catch (error) {
		// Never return raw command lines, APK paths, process output or PNG bytes.
		const failure = error as {
			killed?: boolean;
			code?: unknown;
			stderr?: Buffer;
		};
		if (failure.code === 'ERR_CHILD_PROCESS_STDIO_MAXBUFFER')
			throw new Error('Android command output exceeded its size limit.');
		if (failure.killed)
			throw new Error(
				args[3] === 'am' && args[4] === 'start'
					? UNCONFIRMED_LAUNCH
					: 'Android command timed out. Check the emulator and try again.'
			);
		const reason = failure.stderr
			?.toString()
			.match(/\bINSTALL_(?:FAILED|PARSE_FAILED)_[A-Z0-9_]{1,96}\b/)?.[0];
		if (reason) throw new Error(`Android rejected this APK (${reason}).`);
		throw new Error(
			tool === 'adb'
				? 'ADB could not complete the command. Refresh Android devices and check the emulator.'
				: 'Could not list virtual devices. Check Android Studio Device Manager.'
		);
	}
}

async function transports(sdk: SDK): Promise<Transport[]> {
	const listing = await run(sdk, 'adb', ['devices', '-l']);
	const result: Transport[] = [];
	for (const row of listing.toString().split(/\r?\n/)) {
		const [serial, status, ...details] = row.trim().split(/\s+/);
		if (
			!serial ||
			!androidSerialSchema.safeParse(serial).success ||
			details.some((field) => field.startsWith('usb:'))
		)
			continue;
		const transportId = details
			.find((field) => field.startsWith('transport_id:'))
			?.slice('transport_id:'.length);
		if (!transportId || !androidTransportSchema.safeParse(transportId).success)
			throw new Error(
				'ADB did not identify an emulator transport. Update Android SDK Platform-Tools.'
			);
		if (
			result.some((t) => t.serial === serial || t.transportId === transportId)
		)
			throw new Error(
				'ADB reported duplicate emulator identifiers. Refresh Android devices.'
			);
		result.push({ serial, transportId, online: status === 'device' });
	}
	if (result.length > 64)
		throw new Error('Too many Android emulators are connected.');
	return result;
}

async function readName(sdk: SDK, serial: string): Promise<string> {
	// The "emu" subcommand uses the local emulator console. It requires -s,
	// not -t, and must never be allowed to default to the first emulator.
	const text = (await run(sdk, 'adb', ['-s', serial, 'emu', 'avd', 'name']))
		.toString()
		.trim();
	const name = text.split(/\r?\n/)[0];
	if (!name || !androidAvdSchema.safeParse(name).success || name === 'OK')
		throw new Error('Emulator did not report a valid AVD name.');
	return name;
}

async function inspect(sdk: SDK, target: Transport): Promise<AndroidDevice> {
	const avd = await readName(sdk, target.serial);
	// Keep an identified AVD visible if Android is temporarily too busy
	// to answer getprop. A stale or offline transport never enables input.
	const booted = target.online
		? await run(sdk, 'adb', [
				'-t',
				target.transportId,
				'shell',
				'getprop',
				'sys.boot_completed',
			]).catch(() => undefined)
		: undefined;
	return {
		avd,
		serial: target.serial,
		transportId: target.transportId,
		state: !booted
			? 'offline'
			: booted.toString().trim() === '1'
				? 'running'
				: 'booting',
	};
}

async function devices(sdk: SDK, forBoot = false): Promise<AndroidDevice[]> {
	const [avds, connected] = await Promise.all([
		run(sdk, 'emulator', ['-list-avds']),
		transports(sdk),
	]);
	const names = new Set(
		avds
			.toString()
			.split(/\r?\n/)
			.map((line) => line.trim())
			.filter((name) => androidAvdSchema.safeParse(name).success)
	);
	const entries = await Promise.all(
		connected.map((target) => inspect(sdk, target).catch(() => null))
	);
	const output = entries.filter((entry) => entry !== null);
	// A booting console may not yet answer. Keep other lanes usable, but
	// never advertise stopped AVDs until every live one can be ruled out.
	if (entries.length !== output.length) {
		if (forBoot || !output.length) {
			throw new Error(
				'An Android emulator is starting or unavailable. Wait for it to finish booting and refresh.'
			);
		}
		return output;
	}
	for (const entry of output) names.delete(entry.avd);
	for (const avd of names) output.push({ avd, state: 'stopped' });
	if (output.length > 256)
		throw new Error('Too many virtual devices in Android Device Manager.');
	return output;
}

function requirePackage(name: string): void {
	if (!androidPackageSchema.safeParse(name).success)
		throw new Error('Invalid Android package name.');
}

function coordinate(value: number, extent: number): string {
	if (!Number.isFinite(value) || value < 0 || value > 1)
		throw new Error('Tap and swipe coordinates must be between 0 and 1.');
	return String(Math.round(value * (extent - 1)));
}

async function frame(sdk: SDK, transportId: string): Promise<Buffer> {
	const image = await run(
		sdk,
		'adb',
		['-t', transportId, 'exec-out', 'screencap', '-p'],
		10_000,
		MAX_PNG_BYTES
	);
	if (
		image.length < 45 ||
		!image.subarray(0, 16).equals(PNG) ||
		image.toString('ascii', image.length - 8, image.length - 4) !== 'IEND'
	)
		throw new Error('The emulator did not return a complete PNG screenshot.');
	const width = image.readUInt32BE(16);
	const height = image.readUInt32BE(20);
	if (
		width < 1 ||
		height < 1 ||
		width > 8192 ||
		height > 8192 ||
		width * height > 20_000_000
	)
		throw new Error('Unsupported emulator display dimensions.');
	return image;
}

async function verify(sdk: SDK, device: AndroidDevice): Promise<Transport> {
	const target = (await transports(sdk)).find(
		(candidate) =>
			candidate.serial === device.serial &&
			candidate.transportId === device.transportId
	);
	if (
		!target?.online ||
		device.state !== 'running' ||
		(await readName(sdk, target.serial)) !== device.avd
	)
		throw new Error(
			'The emulator changed or disconnected. Refresh Android devices and select the running AVD again.'
		);
	return target;
}

function start(sdk: SDK, avd: string, port: number): Promise<() => boolean> {
	return new Promise((resolve, reject) => {
		const child = spawn(sdk.emulator, ['-avd', avd, '-port', String(port)], {
			cwd: path.dirname(sdk.emulator),
			detached: true,
			env: sdk.env,
			stdio: 'ignore',
		});
		child.on('error', () =>
			reject(
				new Error(
					'Could not start Android Emulator. Check the SDK installation.'
				)
			)
		);
		child.once('spawn', () => {
			child.unref();
			resolve(() => child.exitCode === null && child.signalCode === null);
		});
	});
}

export class AndroidEmulator implements AndroidEmulatorPort {
	readonly #pendingBoots = new Map<string, number | undefined>();

	async list(): Promise<AndroidDevice[]> {
		return devices(await findSDK());
	}

	async boot(avd: string): Promise<AndroidDevice> {
		if (!androidAvdSchema.safeParse(avd).success)
			throw new Error('Invalid Android virtual device name.');
		if (this.#pendingBoots.has(avd))
			throw new Error('This Android virtual device is already starting.');
		this.#pendingBoots.set(avd, undefined);
		try {
			return await this.#boot(avd);
		} finally {
			this.#pendingBoots.delete(avd);
		}
	}

	async #boot(avd: string): Promise<AndroidDevice> {
		const deadline = Date.now() + 104_000;
		const sdk = await findSDK();
		const current = await devices(sdk, true);
		if (!current.some((item) => item.avd === avd && item.state === 'stopped'))
			throw new Error(
				'Select a stopped Android virtual device in Device Manager.'
			);
		// Emulator uses the even port for its console and the next for ADB.
		// Know the exact serial before spawning and never adopt another boot.
		for (let port = 5554; port <= 5584; port += 2) {
			const serial = `emulator-${port}`;
			if (
				current.some((item) => item.serial === serial) ||
				!(await metroSupervisor.isPortFree(port)) ||
				!(await metroSupervisor.isPortFree(port + 1)) ||
				Array.from(this.#pendingBoots.values()).includes(port)
			)
				continue;
			this.#pendingBoots.set(avd, port);
			const alive = await start(sdk, avd, port);
			while (Date.now() < deadline) {
				if (!alive())
					throw new Error(
						'Android Emulator exited during boot. Check the AVD in Android Studio Device Manager.'
					);
				await delay(800);
				// Recheck discovery on the next tick, never repeat the boot itself.
				const target = (await transports(sdk).catch(() => [])).find(
					(t) => t.serial === serial
				);
				if (!target?.online) continue;
				const device = await inspect(sdk, target).catch(() => undefined);
				if (device?.state === 'running' && device.avd === avd && alive())
					return device;
			}
			throw new Error(
				'The emulator is still starting. Refresh Android devices before retrying.'
			);
		}
		throw new Error(
			'No free Android emulator port pair. Shut down an unused AVD before retrying.'
		);
	}

	async shutdown(device: AndroidDevice): Promise<void> {
		const sdk = await findSDK();
		const target = await verify(sdk, device);
		// Console commands cannot be pinned to a transport. Recheck the
		// serial after the console name probe and refuse any replacement.
		if (
			!(await transports(sdk)).some(
				(t) =>
					t.serial === target.serial &&
					t.transportId === target.transportId &&
					t.online
			)
		)
			throw new Error(
				'The emulator reconnected. Refresh Android devices before shutdown.'
			);
		await run(sdk, 'adb', ['-s', target.serial, 'emu', 'kill']);
		// Do not report success or release the lane until this transport is
		// gone. A new instance on the same port must not receive another kill.
		const deadline = Date.now() + 12_000;
		do {
			await delay(300);
			const current = await transports(sdk);
			if (
				!current.some(
					(t) =>
						t.serial === target.serial && t.transportId === target.transportId
				)
			)
				return;
		} while (Date.now() < deadline);
		throw new Error(
			'Android Emulator has not finished shutting down. Refresh to check its status.'
		);
	}

	async installed(
		device: AndroidDevice,
		packageName: string
	): Promise<boolean> {
		requirePackage(packageName);
		const sdk = await findSDK();
		const { transportId } = await verify(sdk, device);
		const list = await run(
			sdk,
			'adb',
			['-t', transportId, 'shell', 'pm', 'list', 'packages', packageName],
			10_000
		);
		return list.toString().split(/\r?\n/).includes(`package:${packageName}`);
	}

	async launch(
		device: AndroidDevice,
		packageName: string,
		url: string,
		restart: boolean
	): Promise<void> {
		requirePackage(packageName);
		const scheme = laneSchemeSchema.safeParse(url.split(':', 1)[0]);
		const port = Number(url.match(/%3A([0-9]{1,5})&/)?.[1]);
		if (
			!scheme.success ||
			!(port > 0 && port <= 65535) ||
			url !== laneDevClientLaunchUrl(scheme.data, port, '10.0.2.2')
		)
			throw new Error('Invalid Android development client URL.');
		const sdk = await findSDK();
		const { transportId } = await verify(sdk, device);
		// adb shell joins argv for the remote shell. Only the validated Expo
		// URL needs quoting (its query string contains ampersands).
		const status = (
			await run(
				sdk,
				'adb',
				[
					'-t',
					transportId,
					'shell',
					'am',
					'start',
					'-W',
					...(restart ? ['-S'] : []),
					'-a',
					'android.intent.action.VIEW',
					'-d',
					`'${url}'`,
					'-p',
					packageName,
				],
				LAUNCH_MS
			)
		).toString();
		if (/^Status: timeout\s*$/m.test(status))
			throw new Error(UNCONFIRMED_LAUNCH);
		if (!/^Status: ok\s*$/m.test(status) || /^Error:/m.test(status))
			throw new Error(
				'Android could not open the development client. Check the installed APK, package and scheme.'
			);
	}

	async install(device: AndroidDevice, apkPath: string): Promise<void> {
		if (
			!androidPathSchema.safeParse(apkPath).success ||
			!apkPath.toLowerCase().endsWith('.apk')
		)
			throw new Error('Choose a local APK file.');
		const apk = await realpath(apkPath).catch(() => null);
		if (
			!apk?.toLowerCase().endsWith('.apk') ||
			!(await stat(apk).catch(() => null))?.isFile()
		)
			throw new Error('The Android APK is missing or unreadable.');
		const sdk = await findSDK();
		const { transportId } = await verify(sdk, device);
		const status = await run(
			sdk,
			'adb',
			['-t', transportId, 'install', '-r', apk],
			90_000
		);
		if (!/^Success\s*$/m.test(status.toString()))
			throw new Error('Android did not confirm APK installation.');
	}

	async input(device: AndroidDevice, input: AndroidInput): Promise<void> {
		const sdk = await findSDK();
		const { transportId } = await verify(sdk, device);
		const args = ['-t', transportId, 'shell', 'input'];
		if (input.kind === 'back' || input.kind === 'home') {
			await run(sdk, 'adb', [
				...args,
				'keyevent',
				input.kind === 'back' ? 'KEYCODE_BACK' : 'KEYCODE_HOME',
			]);
			return;
		}
		// screencap matches the image the user clicked after rotation or
		// resolution changes. wm size reports the natural display orientation.
		const png = await frame(sdk, transportId);
		const x = (ratio: number) => coordinate(ratio, png.readUInt32BE(16));
		const y = (ratio: number) => coordinate(ratio, png.readUInt32BE(20));
		if (input.kind === 'tap') {
			await run(sdk, 'adb', [...args, 'tap', x(input.x), y(input.y)]);
		} else if (
			input.kind === 'swipe' &&
			Number.isInteger(input.durationMs) &&
			input.durationMs >= 50 &&
			input.durationMs <= 5_000
		) {
			await run(
				sdk,
				'adb',
				[
					...args,
					'swipe',
					x(input.fromX),
					y(input.fromY),
					x(input.toX),
					y(input.toY),
					String(input.durationMs),
				],
				input.durationMs + COMMAND_MS
			);
		} else throw new Error('Invalid Android input.');
	}

	async screenshot(device: AndroidDevice): Promise<Buffer> {
		const sdk = await findSDK();
		const { transportId } = await verify(sdk, device);
		return frame(sdk, transportId);
	}
}
