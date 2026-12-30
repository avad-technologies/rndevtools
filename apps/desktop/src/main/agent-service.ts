import { mkdir, readFile, rename } from 'node:fs/promises';
import path from 'node:path';
import { z } from 'zod';
import {
	AGENT_TOUCH_TTL_MS,
	type AgentClaim,
	type AgentKind,
	type AgentOperation,
	type AgentSession,
	type AgentState,
	type AgentTouch,
	agentClaimSchema,
	agentOperationSchema,
	agentSessionKey,
	agentStateSchema,
	attributeAgents,
} from '../shared/agent-protocol';
import {
	DEVICE_HOLD_GRACE_MS,
	type DeviceHold,
	type DeviceHolder,
	decideDeviceAccess,
	type HolderLiveness,
	type HolderLivenessInputs,
	holderClockKey,
	isSyntheticHolder,
	PARKED_SESSION_GRACE_MS,
	resolveDeviceHolds,
	resolveHolderLiveness,
	UNCONFIRMED_HOLD_IDLE_MS,
} from '../shared/device-hold';
import {
	discoverAgentSessions,
	type SessionDiscoveryResult,
} from './agent-sessions';
import { writeFileAtomic } from './private-files';

const DEFAULT_POLL_INTERVAL_MS = 10_000;
/**
 * How often discovery still runs while no window is visible, and only while an
 * agent holds something. Discovery is what notices a holder's session exit:
 * without it the dead session stays live in the cache, so the hold's
 * abandonment clock never starts and its lane, claim or stack never releases.
 */
const HIDDEN_POLL_INTERVAL_MS = 60_000;
const MAX_CLAIMS = 200;
const MAX_TOUCHES = 1_000;
const MAX_ACTIVITY = 1_000;
const MAX_PARKED = 200;
/**
 * How often recorded activity may reach the disk. The idle window it feeds
 * is a day long, so a minute's worth lost to a crash changes nothing.
 */
const ACTIVITY_WRITE_INTERVAL_MS = 60_000;
const EVERY_AGENT_KIND: ReadonlySet<AgentKind> = new Set([
	'claude',
	'codex',
	'other',
]);

/**
 * The agent kinds whose sessions cannot be seen right now. Their holders are
 * unknown rather than gone. Nothing discovers `other` sessions, so those are
 * never known to be gone.
 */
function unseenKinds(
	discovery: Pick<SessionDiscoveryResult, 'claude' | 'codex'>
): Set<AgentKind> {
	// Codex reports recent activity only. Absence is never exit evidence.
	const kinds = new Set<AgentKind>(['other', 'codex']);
	if (discovery.claude === 'unavailable') kinds.add('claude');
	if (discovery.codex === 'unavailable') kinds.add('codex');
	return kinds;
}

/** Only Claude sessions park. */
function parkedKey(sessionId: string): string {
	return agentSessionKey({ kind: 'claude', sessionId });
}

function errorText(error: unknown): string {
	return error instanceof Error ? error.message : String(error);
}

const storedClaimsSchema = z.strictObject({
	version: z.literal(1),
	claims: z.array(agentClaimSchema).max(MAX_CLAIMS),
});

/**
 * Claims survive a desktop restart because the agent that made one is
 * usually still running. Touches are in memory only: they expire in half an
 * hour, and after a restart every live session will touch again soon enough.
 */
class AgentClaimStore {
	readonly #file: string;
	#claims: AgentClaim[] = [];
	#writeQueue: Promise<void> = Promise.resolve();

	constructor(directory: string) {
		this.#file = path.join(directory, 'claims.json');
	}

	async start(): Promise<void> {
		await mkdir(path.dirname(this.#file), { recursive: true, mode: 0o700 });
		try {
			const parsed = storedClaimsSchema.safeParse(
				JSON.parse(await readFile(this.#file, 'utf8'))
			);
			if (parsed.success) {
				this.#claims = parsed.data.claims;
			} else {
				await rename(this.#file, `${this.#file}.corrupt-${Date.now()}`).catch(
					() => undefined
				);
			}
		} catch {
			// No claims yet.
		}
	}

	claims(): readonly AgentClaim[] {
		return this.#claims;
	}

	/**
	 * Replaces the claims at once and persists them. Writes queue up, each
	 * through its own temporary file, so overlapping claims, releases, and
	 * expiries reach the disk in order and never fail each other's rename.
	 */
	async set(claims: readonly AgentClaim[]): Promise<void> {
		this.#claims = [...claims];
		const snapshot = `${JSON.stringify({ version: 1, claims: this.#claims }, null, '\t')}\n`;
		const write = this.#writeQueue.then(() =>
			writeFileAtomic(this.#file, snapshot, 'claims')
		);
		this.#writeQueue = write.catch(() => undefined);
		await write;
	}
}

const storedActivitySchema = z.strictObject({
	version: z.literal(1),
	activity: z.record(
		z.string().min(1).max(256),
		z.number().finite().nonnegative()
	),
});

/**
 * When each Codex or other session last showed activity, by `kind:sessionId`.
 * It decides when such a session's holds end, so it survives a desktop
 * restart: lanes and claims alone keep only when they started.
 */
class AgentActivityStore {
	readonly #file: string;
	#writeQueue: Promise<void> = Promise.resolve();

	constructor(directory: string) {
		this.#file = path.join(directory, 'activity.json');
	}

	async load(): Promise<Map<string, number>> {
		try {
			const parsed = storedActivitySchema.safeParse(
				JSON.parse(await readFile(this.#file, 'utf8'))
			);
			if (!parsed.success) return new Map();
			// Oldest first, so the newest survive the bound and stay last in
			// insertion order.
			return new Map(
				Object.entries(parsed.data.activity)
					.sort(([, left], [, right]) => left - right)
					.slice(-MAX_ACTIVITY)
			);
		} catch {
			return new Map();
		}
	}

	async save(activity: ReadonlyMap<string, number>): Promise<void> {
		const snapshot = `${JSON.stringify(
			{ version: 1, activity: Object.fromEntries(activity) },
			null,
			'\t'
		)}\n`;
		const write = this.#writeQueue.then(() =>
			writeFileAtomic(this.#file, snapshot, 'activity')
		);
		this.#writeQueue = write.catch(() => undefined);
		await write;
	}
}

const parkedSessionSchema = z.strictObject({
	sessionId: z.string().min(1).max(128),
	/** Where the session worked, which its final release is matched by. */
	cwd: z.string().max(1_024).optional(),
	parkedAt: z.number().int().nonnegative(),
});
type ParkedSession = z.infer<typeof parkedSessionSchema>;

const storedParkedSchema = z.strictObject({
	version: z.literal(1),
	sessions: z.array(parkedSessionSchema).max(MAX_PARKED),
});

/**
 * Claude sessions whose host ended their process between turns. Kept on disk
 * so a desktop restart does not cut their grace period short.
 */
class ParkedSessionStore {
	readonly #file: string;
	#writeQueue: Promise<void> = Promise.resolve();

	constructor(directory: string) {
		this.#file = path.join(directory, 'parked.json');
	}

	async load(): Promise<ParkedSession[]> {
		try {
			const parsed = storedParkedSchema.safeParse(
				JSON.parse(await readFile(this.#file, 'utf8'))
			);
			return parsed.success ? parsed.data.sessions : [];
		} catch {
			return [];
		}
	}

	async save(sessions: readonly ParkedSession[]): Promise<void> {
		const snapshot = `${JSON.stringify({ version: 1, sessions }, null, '\t')}\n`;
		const write = this.#writeQueue.then(() =>
			writeFileAtomic(this.#file, snapshot, 'parked')
		);
		this.#writeQueue = write.catch(() => undefined);
		await write;
	}
}

export type AgentLaneSource = () => readonly {
	id: string;
	simulatorUdid: string;
	/**
	 * The lane's checkout, not the app inside it: sessions working anywhere in
	 * it are attributed to the lane and keep a synthetic owner's hold alive.
	 */
	worktreePath: string;
	agent?: { kind: 'claude' | 'codex' | 'other'; sessionId: string } | undefined;
	metro: 'starting' | 'ready' | 'stopped';
	startedAt: number;
	/**
	 * The latest stored sign of the lane's agent: its start, or its own last
	 * launch. Absent, the start counts.
	 */
	lastActivityAt?: number | undefined;
	/**
	 * A start that has reserved its device but not stored its lane: it holds
	 * the device against newcomers and yields to an existing claim.
	 */
	starting?: boolean | undefined;
}[];

/**
 * Holders of resources other than lanes and claims, with the directory each
 * resource lives in. Their clocks run like a lane owner's.
 */
type AgentHolderSource = () => readonly {
	holder: DeviceHolder;
	directory?: string | undefined;
}[];

/** Releases everything a parked session holds once its grace period ends. */
type ParkedSessionRelease = (
	holder: DeviceHolder,
	cwd: string | undefined
) => Promise<unknown>;

type AgentListener = (state: AgentState) => void;

/**
 * Discovers live sessions on a timer, keeps claims and touches, and derives
 * who is attached to which Simulator. A claim whose session is gone is kept
 * but reported `live: false` so a human can see what an agent left behind;
 * it is dropped once the session has been gone for the hold grace period.
 */
export class AgentService {
	readonly #store: AgentClaimStore;
	readonly #activityStore: AgentActivityStore;
	/**
	 * When each Codex or other session last showed activity, by
	 * `kind:sessionId`, oldest first: its calls, touches and claims, and the
	 * Codex threads discovery lists. Claude sessions have a real liveness
	 * signal and are not recorded.
	 */
	#activity = new Map<string, number>();
	#activityDirty = false;
	#activityWrittenAt = 0;
	/**
	 * Whether discovery has run once since the start. Until it has, no session
	 * is known to be live, so no unconfirmed holder's idle window may end.
	 */
	#discovered = false;
	readonly #lanes: AgentLaneSource;
	readonly #holders: AgentHolderSource;
	readonly #discover: () => Promise<SessionDiscoveryResult>;
	readonly #now: () => number;
	readonly #pollIntervalMs: number;
	readonly #listeners = new Set<AgentListener>();
	readonly #touches = new Map<string, AgentTouch>();
	/** Headless Claude Code processes can call us without a session file. */
	readonly #recentClaude = new Map<
		string,
		AgentSession & { updatedAt: number }
	>();
	readonly #parkedStore: ParkedSessionStore;
	/** Parked sessions by `kind:sessionId`, oldest first. */
	readonly #parked = new Map<string, ParkedSession>();
	#releaseParked: ParkedSessionRelease | undefined;
	/**
	 * Abandonment clocks by `holderClockKey`: when each holder that a lane, a
	 * claim, or another resource names was first noticed missing. In memory
	 * only, so a desktop restart starts them over.
	 */
	readonly #missingSince = new Map<string, number>();
	/**
	 * Clocks paused because their holder's agent kind cannot be seen right now,
	 * with how long each had run when it paused.
	 */
	readonly #pausedClocks = new Map<string, number>();
	#sessions: AgentSession[] = [];
	#discovery: AgentState['discovery'] = { claude: 'ok', codex: 'ok' };
	#revision = 0;
	#updatedAt: number;
	#timer: NodeJS.Timeout | undefined;
	#pollingActive = true;
	/** When discovery last ran, which paces it while no window is visible. */
	#discoveredAt: number | undefined;
	#refreshPromise: Promise<AgentState> | undefined;
	#stopped = false;

	constructor({
		directory,
		lanes,
		holders = () => [],
		discover = discoverAgentSessions,
		pollIntervalMs = DEFAULT_POLL_INTERVAL_MS,
		now = Date.now,
	}: {
		directory: string;
		lanes: AgentLaneSource;
		/** Holders of other resources, so their clocks run; see `holderLiveness`. */
		holders?: AgentHolderSource;
		discover?: () => Promise<SessionDiscoveryResult>;
		pollIntervalMs?: number;
		now?: () => number;
	}) {
		this.#store = new AgentClaimStore(directory);
		this.#activityStore = new AgentActivityStore(directory);
		this.#parkedStore = new ParkedSessionStore(directory);
		this.#lanes = lanes;
		this.#holders = holders;
		this.#discover = discover;
		this.#pollIntervalMs = pollIntervalMs;
		this.#now = now;
		this.#updatedAt = now();
	}

	async start(): Promise<void> {
		await this.#store.start();
		this.#activity = await this.#activityStore.load();
		for (const session of await this.#parkedStore.load()) {
			this.#parked.set(parkedKey(session.sessionId), session);
		}
		await this.refresh();
		// A quit that arrived while starting must not leave a poll behind.
		if (this.#stopped) return;
		this.#timer = setInterval(() => {
			if (this.#pollingActive || this.#hiddenPollDue()) {
				void this.refresh().catch(() => undefined);
			}
		}, this.#pollIntervalMs);
		this.#timer.unref?.();
	}

	async stop(): Promise<void> {
		this.#stopped = true;
		if (this.#timer) clearInterval(this.#timer);
		await this.#saveActivity(true);
	}

	/**
	 * `active` is whether any window is visible. While one is, discovery runs
	 * every poll interval. While none is, it runs once a minute, and only while
	 * an agent holds a lane, a claim, or another resource, so an abandoned hold
	 * still starts its clock and releases with every window closed.
	 */
	setPollingActive(active: boolean): void {
		this.#pollingActive = active;
	}

	/**
	 * The hold on every Simulator, derived from lanes, claims, and which agent
	 * sessions are alive right now. This is the one answer to "who has this
	 * device"; the lane and slimming services both consult it.
	 */
	holds(): Map<string, DeviceHold> {
		return resolveDeviceHolds({
			lanes: this.#lanes(),
			claims: this.#store.claims(),
			...this.#livenessInputs(),
		});
	}

	/**
	 * Whether the holder of some other resource is still around, on the same
	 * clocks as device holds. List the resource's holders in the `holders`
	 * option: a holder no lane, claim, or listed resource names has no clock,
	 * and reads as gone from now on every call. An unconfirmed holder (Codex,
	 * other) has no idle window here: only devices end one's hold for idling.
	 */
	holderLiveness(holder: DeviceHolder, directory?: string): HolderLiveness {
		const { lastActivityAt: _deviceOnly, ...inputs } = this.#livenessInputs();
		return resolveHolderLiveness(holder, inputs, directory);
	}

	/** Whether `requester` (an agent, or the operator when undefined) may touch the device. */
	access(simulatorUdid: string, requester: DeviceHolder | undefined) {
		const hold = this.holds().get(simulatorUdid.toUpperCase());
		const lane = hold?.laneId
			? this.#lanes().find((candidate) => candidate.id === hold.laneId)
			: undefined;
		const session = requester
			? this.#sessions.find(
					(candidate) =>
						agentSessionKey(candidate) === agentSessionKey(requester)
				)
			: undefined;
		return decideDeviceAccess(hold, requester, this.#now(), {
			directory: lane?.worktreePath,
			requesterCwd: session?.cwd,
		});
	}

	subscribe(listener: AgentListener): () => void {
		this.#listeners.add(listener);
		return () => this.#listeners.delete(listener);
	}

	getState = (): AgentState => {
		const now = this.#now();
		const sessions = this.#activeSessions(now);
		const byDevice = attributeAgents({
			sessions,
			claims: this.#store.claims(),
			touches: [...this.#touches.values()],
			lanes: this.#lanes(),
			now,
		});
		return agentStateSchema.parse({
			revision: this.#revision,
			updatedAt: this.#updatedAt,
			sessions: sessions.slice(0, 200),
			byDevice,
			claims: this.#store.claims(),
			holds: Object.fromEntries(this.holds()),
			discovery: this.#discovery,
		});
	};

	refresh(): Promise<AgentState> {
		if (!this.#refreshPromise) {
			this.#refreshPromise = this.#refreshInternal().finally(() => {
				this.#refreshPromise = undefined;
			});
		}
		return this.#refreshPromise;
	}

	/**
	 * A request from an exact Claude session is evidence even when the CLI
	 * never registered a PID. Renew only that session's clock. Operator
	 * claims, device touches and shared MCP names cannot renew it.
	 */
	noteSessionActivity(agent: DeviceHolder): void {
		// Any call keeps a Codex or other session's holds from idling out.
		this.#recordActivity(agent, this.#now());
		if (agent.kind !== 'claude' || isSyntheticHolder(agent)) return;
		const key = agentSessionKey(agent);
		if (this.#sessions.some((session) => agentSessionKey(session) === key))
			return;
		const now = this.#now();
		if (this.#missingSince.has(key)) this.#missingSince.set(key, now);
		if (this.#pausedClocks.has(key)) this.#pausedClocks.set(key, 0);
		this.#recentClaude.delete(key);
		this.#recentClaude.set(key, {
			kind: agent.kind,
			sessionId: agent.sessionId,
			title: `claude ${agent.sessionId.slice(0, 8)}`,
			status: 'recent',
			updatedAt: now,
		});
		if (this.#recentClaude.size > MAX_TOUCHES) {
			const oldest = this.#recentClaude.keys().next().value;
			if (oldest) this.#recentClaude.delete(oldest);
		}
		this.#touch();
	}

	/** What releases a parked session's holds; none expires until it is set. */
	onParkedSessionExpired(release: ParkedSessionRelease): void {
		this.#releaseParked = release;
	}

	/**
	 * Keeps everything a Claude session holds although its process is ending:
	 * its host unloaded it between turns and can resume the same session.
	 * Returns when the holds end if it does not come back.
	 */
	async parkSession(agent: DeviceHolder, cwd?: string): Promise<number> {
		const key = agentSessionKey(agent);
		const parkedAt = this.#now();
		// Re-inserted, so insertion order stays oldest first for the bound.
		this.#parked.delete(key);
		this.#parked.set(key, {
			sessionId: agent.sessionId,
			...(cwd === undefined ? {} : { cwd }),
			parkedAt,
		});
		if (this.#parked.size > MAX_PARKED) {
			const oldest = this.#parked.keys().next().value;
			if (oldest !== undefined) this.#parked.delete(oldest);
		}
		this.#touch();
		await this.#parkedStore.save([...this.#parked.values()]);
		return parkedAt + PARKED_SESSION_GRACE_MS;
	}

	/**
	 * Forgets parked sessions that resumed, and releases what the others hold
	 * once their grace period ends. A session's old process can still be listed
	 * just after it parked, so only a process started later counts as resumed.
	 * Nothing expires while Claude sessions cannot be seen.
	 */
	async #settleParkedSessions(): Promise<void> {
		if (!this.#parked.size || this.#discovery.claude === 'unavailable') return;
		const now = this.#now();
		const expired: ParkedSession[] = [];
		let changed = false;
		for (const [key, parked] of this.#parked) {
			const session = this.#sessions.find(
				(candidate) => agentSessionKey(candidate) === key
			);
			const resumed =
				session?.startedAt !== undefined && session.startedAt > parked.parkedAt;
			const over = now - parked.parkedAt >= PARKED_SESSION_GRACE_MS;
			if (!resumed && !over) continue;
			// A resumed session without a registered process is known by its calls.
			const active = session !== undefined || this.#recentClaude.has(key);
			if (!resumed && !active) {
				if (!this.#releaseParked) continue;
				expired.push(parked);
			}
			this.#parked.delete(key);
			changed = true;
		}
		if (!changed) return;
		await this.#parkedStore.save([...this.#parked.values()]);
		for (const { sessionId, cwd } of expired) {
			// Not awaited: a lane's stop waits for its Metro to exit, and one slow
			// to go must not hold up discovery. What it leaves behind falls to the
			// session's abandonment clock.
			void this.#releaseParked?.({ kind: 'claude', sessionId }, cwd).catch(
				() => undefined
			);
		}
	}

	/** Live sessions, plus Claude ones known only by recent calls or parked. */
	#activeSessions(now: number): AgentSession[] {
		if (!this.#recentClaude.size && !this.#parked.size) return this.#sessions;
		const sessions = [...this.#sessions];
		const listed = new Set(sessions.map(agentSessionKey));
		for (const [key, session] of this.#recentClaude) {
			if (now - session.updatedAt < DEVICE_HOLD_GRACE_MS) {
				sessions.push(session);
				listed.add(key);
			}
		}
		for (const [key, { sessionId, parkedAt }] of this.#parked) {
			if (listed.has(key) || now - parkedAt >= PARKED_SESSION_GRACE_MS)
				continue;
			// Without its directory: a parked session keeps what it holds, but
			// does not keep a local database running by having worked there.
			sessions.push({
				kind: 'claude',
				sessionId,
				title: `claude ${sessionId.slice(0, 8)}`,
				status: 'parked',
				updatedAt: parkedAt,
			});
		}
		return sessions;
	}

	/**
	 * Records that a session just drove a Simulator. Called by the CLI router
	 * for every device-targeted command that carried an agent id.
	 */
	touch(
		agent: Pick<AgentSession, 'kind' | 'sessionId'>,
		simulatorUdid: string
	): void {
		const udid = simulatorUdid.toUpperCase();
		const key = `${udid}|${agentSessionKey(agent)}`;
		const now = this.#now();
		this.#touches.set(key, {
			simulatorUdid: udid,
			kind: agent.kind,
			sessionId: agent.sessionId,
			lastSeenAt: now,
		});
		this.#recordActivity(agent, now);
		if (this.#touches.size > MAX_TOUCHES) {
			const oldest = [...this.#touches.entries()].sort(
				(a, b) => a[1].lastSeenAt - b[1].lastSeenAt
			)[0];
			if (oldest) this.#touches.delete(oldest[0]);
		}
		this.#touch();
	}

	async runOperation(value: AgentOperation): Promise<AgentState> {
		const operation = agentOperationSchema.parse(value);
		if (this.#stopped) throw new Error('Agents are shutting down.');
		switch (operation.kind) {
			case 'agent.claim': {
				const udid = operation.simulatorUdid.toUpperCase();
				const claim: AgentClaim = {
					simulatorUdid: udid,
					kind: operation.agent.kind,
					sessionId: operation.agent.sessionId,
					...(operation.note ? { note: operation.note } : {}),
					claimedAt: this.#now(),
				};
				const claims = this.#store.claims();
				const existing = claims.findIndex(
					(candidate) =>
						candidate.simulatorUdid === udid &&
						agentSessionKey(candidate) === agentSessionKey(operation.agent)
				);
				if (existing === -1 && claims.length >= MAX_CLAIMS) {
					throw new Error(`The ${MAX_CLAIMS}-claim limit is reached.`);
				}
				// A re-claim (to change the note, say) replaces the claim where it
				// stands: a device's first claim is its hold, and refreshing that
				// claim must not hand the device to a later claimant.
				await this.#store.set(
					existing === -1
						? [...claims, claim]
						: claims.map((candidate, index) =>
								index === existing ? claim : candidate
							)
				);
				this.touch(operation.agent, udid);
				return this.getState();
			}
			case 'agent.release': {
				const udid = operation.simulatorUdid.toUpperCase();
				const agent = operation.agent;
				const remaining = this.#store
					.claims()
					.filter(
						(claim) =>
							claim.simulatorUdid !== udid ||
							(agent !== undefined &&
								agentSessionKey(claim) !== agentSessionKey(agent))
					);
				if (remaining.length === this.#store.claims().length) {
					throw new Error(
						agent
							? `${agent.kind} ${agent.sessionId} holds no claim on ${udid}.`
							: `No claim exists on ${udid}.`
					);
				}
				await this.#store.set(remaining);
				this.#touch();
				return this.getState();
			}
			case 'agent.refresh':
				return this.refresh();
		}
	}

	async #refreshInternal(): Promise<AgentState> {
		this.#discoveredAt = this.#now();
		let result: SessionDiscoveryResult;
		try {
			result = await this.#discover();
		} catch (error) {
			this.#discovery = { ...this.#discovery, error: errorText(error) };
			// Nothing was seen, so nobody is known to be gone.
			this.#runHolderClocks(EVERY_AGENT_KIND);
			this.#touch();
			return this.getState();
		}
		try {
			this.#sessions = result.sessions.slice(0, 200);
			// A registered, live PID takes over. Its eventual exit must still
			// start the normal grace period, even after a very recent call.
			for (const session of this.#sessions) {
				this.#recentClaude.delete(agentSessionKey(session));
			}
			this.#discovery = {
				claude: result.claude,
				codex: result.codex,
				...(result.error ? { error: result.error } : {}),
			};
			// A listed Codex thread was updated recently; its update is the
			// latest sign of it once it drops out of the list.
			for (const session of this.#sessions) {
				this.#recordActivity(
					session,
					Math.min(session.updatedAt ?? this.#now(), this.#now())
				);
			}
			this.#discovered = true;
			this.#runHolderClocks(unseenKinds(result));
			await this.#settleParkedSessions();
			await this.#expireAbandonedClaims();
			this.#pruneTouches();
			await this.#saveActivity(false);
		} catch (error) {
			this.#discovery = { ...this.#discovery, error: errorText(error) };
		}
		this.#touch();
		return this.getState();
	}

	/**
	 * Records that a Codex or other session showed activity at `at`. Claude
	 * sessions are left out: discovery sees their processes.
	 */
	#recordActivity(agent: DeviceHolder, at: number): void {
		if (agent.kind === 'claude') return;
		const key = agentSessionKey(agent);
		const previous = this.#activity.get(key);
		if (previous !== undefined && previous >= at) return;
		// Re-inserted, so insertion order stays oldest first for the bound.
		this.#activity.delete(key);
		this.#activity.set(key, at);
		if (this.#activity.size > MAX_ACTIVITY) {
			const oldest = this.#activity.keys().next().value;
			if (oldest !== undefined) this.#activity.delete(oldest);
		}
		this.#activityDirty = true;
	}

	/** Persists recorded activity at most once a minute, or now when `force`. */
	async #saveActivity(force: boolean): Promise<void> {
		if (!this.#activityDirty) return;
		const now = this.#now();
		if (!force && now - this.#activityWrittenAt < ACTIVITY_WRITE_INTERVAL_MS) {
			return;
		}
		this.#activityDirty = false;
		this.#activityWrittenAt = now;
		try {
			await this.#activityStore.save(this.#activity);
		} catch {
			// Kept in memory; the next save tries again.
			this.#activityDirty = true;
		}
	}

	/**
	 * The last activity of every unconfirmed holder (Codex, other) a lane or
	 * claim names: recorded activity, or the lane's or claim's own stored
	 * times, whichever is later. None until discovery has run, and none for
	 * Codex holders while Codex cannot be read, so a holder that cannot be seen
	 * right now never idles out for it.
	 */
	#lastActivityAt(): ReadonlyMap<string, number> | undefined {
		if (!this.#discovered) return undefined;
		const codexUnseen = this.#discovery.codex === 'unavailable';
		const latest = new Map<string, number>();
		const note = (holder: DeviceHolder, at: number) => {
			if (holder.kind === 'claude') return;
			if (holder.kind === 'codex' && codexUnseen) return;
			const key = agentSessionKey(holder);
			const recorded = latest.get(key) ?? this.#activity.get(key);
			latest.set(key, recorded === undefined ? at : Math.max(recorded, at));
		};
		for (const lane of this.#lanes()) {
			if (lane.agent) {
				note(lane.agent, lane.lastActivityAt ?? lane.startedAt);
			}
		}
		for (const claim of this.#store.claims()) {
			note(claim, claim.claimedAt);
		}
		return latest;
	}

	#livenessInputs(
		now = this.#now(),
		sessions = this.#activeSessions(now)
	): HolderLivenessInputs {
		let clocks: ReadonlyMap<string, number> = this.#missingSince;
		if (this.#pausedClocks.size > 0) {
			// A paused clock reads as having run exactly as long as it had when it
			// paused, so its release never comes closer while it is paused.
			const effective = new Map(this.#missingSince);
			for (const [key, elapsed] of this.#pausedClocks) {
				effective.set(key, now - elapsed);
			}
			clocks = effective;
		}
		const lastActivityAt = this.#lastActivityAt();
		return {
			liveSessionKeys: new Set(sessions.map(agentSessionKey)),
			liveSessions: this.#sessions,
			missingSince: clocks,
			...(lastActivityAt ? { lastActivityAt } : {}),
			now,
		};
	}

	/** Every holder a lane, a claim, or another resource names. */
	#namedHolders(): { holder: DeviceHolder; directory?: string | undefined }[] {
		return [
			...this.#lanes().flatMap((lane) =>
				lane.agent
					? [
							{
								holder: {
									kind: lane.agent.kind,
									sessionId: lane.agent.sessionId,
								},
								directory: lane.worktreePath,
							},
						]
					: []
			),
			...this.#store.claims().map((claim) => ({
				holder: { kind: claim.kind, sessionId: claim.sessionId },
			})),
			...this.#holders(),
		];
	}

	/**
	 * Whether a poll is due while no window is visible: a minute has passed
	 * since discovery last ran, and some holder's clock depends on it. With
	 * nothing held there is nothing to notice, so nothing runs.
	 */
	#hiddenPollDue(): boolean {
		if (
			this.#discoveredAt !== undefined &&
			this.#now() - this.#discoveredAt < HIDDEN_POLL_INTERVAL_MS
		) {
			return false;
		}
		try {
			// A parked session may hold only what is not named here.
			return this.#parked.size > 0 || this.#namedHolders().length > 0;
		} catch {
			// This runs on the timer, outside the refresh's own catch: a holder
			// source that throws must not escape it. Poll anyway, at this slow
			// pace, so a hold whose holder is gone still gets noticed.
			return true;
		}
	}

	/**
	 * Runs one abandonment clock per named holder. A clock starts when its
	 * holder goes missing and is dropped when the holder is live again or
	 * nothing names it any more. While a kind's sessions cannot be seen
	 * (`unseen`), its holders are unknown rather than gone: their running
	 * clocks pause, none start, and paused ones resume where they stopped once
	 * the kind can be seen again.
	 */
	#runHolderClocks(unseen: ReadonlySet<AgentKind>): void {
		const now = this.#now();
		// Only discovery clears clocks. Recent calls count as live while
		// their clock runs, so silence costs one grace period, not two.
		const inputs = this.#livenessInputs(now, this.#sessions);
		const named = new Set<string>();
		for (const { holder, directory } of this.#namedHolders()) {
			const key = holderClockKey(holder, directory);
			if (named.has(key)) continue;
			named.add(key);
			if (resolveHolderLiveness(holder, inputs, directory).live) {
				this.#missingSince.delete(key);
				this.#pausedClocks.delete(key);
				continue;
			}
			const since = this.#missingSince.get(key);
			if (unseen.has(holder.kind)) {
				if (since !== undefined) {
					this.#pausedClocks.set(key, now - since);
					this.#missingSince.delete(key);
				}
				continue;
			}
			const elapsed = this.#pausedClocks.get(key);
			if (elapsed !== undefined) {
				this.#missingSince.set(key, now - elapsed);
				this.#pausedClocks.delete(key);
			} else if (since === undefined) {
				// A lane or claim can be acquired between polls. Count from
				// the owner's call even when this is the first poll to see it.
				this.#missingSince.set(
					key,
					this.#recentClaude.get(key)?.updatedAt ?? now
				);
			}
		}
		for (const clocks of [this.#missingSince, this.#pausedClocks]) {
			for (const key of clocks.keys()) {
				if (!named.has(key)) clocks.delete(key);
			}
		}
	}

	/** Drops claims whose holder has been gone for the hold grace period. */
	async #expireAbandonedClaims(): Promise<void> {
		const inputs = this.#livenessInputs();
		const claims = this.#store.claims();
		const kept: AgentClaim[] = claims.filter((claim) => {
			const liveness = resolveHolderLiveness(
				{ kind: claim.kind, sessionId: claim.sessionId },
				inputs
			);
			// A claim is a hold; it expires on the same clock as every other hold
			// so a device never stays claimed after its lane would have released.
			return (
				liveness.live ||
				liveness.releaseAt === undefined ||
				inputs.now < liveness.releaseAt
			);
		});
		if (kept.length !== claims.length) await this.#store.set(kept);
	}

	#pruneTouches(): void {
		const now = this.#now();
		for (const [key, session] of this.#recentClaude) {
			if (now - session.updatedAt >= DEVICE_HOLD_GRACE_MS)
				this.#recentClaude.delete(key);
		}
		for (const [key, touch] of this.#touches) {
			if (now - touch.lastSeenAt > AGENT_TOUCH_TTL_MS)
				this.#touches.delete(key);
		}
		// Activity this old has ended every idle window it could extend.
		for (const [key, at] of this.#activity) {
			if (now - at <= 2 * UNCONFIRMED_HOLD_IDLE_MS) continue;
			this.#activity.delete(key);
			this.#activityDirty = true;
		}
	}

	#touch(): void {
		this.#revision += 1;
		this.#updatedAt = this.#now();
		const state = this.getState();
		for (const listener of this.#listeners) {
			try {
				listener(state);
			} catch {
				// One failing subscriber must not starve the others.
			}
		}
	}
}
