import type {
	DesktopInterest,
	DesktopState,
	DeviceTools,
} from '../shared/protocol';

// Each frame is self-contained. Even if the previous revision was lost the
// selected detail never depends on an older device or on a renderer-side delta.
export function projectDesktopState(
	state: DesktopState,
	interest: DesktopInterest,
	revision: number,
	empty: DeviceTools
): DesktopState {
	return {
		...state,
		stream: { ...interest, revision },
		devices: state.devices.map((device) => {
			if (device.info.id === interest.deviceId) return device;
			const tools = interest.includeTraffic
				? {
						...empty,
						network: device.tools.network.map(
							({ id, at, url, host, path, state, method }) => ({
								id,
								at,
								url,
								host,
								path,
								state,
								method,
							})
						),
					}
				: empty;
			return { ...device, tools };
		}),
	};
}

export class DesktopStream {
	private revision = 0;
	private bytes?: number;
	private sendMs?: number;
	interest: DesktopInterest;
	private readonly empty: DeviceTools;
	constructor(interest: DesktopInterest, empty: DeviceTools) {
		this.interest = interest;
		this.empty = empty;
	}
	send(state: DesktopState, send: (frame: DesktopState) => void) {
		const frame = projectDesktopState(
			state,
			this.interest,
			++this.revision,
			this.empty
		);
		if (frame.stream) {
			if (this.revision % 20 === 1)
				this.bytes = Buffer.byteLength(JSON.stringify(frame));
			frame.stream.bytes = this.bytes;
			frame.stream.sendMs = this.sendMs;
		}
		const start = performance.now();
		send(frame);
		this.sendMs = performance.now() - start;
	}
}
