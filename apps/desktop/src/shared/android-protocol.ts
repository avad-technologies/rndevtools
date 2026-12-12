import { z } from 'zod';
import { laneSchemeSchema } from './lane-protocol';

export const androidAvdSchema = z
	.string()
	.regex(/^[A-Za-z0-9_][A-Za-z0-9_.-]{0,127}$/);
export const androidSerialSchema = z
	.string()
	.regex(/^emulator-[1-9][0-9]{3,4}$/)
	.refine((value) => Number(value.slice(9)) <= 65535);
export const androidTransportSchema = z.string().regex(/^[1-9][0-9]{0,19}$/);
export const androidPackageSchema = z
	.string()
	.max(255)
	.regex(/^[a-zA-Z][a-zA-Z0-9_]*(?:\.[a-zA-Z][a-zA-Z0-9_]*)+$/);
export const androidPathSchema = z
	.string()
	.min(2)
	.max(1024)
	.startsWith('/')
	.refine((value) => !/\p{Cc}/u.test(value));
const androidDeviceSchema = z.strictObject({
	avd: androidAvdSchema,
	serial: androidSerialSchema.optional(),
	transportId: androidTransportSchema.optional(),
	state: z.enum(['running', 'booting', 'offline', 'stopped']),
});
export type AndroidDevice = z.infer<typeof androidDeviceSchema>;
export const androidLaneSchema = z.strictObject({
	worktree: androidPathSchema,
	transportId: androidTransportSchema,
	serial: androidSerialSchema,
	avd: androidAvdSchema,
	port: z.number().int().min(8400).max(8499),
	metro: z.enum(['starting', 'ready', 'stopped']),
	packageName: androidPackageSchema.optional(),
	scheme: laneSchemeSchema.optional(),
	owner: z.string().min(1).max(128).optional(),
});
export type AndroidLane = z.infer<typeof androidLaneSchema>;
export const androidStateSchema = z.strictObject({
	devices: z.array(androidDeviceSchema).max(256),
	lanes: z.array(androidLaneSchema).max(100),
	projects: z.array(androidPathSchema).max(128),
	error: z.string().max(1024).optional(),
});
export type AndroidState = z.infer<typeof androidStateSchema>;

const ratio = z.number().min(0).max(1);
const tap = { kind: z.literal('tap'), x: ratio, y: ratio };
const swipe = {
	kind: z.literal('swipe'),
	fromX: ratio,
	fromY: ratio,
	toX: ratio,
	toY: ratio,
	durationMs: z.number().int().min(50).max(5000),
};
const key = { kind: z.enum(['home', 'back']) };
export const androidInputSchema = z.union([
	z.strictObject(tap),
	z.strictObject(swipe),
	z.strictObject(key),
]);
export type AndroidInput = z.infer<typeof androidInputSchema>;

const device = {
	serial: androidSerialSchema,
	transportId: androidTransportSchema.optional(),
};
export const androidApkTargetSchema = z.strictObject(device);
const input = { operation: z.literal('input'), ...device };
export const androidOperationSchema = z.union([
	z.strictObject({ operation: z.literal('boot'), avd: androidAvdSchema }),
	z
		.strictObject({
			operation: z.literal('up'),
			worktree: androidPathSchema,
			serial: androidSerialSchema.optional(),
			transportId: androidTransportSchema.optional(),
			avd: androidAvdSchema.optional(),
			launch: z.boolean().optional(),
			restart: z.boolean().optional(),
		})
		.refine(
			(value) =>
				!(value.avd && value.serial) &&
				(!value.transportId || !!value.serial) &&
				!(value.launch === false && value.restart)
		),
	z.strictObject({
		operation: z.literal('launch'),
		...device,
		restart: z.boolean().optional(),
	}),
	z.strictObject({
		operation: z.enum(['down', 'shutdown', 'capture']),
		...device,
	}),
	z.strictObject({ ...input, ...tap }),
	z.strictObject({ ...input, ...swipe }),
	z.strictObject({ ...input, ...key }),
]);
export type AndroidOperation = z.infer<typeof androidOperationSchema>;
export const androidResultSchema = z.strictObject({
	state: androidStateSchema,
	message: z.string().max(1024).optional(),
	error: z.string().max(1024).optional(),
	image: z
		.string()
		.max(12 * 1024 * 1024)
		.startsWith('data:image/png;base64,')
		.optional(),
});
export type AndroidResult = z.infer<typeof androidResultSchema>;
export type AndroidBridge = {
	getAndroidState: () => Promise<AndroidState>;
	runAndroidOperation: (operation: AndroidOperation) => Promise<AndroidResult>;
	selectAndroidProject: () => Promise<AndroidState>;
	selectAndroidApk: (
		serial: string,
		transportId?: string
	) => Promise<AndroidResult>;
};

// CLI selectors can use app paths. Only the native picker can grant the renderer
// a directory or APK, so these variants never appear on the preload bridge.
const target = z.union([
	z.strictObject({ serial: androidSerialSchema }),
	z.strictObject({ worktreePath: androidPathSchema }),
]);
export const androidCommandSchema = z
	.strictObject({
		kind: z.literal('android'),
		operation: z.enum([
			'ls',
			'boot',
			'up',
			'down',
			'status',
			'launch',
			'shutdown',
			'capture',
			'input',
			'install',
		]),
		avd: androidAvdSchema.optional(),
		serial: androidSerialSchema.optional(),
		worktreePath: androidPathSchema.optional(),
		apkPath: androidPathSchema.optional(),
		launch: z.boolean().optional(),
		restart: z.boolean().optional(),
		inputKind: z.enum(['tap', 'swipe', 'back', 'home']).optional(),
		x: ratio.optional(),
		y: ratio.optional(),
		fromX: ratio.optional(),
		fromY: ratio.optional(),
		toX: ratio.optional(),
		toY: ratio.optional(),
		durationMs: swipe.durationMs.optional(),
	})
	.refine(({ kind, operation, ...fields }) => {
		switch (operation) {
			case 'ls':
				return Object.keys(fields).length === 0;
			case 'status':
			case 'down':
				return target.safeParse(fields).success;
			case 'launch': {
				const { restart, ...selector } = fields;
				return target.safeParse(selector).success;
			}
			case 'install':
				return (
					z
						.strictObject({
							serial: androidSerialSchema,
							apkPath: androidPathSchema,
						})
						.safeParse(fields).success &&
					fields.apkPath?.toLowerCase().endsWith('.apk')
				);
			case 'input': {
				const { inputKind, ...rest } = fields;
				return androidOperationSchema.safeParse({
					operation,
					kind: inputKind,
					...rest,
					...(inputKind === 'swipe' && rest.durationMs === undefined
						? { durationMs: 300 }
						: {}),
				}).success;
			}
			case 'up': {
				const { worktreePath, ...rest } = fields;
				return androidOperationSchema.safeParse({
					operation,
					worktree: worktreePath,
					...rest,
				}).success;
			}
			default:
				return androidOperationSchema.safeParse({ operation, ...fields })
					.success;
		}
	}, 'Invalid Android operation or target. Use an exact emulator serial or an absolute app directory.');
export type AndroidCommand = z.infer<typeof androidCommandSchema>;
