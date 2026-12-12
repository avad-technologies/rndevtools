import type { UpdateState } from '../shared/update-protocol';
import { installDesktopRelease } from './desktop-install';
import { type DesktopRelease, findDesktopRelease } from './desktop-release';

const HOUR = 60 * 60 * 1000;

export class DesktopUpdater {
	#state: UpdateState = { status: 'idle' };
	#release: DesktopRelease | undefined;
	#checking = false;
	#busy = false;
	#timer: NodeJS.Timeout | undefined;
	readonly #stop = new AbortController();

	constructor(
		private readonly currentVersion: string,
		private readonly publish: (state: UpdateState) => void,
		private readonly lookup = findDesktopRelease,
		private readonly install = installDesktopRelease
	) {}

	get state(): UpdateState {
		return this.#state;
	}

	#set(state: UpdateState) {
		this.#state = state;
		this.publish(state);
	}

	async check() {
		if (this.#checking || this.#stop.signal.aborted) return;
		this.#checking = true;
		let delay = 6 * HOUR;
		try {
			if (this.#busy) return;
			const next = await this.lookup(this.currentVersion);
			if (this.#busy || this.#stop.signal.aborted) return;
			this.#release = next;
			if (next) this.#set({ status: 'available', version: next.version });
			else if (this.#state.status !== 'idle') this.#set({ status: 'idle' });
		} catch {
			// Offline or rate limited. Keep any known offer and retry later.
			delay = HOUR;
		} finally {
			this.#checking = false;
			clearTimeout(this.#timer);
			if (!this.#stop.signal.aborted) {
				this.#timer = setTimeout(() => void this.check(), delay).unref();
			}
		}
	}

	async request(
		confirm: (version: string) => Promise<boolean>
	): Promise<UpdateState> {
		const release = this.#release;
		const { signal } = this.#stop;
		if (!release || this.#busy || signal.aborted) return this.state;
		this.#busy = true;
		const { version } = release;
		let step: 'download' | 'install' = 'download';
		try {
			if (!(await confirm(version)) || signal.aborted) return this.state;
			const progress = (percent: number) =>
				this.#set({ status: 'downloading', version, percent });
			progress(0);
			await this.install(
				release,
				progress,
				() => {
					step = 'install';
					this.#set({ status: 'installing', version });
				},
				signal
			);
			this.#release = undefined;
			this.#set({ status: 'idle' });
		} catch {
			if (!signal.aborted) this.#set({ status: 'failed', version, step });
		} finally {
			this.#busy = false;
		}
		return this.state;
	}

	stop() {
		this.#stop.abort();
		clearTimeout(this.#timer);
	}
}
