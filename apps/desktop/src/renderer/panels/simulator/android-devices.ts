import type {
	AndroidDevice,
	AndroidLane,
	AndroidState,
} from '../../../shared/android-protocol';

export type Row = Omit<AndroidDevice, 'state'> & {
	state: AndroidDevice['state'] | 'disconnected';
	lane?: AndroidLane;
	conflict?: AndroidLane;
};

export function rowsFor(state: AndroidState): Row[] {
	const rows: Row[] = state.devices.map((device) => {
		const lane = state.lanes.find(
			(lane) => lane.avd === device.avd || lane.serial === device.serial
		);
		if (!lane) return device;
		// ADB can recycle a serial and an AVD can be restarted on another port.
		// Never hand an old lane's controls to the replacement transport.
		if (
			lane.serial === device.serial &&
			lane.avd === device.avd &&
			lane.transportId === device.transportId
		) {
			return { ...device, lane };
		}
		return { ...device, conflict: lane };
	});
	for (const lane of state.lanes) {
		if (!rows.some((row) => row.lane === lane)) {
			rows.push({
				avd: lane.avd,
				serial: lane.serial,
				transportId: lane.transportId,
				state: 'disconnected',
				lane,
			});
		}
	}
	return rows;
}

export function rowKey(row: Row) {
	return [
		row.avd,
		row.serial,
		row.transportId,
		row.state === 'disconnected' ? 'disconnected' : 'device',
	].join('/');
}
