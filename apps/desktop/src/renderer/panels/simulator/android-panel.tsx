import { Button } from '@heroui/react/button';
import { NativeSelect } from '@heroui-pro/react/native-select';
import {
	ChevronDown,
	FolderOpen,
	LoaderCircle,
	LockKeyhole,
	MonitorSmartphone,
	PackagePlus,
	Play,
	Power,
	RefreshCw,
	RotateCcw,
	Smartphone,
	Square,
} from 'lucide-react';
import { useCallback, useEffect, useRef, useState } from 'react';
import {
	ConfirmAction,
	EmptyPanel,
	PanelHeader,
	PanelNotice,
	StatusDot,
} from '@/components/ui';
import type {
	AndroidOperation,
	AndroidResult,
	AndroidState,
} from '../../../shared/android-protocol';
import { type Row, rowKey, rowsFor } from './android-devices';
import { AndroidPreview } from './android-preview';
import './android-panel.css';

function stateTone(state: Row['state']) {
	if (state === 'running') return 'success';
	if (state === 'stopped') return 'default';
	return 'warning';
}

function errorText(error: unknown) {
	return error instanceof Error
		? error.message
		: 'Could not reach the Android emulator service.';
}

export function AndroidPanel() {
	const [state, setState] = useState<AndroidState>();
	const [selection, setSelection] = useState<string>();
	const [directory, setDirectory] = useState('');
	const [progress, setProgress] = useState<string | null>(null);
	const busy = progress !== null;
	const [refreshing, setRefreshing] = useState(false);
	const [error, setError] = useState('');
	const [message, setMessage] = useState('');
	const pending = useRef(false);
	const request = useRef(0);
	const rows = state ? rowsFor(state) : [];
	const selected = rows.find((row) => rowKey(row) === selection);

	// A background inventory request must never replace a newer operation result.
	const refresh = useCallback(async (manual = false) => {
		if (pending.current || document.hidden) return;
		const id = ++request.current;
		if (manual) {
			setRefreshing(true);
			setMessage('');
			setError('');
		}
		const bridge = window.rnDevtools;
		if (!bridge) {
			setState({
				devices: [],
				lanes: [],
				projects: [],
				error:
					'Open RN Devtools on your desktop to connect to Android emulators.',
			});
			setRefreshing(false);
			return;
		}
		try {
			const next = await bridge.getAndroidState();
			if (id !== request.current) return;
			setState(next);
			const first =
				next.devices.find((device) => device.state === 'running') ??
				rowsFor(next)[0];
			if (first) setSelection((current) => current ?? rowKey(first));
		} catch (error) {
			if (id === request.current)
				setState({
					devices: [],
					lanes: [],
					projects: [],
					error: errorText(error),
				});
		} finally {
			if (id === request.current) setRefreshing(false);
		}
	}, []);
	useEffect(() => {
		let timer: number;
		let disposed = false;
		async function poll() {
			await refresh();
			if (!disposed) timer = window.setTimeout(poll, 5000);
		}
		void poll();
		return () => {
			disposed = true;
			++request.current;
			window.clearTimeout(timer);
		};
	}, [refresh]);

	async function run(
		label: string,
		operation: AndroidOperation | 'project' | 'apk'
	) {
		const bridge = window.rnDevtools;
		if (!bridge || pending.current || !selected) return;
		pending.current = true;
		++request.current;
		setRefreshing(false);
		setProgress(label);
		setMessage('');
		setError('');
		try {
			let result: AndroidResult;
			if (operation === 'project') {
				const next = await bridge.selectAndroidProject();
				result = { state: next };
				const added = next.projects.find(
					(path) => !state?.projects.includes(path)
				);
				if (added) setDirectory(added);
			} else if (operation === 'apk') {
				if (!selected.serial) return;
				result = await bridge.selectAndroidApk(
					selected.serial,
					selected.transportId
				);
			} else {
				result = await bridge.runAndroidOperation(operation);
				if (
					operation.operation === 'boot' ||
					operation.operation === 'shutdown'
				) {
					const matches = result.state.devices.filter(
						(device) => device.avd === selected.avd
					);
					if (!result.error && matches.length === 1 && matches[0])
						setSelection(rowKey(matches[0]));
				}
			}
			setState(result.state);
			setError(result.error ?? '');
			setMessage(result.message ?? '');
		} catch (error) {
			setError(errorText(error));
		} finally {
			pending.current = false;
			setProgress(null);
		}
	}

	return (
		<section className="panel-root android-panel">
			<PanelHeader
				title="Android Emulators"
				description="Start Android virtual devices, install a development APK and connect an app directory to its own Metro server. Only local emulators appear here."
				meta={
					state && rows.length
						? `${state.devices.filter((device) => device.state === 'running').length} running`
						: null
				}
				actions={
					<Button
						variant="secondary"
						size="sm"
						isDisabled={busy || refreshing}
						onPress={() => void refresh(true)}
					>
						<RefreshCw className={refreshing ? 'animate-spin' : ''} />
						Refresh
					</Button>
				}
			/>
			{error || state?.error ? (
				<PanelNotice title="Android" tone="danger">
					{error || state?.error}
				</PanelNotice>
			) : null}
			{progress || message ? (
				<div role="status" className="android-feedback">
					{busy ? <LoaderCircle className="animate-spin size-3.5" /> : null}
					{progress || message}
				</div>
			) : null}
			{!state ? (
				<div role="status" className="android-feedback">
					<LoaderCircle className="animate-spin size-3.5" />
					Finding emulators…
				</div>
			) : rows.length === 0 ? (
				<div className="android-empty">
					<EmptyPanel
						icon={<MonitorSmartphone />}
						title={
							state.error
								? 'Check your Android SDK'
								: 'Set up an Android emulator'
						}
						description="In Android Studio, install Android Emulator and Android SDK Platform-Tools in SDK Manager. Open Device Manager, create a virtual device and refresh this list."
					/>
				</div>
			) : (
				<div className="android-grid">
					<nav
						className="android-inventory"
						aria-label="Android virtual devices"
					>
						<h2>Virtual devices</h2>
						{rows.map((row) => (
							<Button
								key={rowKey(row)}
								variant="ghost"
								className="android-row"
								aria-current={row === selected}
								isDisabled={busy}
								onPress={() => {
									setSelection(rowKey(row));
									setMessage('');
									setError('');
								}}
							>
								<Smartphone className="size-4 shrink-0" />
								<span className="min-w-0">
									<strong className="block truncate" title={row.avd}>
										{row.avd}
									</strong>
									<span className="android-status">
										<StatusDot tone={stateTone(row.state)} />
										<span className="capitalize">{row.state}</span>
										{row.lane?.owner ? (
											<LockKeyhole className="size-3" />
										) : null}
									</span>
									{row.serial ? <code>{row.serial}</code> : null}
								</span>
							</Button>
						))}
					</nav>
					{selected ? (
						<>
							<DeviceDetails
								key={`${rowKey(selected)}-${selected.lane?.worktree}-${selected.lane?.port}`}
								row={selected}
								state={state}
								busy={busy}
								run={run}
								worktree={
									state.projects.includes(directory)
										? directory
										: (state.projects[0] ?? '')
								}
								setDirectory={setDirectory}
							/>
							<AndroidPreview
								key={`screen-${rowKey(selected)}-${selected.conflict ? 'blocked' : selected.state}`}
								serial={
									selected.state === 'running' && !selected.conflict
										? selected.serial
										: undefined
								}
								transportId={selected.transportId}
								busy={busy}
								readOnly={!!selected.lane?.owner}
								input={(op) => void run('', op)}
							/>
						</>
					) : (
						<div className="android-empty col-span-2">
							<EmptyPanel
								title="Select an emulator"
								description="The previous device disconnected. Choose a virtual device to continue."
							/>
						</div>
					)}
				</div>
			)}
		</section>
	);
}

function DeviceDetails({
	row,
	state,
	busy,
	run,
	worktree,
	setDirectory,
}: {
	row: Row;
	state: AndroidState;
	busy: boolean;
	run: (
		label: string,
		operation: AndroidOperation | 'project' | 'apk'
	) => Promise<void>;
	worktree: string;
	setDirectory: (path: string) => void;
}) {
	const { avd, lane, serial, transportId } = row;
	const target =
		row.state === 'running' && !row.conflict && serial && transportId
			? { serial, transportId }
			: undefined;
	const assigned = state.lanes.find((item) => item.worktree === worktree);
	const canLaunch = lane?.packageName && lane.scheme && lane.metro === 'ready';
	const stopLane = () => {
		if (lane)
			void run('Stopping lane…', {
				operation: 'down',
				serial: lane.serial,
				transportId: lane.transportId,
			});
	};
	return (
		<div className="android-details">
			<div>
				<h2>{avd}</h2>
				<p className="android-status">
					<StatusDot tone={stateTone(row.state)} />
					<span className="capitalize">{row.state}</span>
					{serial ? <code>{serial}</code> : null}
				</p>
				{row.conflict ? (
					<p>
						Stop the disconnected lane for {row.conflict.avd} (
						{row.conflict.serial}) before using this emulator.
					</p>
				) : row.state === 'stopped' ? (
					<>
						<p>Boot this emulator to install an APK or start a lane.</p>
						<Button
							variant="primary"
							size="sm"
							isDisabled={busy}
							onPress={() =>
								void run('Booting emulator…', { operation: 'boot', avd })
							}
						>
							<Power />
							Boot emulator
						</Button>
					</>
				) : target ? (
					<div className="android-actions">
						<Button
							variant="secondary"
							size="sm"
							isDisabled={busy || !!lane?.owner}
							onPress={() => void run('Installing APK…', 'apk')}
						>
							<PackagePlus />
							Install APK
						</Button>
						<Button
							variant="ghost"
							size="sm"
							isDisabled={busy || !!lane}
							onPress={() =>
								void run('Shutting down emulator…', {
									operation: 'shutdown',
									...target,
								})
							}
						>
							<Power />
							Shut down
						</Button>
					</div>
				) : (
					<p>
						{row.state === 'booting'
							? 'Waiting for Android to finish starting.'
							: row.state === 'disconnected'
								? 'The emulator disconnected. You can still stop its lane.'
								: 'Check this emulator in Android Studio, then refresh to reconnect.'}
					</p>
				)}
			</div>
			{lane ? (
				<div>
					<h3>Android lane</h3>
					<dl>
						<dt>Worktree</dt>
						<dd>
							<code>{lane.worktree}</code>
						</dd>
						<dt>Metro</dt>
						<dd className="android-status">
							<StatusDot
								tone={lane.metro === 'ready' ? 'success' : 'warning'}
							/>
							<span className="capitalize">{lane.metro}</span>
							<code>:{lane.port}</code>
						</dd>
						{lane.packageName ? (
							<>
								<dt>Package</dt>
								<dd>
									<code>{lane.packageName}</code>
								</dd>
							</>
						) : null}
						{lane.scheme ? (
							<>
								<dt>Scheme</dt>
								<dd>
									<code>{lane.scheme}</code>
								</dd>
							</>
						) : null}
					</dl>
					{lane.owner ? (
						<p>
							<LockKeyhole className="inline size-3.5" /> {lane.owner} controls
							this lane. {target ? 'Screen access is view only.' : null}
						</p>
					) : target ? (
						<>
							<div className="android-actions">
								<Button
									variant="primary"
									size="sm"
									isDisabled={busy || !canLaunch}
									onPress={() =>
										void run('Launching app…', {
											operation: 'launch',
											...target,
										})
									}
								>
									<Play />
									Launch app
								</Button>
								<ConfirmAction
									triggerLabel="Restart app"
									title="Restart the Android app?"
									description="The app will close and reopen on this emulator. Unsaved changes may be lost."
									confirmLabel="Restart app"
									triggerIcon={<RotateCcw />}
									isDisabled={busy || !canLaunch}
									onConfirm={() =>
										void run('Restarting app…', {
											operation: 'launch',
											...target,
											restart: true,
										})
									}
								/>
							</div>
							{!lane.packageName || !lane.scheme ? (
								<p>
									Set <code>lane.android.package</code> and{' '}
									<code>lane.android.scheme</code> in{' '}
									<code>.rndevtools.json</code>, then start a new lane.
								</p>
							) : lane.metro === 'starting' ? (
								<p>Waiting for Metro to start.</p>
							) : lane.metro === 'stopped' ? (
								<p>Metro stopped. Stop this lane and start it again.</p>
							) : null}
						</>
					) : null}
					{target ? (
						<p>Stop the lane before shutting down this emulator.</p>
					) : null}
					{lane.owner ? (
						<Button
							variant="secondary"
							size="sm"
							isDisabled={busy}
							onPress={stopLane}
						>
							<Square />
							Stop lane
						</Button>
					) : (
						<ConfirmAction
							triggerVariant="secondary"
							triggerLabel="Stop lane"
							title="Stop this Android lane?"
							description={`Stop Metro on port ${lane.port} and release the lane for ${avd}.`}
							confirmLabel="Stop lane"
							triggerIcon={<Square />}
							isDisabled={busy}
							onConfirm={stopLane}
						/>
					)}
				</div>
			) : target ? (
				<div>
					<h3>Start an Android lane</h3>
					<p>
						Run Metro on a dedicated port for this app directory. Install your
						development APK before launching the app.
					</p>
					{state.projects.length ? (
						<>
							<NativeSelect fullWidth>
								<NativeSelect.Trigger
									aria-label="Android app directory"
									disabled={busy}
									value={worktree}
									title={worktree}
									onChange={(event) => setDirectory(event.currentTarget.value)}
								>
									{state.projects.map((path) => (
										<NativeSelect.Option key={path} value={path}>
											{path}
										</NativeSelect.Option>
									))}
									<NativeSelect.Indicator>
										<ChevronDown className="size-3" />
									</NativeSelect.Indicator>
								</NativeSelect.Trigger>
							</NativeSelect>
							{assigned ? (
								<p>
									This app directory already has a lane on {assigned.serial}.
								</p>
							) : null}
						</>
					) : null}
					<div className="android-actions">
						{worktree ? (
							<Button
								variant="primary"
								size="sm"
								isDisabled={busy || !!assigned}
								onPress={() =>
									void run('Starting Metro…', {
										operation: 'up',
										...target,
										worktree,
										launch: false,
									})
								}
							>
								<Play />
								Start lane
							</Button>
						) : null}
						<Button
							variant={worktree ? 'ghost' : 'secondary'}
							size="sm"
							isDisabled={busy}
							onPress={() => void run('Choosing directory…', 'project')}
						>
							<FolderOpen />
							{worktree ? 'Browse…' : 'Choose app directory'}
						</Button>
					</div>
				</div>
			) : null}
		</div>
	);
}
