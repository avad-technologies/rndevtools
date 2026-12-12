import { randomUUID } from 'node:crypto';
import { realpath, writeFile } from 'node:fs/promises';
import path from 'node:path';
import { setTimeout as delay } from 'node:timers/promises';
import { z } from 'zod';
import {
	type AndroidCommand,
	type AndroidDevice,
	type AndroidLane,
	type AndroidOperation,
	type AndroidResult,
	type AndroidState,
	androidCommandSchema,
	androidInputSchema,
	androidLaneSchema,
	androidOperationSchema,
	androidPathSchema,
	androidTransportSchema,
} from '../shared/android-protocol';
import {
	allocateLanePort,
	laneAgentSchema,
	laneDevClientLaunchUrl,
} from '../shared/lane-protocol';
import { AndroidEmulator, type AndroidEmulatorPort } from './android-emulator';
import {
	type MetroSupervisorPort,
	metroSupervisor,
	NotLaneMetroError,
	stopOwnedMetro,
} from './lane-metro';
import { readAndroidIdentity } from './lane-worktree';
import { ensurePrivateDirectory, writeFileAtomic } from './private-files';
import { safeErrorText } from './security';
import { readBoundedText } from './supabase/bounded-read';

const leaseSchema = androidLaneSchema
	.omit({ metro: true, owner: true })
	.extend({
		transportId: androidTransportSchema,
		pid: z.number().int().positive(),
		agent: laneAgentSchema.pick({ kind: true, sessionId: true }).optional(),
	});
type Lease = z.infer<typeof leaseSchema>;
type Actor = Lease['agent'];
type OwnerSession = {
	controller: AbortController;
	pending: Set<Promise<unknown>>;
	release?: Promise<{ stopped: string[]; errors: string[] }>;
};
type Identity = Awaited<ReturnType<typeof readAndroidIdentity>>;
const leasesSchema = z
	.array(leaseSchema)
	.max(100)
	.refine((leases) =>
		(['avd', 'serial', 'worktree', 'port'] as const).every(
			(key) => new Set(leases.map((lane) => lane[key])).size === leases.length
		)
	);
type Target = { serial: string; transportId?: string };
type Operation =
	| AndroidOperation
	| ({ operation: 'install'; apkPath: string } & Target);
type Outcome = {
	serial?: string;
	device?: AndroidDevice;
	lane?: AndroidLane;
	message?: string;
	png?: Buffer;
	installed?: boolean;
};
type Confirmation = (question: string) => Promise<boolean>;
type ActionContext = {
	agent?: Actor;
	signal?: AbortSignal | undefined;
	confirm?: Confirmation;
	expected?: Lease | undefined;
};

function checkOwner(lane: Lease | undefined, actor: Actor) {
	if (
		lane &&
		(lane.agent?.kind !== actor?.kind ||
			lane.agent?.sessionId !== actor?.sessionId)
	)
		throw new Error(
			'Another session holds this Android lane. Use another emulator or stop the lane in RN Devtools.'
		);
}

function checkIdentity(lane: Lease, identity: Identity) {
	if (
		lane.packageName !== identity.packageName ||
		lane.scheme !== identity.scheme
	)
		throw new Error(
			'The Android app identity changed. Stop this lane and start it again to use the new package and scheme.'
		);
}

function requireRunning(
	device: AndroidDevice | undefined,
	expected?: string
): asserts device is AndroidDevice & Required<Target> {
	if (!device?.serial || !device.transportId || device.state !== 'running')
		throw new Error(
			'Choose a running Android emulator from the current device list.'
		);
	if (expected && device.transportId !== expected)
		throw new Error(
			'The Android emulator connection changed. Refresh the device list and recreate its lane.'
		);
}

const emulatorHost = '10.0.2.2';

/** Only this desktop owns the lease file. Metro outlives a desktop restart.
 * Serialize durable writes, but let different AVDs boot and run independently. */
export class AndroidService {
	readonly #directory: string;
	readonly #adb: AndroidEmulatorPort;
	readonly #metro: MetroSupervisorPort;
	readonly #locks = new Set<string>();
	readonly #ports = new Set<number>();
	readonly #projects = new Set<string>();
	readonly #sessions = new Map<string, OwnerSession>();
	#snapshot?: AndroidState;
	#leases: Lease[] = [];
	#load?: Promise<void>;
	#writes: Promise<void> = Promise.resolve();

	constructor(
		directory: string,
		adb: AndroidEmulatorPort = new AndroidEmulator(),
		metro: MetroSupervisorPort = metroSupervisor
	) {
		this.#directory = directory;
		this.#adb = adb;
		this.#metro = metro;
	}
	async #restore() {
		await ensurePrivateDirectory(this.#directory, 'Android storage', {
			ownedByUser: true,
		});
		const file = await readBoundedText(
			path.join(this.#directory, 'lanes.json'),
			512 * 1024,
			{ noFollow: true }
		);
		if (file.status === 'missing') return;
		if (file.status === 'ok') {
			const result = z
				.string()
				.transform((text, ctx) => {
					try {
						return JSON.parse(text) as unknown;
					} catch {
						ctx.addIssue({ code: 'custom', message: 'Invalid lane file.' });
						return z.NEVER;
					}
				})
				.pipe(leasesSchema)
				.safeParse(file.text);
			if (result.success) {
				this.#leases = result.data;
				return;
			}
		}
		throw new Error(
			'Could not restore Android lanes. Check the local Android lanes.json before starting a new lane.'
		);
	}
	#ready() {
		this.#load ??= this.#restore();
		return this.#load;
	}
	#save(serial: string, previous: Lease | undefined, lane?: Lease) {
		const write = this.#writes.then(async () => {
			if (this.#leases.find((item) => item.serial === serial) !== previous)
				throw new Error(
					'This Android lease changed during the operation. Refresh and retry.'
				);
			const next = this.#leases.filter((item) => item.serial !== serial);
			if (lane) next.push(lane);
			leasesSchema.parse(next);
			await writeFileAtomic(
				path.join(this.#directory, 'lanes.json'),
				JSON.stringify(next),
				'android'
			);
			this.#leases = next;
		});
		this.#writes = write.catch(() => undefined);
		return write;
	}
	async #exclusive<T>(keys: string[], action: () => Promise<T>) {
		if (keys.some((key) => this.#locks.has(key)))
			throw new Error(
				'That Android device or project is busy. Try again after the current action finishes.'
			);
		for (const key of keys) this.#locks.add(key);
		try {
			return await action();
		} finally {
			for (const key of keys) this.#locks.delete(key);
		}
	}
	async #owns(lane: Lease) {
		try {
			return (
				this.#metro.isProcessRunning(lane.pid) &&
				(await this.#metro.verifyOwnership(lane.pid, lane.port, lane.worktree))
			);
		} catch (error) {
			if (error instanceof NotLaneMetroError) return false;
			throw error;
		}
	}
	async #view(lane: Lease): Promise<AndroidLane> {
		const { pid } = lane;
		const metro = !(await this.#owns(lane))
			? 'stopped'
			: (await this.#metro.isHealthy(lane.port, pid))
				? 'ready'
				: 'starting';
		return this.#project(lane, metro);
	}
	#project(lane: Lease, metro: AndroidLane['metro']): AndroidLane {
		const { pid, agent, ...fields } = lane;
		return {
			...fields,
			metro,
			...(agent
				? {
						owner:
							agent.kind === 'codex'
								? 'Codex'
								: agent.kind === 'claude'
									? 'Claude'
									: 'Agent',
					}
				: {}),
		};
	}
	async state(): Promise<AndroidState> {
		const state: AndroidState = {
			devices: [],
			lanes: [],
			projects: [...this.#projects],
		};
		try {
			await this.#ready();
			const report = (error: unknown) => {
				state.error = safeErrorText(error).slice(0, 1024);
			};
			[state.lanes, state.devices] = await Promise.all([
				Promise.all(
					this.#leases.map(async (lane) => {
						try {
							return await this.#view(lane);
						} catch (error) {
							report(error);
							return this.#project(lane, 'stopped');
						}
					})
				),
				this.#adb.list().catch((error: unknown) => {
					report(error);
					return [];
				}),
			]);
		} catch (error) {
			state.error = safeErrorText(error).slice(0, 1024);
		}
		this.#snapshot = state;
		return state;
	}
	async addProject(directory: string) {
		const project = androidPathSchema.parse(await realpath(directory));
		await this.#metro.checkStart({ worktreePath: project });
		if (this.#projects.size >= 128 && !this.#projects.has(project))
			throw new Error('Too many Android projects in this session.');
		this.#projects.add(project);
	}
	async runDesktop(
		operation: Operation,
		confirm: Confirmation
	): Promise<AndroidResult> {
		try {
			if (
				operation.operation === 'up' &&
				!this.#projects.has(operation.worktree)
			)
				throw new Error('Choose this project using the folder picker first.');
			if ('serial' in operation && operation.serial && !operation.transportId)
				throw new Error('Refresh the Android device list first.');
			const { png, message } = await this.#execute(operation, { confirm });
			return {
				state: png && this.#snapshot ? this.#snapshot : await this.state(),
				...(message ? { message } : {}),
				...(png
					? { image: `data:image/png;base64,${png.toString('base64')}` }
					: {}),
			};
		} catch (error) {
			return {
				state: await this.state(),
				error: safeErrorText(error).slice(0, 1024),
			};
		}
	}
	#session(key: string): OwnerSession {
		let session = this.#sessions.get(key);
		if (!session) {
			session = { controller: new AbortController(), pending: new Set() };
			this.#sessions.set(key, session);
		}
		return session;
	}
	async runAgent(
		request: AndroidCommand,
		agent?: Actor,
		signal?: AbortSignal
	): Promise<unknown> {
		if (!agent || ['ls', 'status', 'capture'].includes(request.operation))
			return this.#runAgent(request, agent, signal);
		// Register before the first await, including when the lease file is still
		// loading. A session-end hook can arrive before a cold boot finishes.
		const key = `${agent.kind}:${agent.sessionId}`;
		const session = this.#session(key);
		const owner = session.controller.signal;
		owner.throwIfAborted();
		const task = this.#runAgent(
			request,
			agent,
			signal ? AbortSignal.any([signal, owner]) : owner
		);
		session.pending.add(task);
		try {
			return await task;
		} finally {
			session.pending.delete(task);
			if (!session.pending.size && !owner.aborted) this.#sessions.delete(key);
		}
	}
	async #runAgent(
		request: AndroidCommand,
		agent?: Actor,
		signal?: AbortSignal
	): Promise<unknown> {
		const { kind, operation, worktreePath, inputKind, apkPath, ...fields } =
			androidCommandSchema.parse(request);
		if (operation === 'ls') {
			const state = await this.state();
			if (state.error && !state.lanes.length && !state.devices.length)
				throw new Error(state.error);
			return state;
		}
		await this.#ready();
		let serial = fields.serial;
		let expected: Lease | undefined;
		if (worktreePath && operation !== 'up') {
			const project = await realpath(worktreePath).catch(() => worktreePath);
			expected = this.#leases.find((lane) => lane.worktree === project);
			serial = expected?.serial;
			if (!serial) throw new Error('No Android lane for this app directory.');
		}
		if (operation === 'status') {
			const lane = this.#lane(serial);
			const state = await this.state();
			const device = state.devices.find(
				(item) =>
					item.avd === lane.avd &&
					item.serial === lane.serial &&
					item.transportId === lane.transportId
			);
			if (!this.#leases.includes(lane))
				throw new Error('Lane changed. Request status again.');
			return {
				lane: state.lanes.find((item) => item.serial === serial),
				connected: device?.state === 'running',
				...(device ? { device } : {}),
				...(state.error ? { error: state.error } : {}),
				...(!device
					? {
							message:
								'Emulator disconnected or replaced. Stop the previous lane before starting another.',
						}
					: {}),
			};
		}
		const action: Operation =
			operation === 'install' && serial && apkPath
				? { operation, serial, apkPath }
				: androidOperationSchema.parse({
						operation,
						...fields,
						...(serial ? { serial } : {}),
						...(operation === 'up' ? { worktree: worktreePath } : {}),
						...(inputKind ? { kind: inputKind } : {}),
						...(inputKind === 'swipe'
							? { durationMs: fields.durationMs ?? 300 }
							: {}),
					});
		const { png, ...result } = await this.#execute(action, {
			agent,
			signal,
			expected,
		});
		if (!png) return result;
		const directory = await ensurePrivateDirectory(
			path.join(this.#directory, 'captures'),
			'Android captures',
			{ ownedByUser: true }
		);
		const file = path.join(directory, `${randomUUID()}.png`);
		await writeFile(file, png, { mode: 0o600, flag: 'wx' });
		return {
			...result,
			capture: { mimeType: 'image/png', bytes: png.length },
			path: file,
		};
	}
	#lane(serial?: string) {
		const lane = this.#leases.find((item) => item.serial === serial);
		if (!lane) throw new Error('No Android lane for this emulator.');
		return lane;
	}
	release(agent: NonNullable<Actor>) {
		const key = `${agent.kind}:${agent.sessionId}`;
		const session = this.#session(key);
		session.controller.abort(
			new Error('This Android session is being released.')
		);
		session.release ??= this.#release(agent, session).finally(() => {
			this.#sessions.delete(key);
		});
		return session.release;
	}
	async #release(agent: NonNullable<Actor>, session: OwnerSession) {
		// A Metro spawn or lease write may already be in flight. Drain those
		// operations before snapshotting leases and acquiring the device locks.
		await Promise.allSettled(session.pending);
		await this.#ready();
		const owned = this.#leases.filter(
			(item) =>
				item.agent?.sessionId === agent.sessionId &&
				item.agent.kind === agent.kind
		);
		const stopped: string[] = [];
		const errors: string[] = [];
		await Promise.all(
			owned.map(async (expected) => {
				try {
					await this.#execute(
						{ operation: 'down', serial: expected.serial },
						{ agent, expected }
					);
					stopped.push(expected.serial);
				} catch (error) {
					errors.push(`Android ${expected.serial}: ${safeErrorText(error)}`);
				}
			})
		);
		return { stopped, errors };
	}
	async #execute(action: Operation, context: ActionContext): Promise<Outcome> {
		await this.#ready();
		context.signal?.throwIfAborted();
		if (action.operation === 'up') return this.#up(action, context);
		if (action.operation === 'boot') {
			return this.#exclusive([action.avd], async () => {
				if (this.#leases.some((item) => item.avd === action.avd))
					throw new Error(
						'Stop this emulator’s previous Android lane before booting it.'
					);
				return { device: await this.#adb.boot(action.avd) };
			});
		}
		const { serial } = action;
		if (action.operation === 'down') {
			const lane = this.#lane(serial);
			if (
				(context.expected && lane !== context.expected) ||
				(action.transportId && action.transportId !== lane.transportId)
			)
				throw new Error('Android lane changed. Refresh the device list first.');
			return this.#exclusive([lane.avd, lane.worktree], async () => {
				if (context.confirm && lane.agent) {
					if (
						!(await context.confirm(
							'Stop the agent’s Android lane on ' +
								lane.avd +
								' and its Metro process?'
						))
					)
						return { serial, message: 'Lane left running.' };
				} else checkOwner(lane, context.agent);
				context.signal?.throwIfAborted();
				if (
					(await this.#owns(lane)) &&
					!(await stopOwnedMetro(
						this.#metro,
						lane.pid,
						lane.port,
						lane.worktree
					))
				)
					throw new Error(
						'Metro did not exit. The Android lane still holds its port.'
					);
				await this.#save(serial, lane);
				return {
					serial,
					message: 'Android lane stopped.',
				};
			});
		}
		// A preview polls frequently. The provider rechecks this exact transport,
		// AVD and serial before every frame, even when the inventory is cached.
		const preview =
			action.operation === 'capture' && context.confirm
				? this.#snapshot?.devices
				: undefined;
		const device = (preview ?? (await this.#adb.list())).find(
			(item) => item.serial === serial
		);
		requireRunning(device, action.transportId);
		const lane = this.#leases.find(
			(item) => item.serial === serial || item.avd === device.avd
		);
		if (
			lane &&
			(lane.avd !== device.avd ||
				lane.serial !== serial ||
				lane.transportId !== device.transportId)
		)
			throw new Error(
				'Emulator identity changed. Stop its previous lane and create a new one.'
			);
		if (context.expected && lane !== context.expected)
			throw new Error('Android lane changed. Refresh before launching.');
		if (action.operation === 'capture') {
			if (!context.confirm) checkOwner(lane, context.agent);
			return { serial, png: await this.#adb.screenshot(device) };
		}
		return this.#exclusive([device.avd], async () => {
			checkOwner(lane, context.agent);
			context.signal?.throwIfAborted();
			switch (action.operation) {
				case 'shutdown':
					if (lane)
						throw new Error(
							'Stop the Android lane before shutting down this emulator.'
						);
					if (
						context.confirm &&
						!(await context.confirm(
							`Shut down ${device.avd}? Other viewers will disconnect.`
						))
					)
						return { serial, message: 'Emulator left running.' };
					await this.#adb.shutdown(device);
					return { serial, message: 'Emulator shut down.' };
				case 'input': {
					const { operation, serial: target, transportId, ...input } = action;
					await this.#adb.input(device, androidInputSchema.parse(input));
					return { serial };
				}
				case 'install':
					await this.#adb.install(device, action.apkPath);
					return { serial, message: 'APK installed.' };
				case 'launch':
					return this.#launch(
						this.#lane(serial),
						device,
						action.restart ?? false,
						context.signal
					);
			}
			throw new Error('Invalid Android operation.');
		});
	}
	async #up(
		action: Extract<AndroidOperation, { operation: 'up' }>,
		context: ActionContext
	) {
		const worktree = androidPathSchema.parse(await realpath(action.worktree));
		if (context.confirm && worktree !== action.worktree)
			throw new Error('This project moved. Choose it again.');
		await this.#metro.checkStart({ worktreePath: worktree });
		const identity = await readAndroidIdentity(worktree);
		const devices = await this.#adb.list();
		const current = this.#leases.find((item) => item.worktree === worktree);
		checkOwner(current, context.agent);
		if (current) checkIdentity(current, identity);
		if (
			current &&
			((action.serial && action.serial !== current.serial) ||
				(action.avd && action.avd !== current.avd))
		)
			throw new Error(
				'This project already has a lane on ' +
					current.serial +
					'. Stop it first.'
			);
		const serial = current?.serial ?? action.serial;
		const target = serial
			? devices.find((item) => item.serial === serial)
			: devices.find(
					(item) =>
						item.state === 'stopped' &&
						(!action.avd || action.avd === item.avd) &&
						!this.#locks.has(item.avd) &&
						!this.#leases.some((lane) => lane.avd === item.avd)
				);
		if (!target)
			throw new Error(
				serial
					? 'Emulator unavailable. Refresh the list or stop its previous lane.'
					: 'No free stopped emulator. Create one in Android Studio Device Manager or select a running emulator by serial.'
			);
		return this.#exclusive([worktree, target.avd], async () => {
			context.signal?.throwIfAborted();
			if (
				this.#leases.some(
					(lane) =>
						lane !== current &&
						(lane.avd === target.avd || lane.serial === serial)
				)
			)
				throw new Error('Emulator already assigned to another Android lane.');
			const device = serial ? target : await this.#adb.boot(target.avd);
			requireRunning(device, action.transportId);
			if (
				device.avd !== target.avd ||
				this.#leases.some(
					(item) => item !== current && item.serial === device.serial
				) ||
				(current &&
					(current.avd !== device.avd ||
						current.transportId !== device.transportId))
			)
				throw new Error(
					'Emulator identity changed. Stop the previous lane first.'
				);
			context.signal?.throwIfAborted();
			const lane =
				current && (await this.#owns(current))
					? current
					: await this.#start(device, worktree, identity, context, current);
			context.signal?.throwIfAborted();
			if (action.launch === false)
				return { device, lane: await this.#view(lane) };
			return this.#launch(
				lane,
				device,
				action.restart ?? !current,
				context.signal
			);
		});
	}
	async #start(
		device: AndroidDevice & Required<Target>,
		worktree: string,
		identity: Identity,
		context: ActionContext,
		current: Lease | undefined
	): Promise<Lease> {
		const port = await allocateLanePort({
			environment: { id: 'android', portRange: [8400, 8499] },
			lanes: this.#leases.map(({ port }) => ({ port, metro: 'starting' })),
			isPortFree: (candidate) => this.#metro.isPortFree(candidate),
			claim: (candidate) => {
				if (
					this.#ports.has(candidate) ||
					this.#leases.some((lane) => lane.port === candidate)
				)
					return false;
				this.#ports.add(candidate);
				return true;
			},
		});
		try {
			context.signal?.throwIfAborted();
			const pid = await this.#metro.start({
				worktreePath: worktree,
				port,
				logPath: path.join(this.#directory, `metro-${port}.log`),
				androidEmulator: true,
			});
			try {
				const lane = leaseSchema.parse({
					pid,
					worktree,
					port,
					avd: device.avd,
					serial: device.serial,
					transportId: device.transportId,
					...identity,
					agent: context.agent,
				});
				await this.#save(device.serial, current, lane);
				return lane;
			} catch (error) {
				await stopOwnedMetro(this.#metro, pid, port, worktree);
				throw error;
			}
		} finally {
			this.#ports.delete(port);
		}
	}
	async #launch(
		lane: Lease,
		device: AndroidDevice,
		restart: boolean,
		signal?: AbortSignal
	): Promise<Outcome> {
		const { scheme, packageName } = lane;
		signal?.throwIfAborted();
		if (!scheme || !packageName)
			return {
				device,
				lane: await this.#view(lane),
				message:
					'Set lane.android.scheme and lane.android.package in .rndevtools.json, then recreate the lane.',
			};
		if (!(await this.#adb.installed(device, packageName)))
			return {
				device,
				lane: await this.#view(lane),
				installed: false,
				message:
					'Install the Android development APK for ' +
					packageName +
					', then launch the app.',
			};
		const deadline = Date.now() + 25_000;
		while (!(await this.#metro.isHealthy(lane.port, lane.pid))) {
			if (!this.#metro.isProcessRunning(lane.pid) || Date.now() >= deadline)
				throw new Error(
					'Android Metro is not ready. Check the lane status and Metro log, then retry launch.'
				);
			await delay(350, undefined, { signal });
		}
		if (!(await this.#owns(lane)))
			throw new Error('This lane’s Metro stopped. Start the lane again.');
		checkIdentity(lane, await readAndroidIdentity(lane.worktree));
		signal?.throwIfAborted();
		await this.#adb.launch(
			device,
			packageName,
			laneDevClientLaunchUrl(scheme, lane.port, emulatorHost),
			restart
		);
		return {
			device,
			lane: await this.#view(lane),
			installed: true,
			message: 'Android development client launched.',
		};
	}
}
