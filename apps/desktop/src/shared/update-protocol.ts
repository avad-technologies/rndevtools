import { z } from 'zod';

const version = z
	.string()
	.max(32)
	.regex(/^\d+\.\d+\.\d+$/);

// Download locations, installer arguments and raw errors stay in main.
export const updateStateSchema = z.discriminatedUnion('status', [
	z.strictObject({ status: z.literal('idle') }),
	z.strictObject({ status: z.literal('available'), version }),
	z.strictObject({
		status: z.literal('downloading'),
		version,
		percent: z.number().int().min(0).max(100),
	}),
	z.strictObject({ status: z.literal('installing'), version }),
	z.strictObject({
		status: z.literal('failed'),
		version,
		step: z.enum(['download', 'install']),
	}),
]);

export type UpdateState = z.infer<typeof updateStateSchema>;
export type UpdateBridge = {
	getUpdateState: () => Promise<UpdateState>;
	subscribeUpdateState: (listener: (state: UpdateState) => void) => () => void;
	installUpdate: () => Promise<UpdateState>;
};
