import path from 'node:path';
import { z } from 'zod';
import {
	type AppearancePreference,
	appearancePreferenceSchema,
} from '../shared/appearance-protocol';
import { lanePickOrderSchema } from '../shared/lane-protocol';
import {
	DEFAULT_IDLE_SIMULATOR_SHUTDOWN_SETTINGS,
	type IdleSimulatorShutdownSettings,
	idleSimulatorShutdownSettingsSchema,
	keepAwakeSimulatorsSchema,
} from '../shared/simulator-idle-shutdown-protocol';
import { ensurePrivateDirectory, writeFileAtomic } from './private-files';
import { readBoundedText } from './supabase/bounded-read';

const MAX_SETTINGS_BYTES = 64 * 1024;
// 0.3.1 rejects the entire settings file on any unknown key. Leave these
// fields shared across versions, including an operator's idle shutdown opt-out.
const settingsSchema = z.strictObject({
	version: z.literal(1),
	xcodeDeveloperDirectory: z
		.string()
		.min(1)
		.max(4 * 1024)
		.optional(),
	appearance: appearancePreferenceSchema.optional(),
	idleSimulatorShutdown: idleSimulatorShutdownSettingsSchema.optional(),
});
const simulatorSettingsSchema = z.strictObject({
	version: z.literal(1),
	keepAwakeSimulators: keepAwakeSimulatorsSchema.optional(),
	simulatorPickOrder: lanePickOrderSchema.optional(),
});
type DesktopSettings = z.infer<typeof settingsSchema> &
	z.infer<typeof simulatorSettingsSchema>;

/** Each versioned file owns its validation and queue of atomic replacements. */
function settingsFile<T extends { version: 1 }>(
	directory: string,
	name: string,
	schema: z.ZodType<T>
) {
	const file = path.join(directory, `${name}.json`);
	let values = schema.parse({ version: 1 });
	let queue = Promise.resolve();

	return {
		get values() {
			return values;
		},
		async load() {
			values = schema.parse({ version: 1 });
			const read = await readBoundedText(file, MAX_SETTINGS_BYTES, {
				noFollow: true,
			});
			if (read.status === 'missing') return;
			if (read.status !== 'ok')
				throw new Error(`Cannot read ${name} settings.`);
			values = schema.parse(JSON.parse(read.text) as unknown);
		},
		update(patch: Partial<Omit<T, 'version'>>) {
			// Merge at the head of the queue so concurrent changes to different
			// fields survive, and only publish a value once it has been saved.
			queue = queue
				.catch(() => undefined)
				.then(async () => {
					const next = schema.parse(
						Object.fromEntries(
							Object.entries({ ...values, ...patch }).filter(
								([, value]) => value !== undefined
							)
						)
					);
					await ensurePrivateDirectory(directory, 'Desktop settings');
					await writeFileAtomic(file, `${JSON.stringify(next)}\n`, name);
					values = next;
				});
			return queue;
		},
	};
}

export class DesktopSettingsStore {
	readonly #directory: string;
	readonly #desktop;
	readonly #simulators;

	constructor(directory: string) {
		this.#directory = path.resolve(directory);
		this.#desktop = settingsFile(
			this.#directory,
			'settings-v1',
			settingsSchema
		);
		this.#simulators = settingsFile(
			this.#directory,
			'simulator-settings-v1',
			simulatorSettingsSchema
		);
	}

	async load(): Promise<DesktopSettings> {
		await ensurePrivateDirectory(this.#directory, 'Desktop settings');
		// Load these first so Keep awake survives a malformed desktop file.
		// Conversely, a bad Simulator file must not override an idle opt-out,
		// the selected Xcode, or appearance. Reads never replace either file.
		await this.#simulators.load().catch(() => undefined);
		await this.#desktop.load();
		return { ...this.#desktop.values, ...this.#simulators.values };
	}

	get appearance(): AppearancePreference {
		return this.#desktop.values.appearance ?? 'system';
	}

	get idleSimulatorShutdown(): IdleSimulatorShutdownSettings {
		return {
			...(this.#desktop.values.idleSimulatorShutdown ??
				DEFAULT_IDLE_SIMULATOR_SHUTDOWN_SETTINGS),
		};
	}

	/** The Simulators an idle timeout never shuts down, by UDID. */
	get keepAwakeSimulators(): readonly string[] {
		return this.#simulators.values.keepAwakeSimulators ?? [];
	}

	/** The Simulators a new lane tries first, by UDID. */
	get simulatorPickOrder(): readonly string[] {
		return this.#simulators.values.simulatorPickOrder ?? [];
	}

	async setXcodeDeveloperDirectory(value: string | undefined): Promise<void> {
		await this.#desktop.update({ xcodeDeveloperDirectory: value || undefined });
	}

	async setAppearance(value: AppearancePreference): Promise<void> {
		await this.#desktop.update({ appearance: value });
	}

	async setIdleSimulatorShutdown(
		value: IdleSimulatorShutdownSettings
	): Promise<void> {
		await this.#desktop.update({
			idleSimulatorShutdown: idleSimulatorShutdownSettingsSchema.parse(value),
		});
	}

	async setKeepAwakeSimulators(udids: readonly string[]): Promise<void> {
		await this.#simulators.update({
			keepAwakeSimulators:
				udids.length > 0 ? keepAwakeSimulatorsSchema.parse(udids) : undefined,
		});
	}

	async setSimulatorPickOrder(udids: readonly string[]): Promise<void> {
		await this.#simulators.update({
			simulatorPickOrder:
				udids.length > 0 ? lanePickOrderSchema.parse(udids) : undefined,
		});
	}
}
