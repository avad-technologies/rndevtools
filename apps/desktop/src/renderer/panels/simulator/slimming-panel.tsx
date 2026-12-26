import { AlertDialog } from '@heroui/react/alert-dialog';
import { Button } from '@heroui/react/button';
import { Input } from '@heroui/react/input';
import { NativeSelect } from '@heroui-pro/react/native-select';
import {
	Activity,
	BadgeCheck,
	Ban,
	ChevronDown,
	CircleAlert,
	CircleMinus,
	ClipboardCheck,
	Cpu,
	Gauge,
	HardDriveDownload,
	HeartPulse,
	History,
	ListRestart,
	RefreshCw,
	RotateCcw,
	ShieldAlert,
	SlidersHorizontal,
	Undo2,
} from 'lucide-react';
import { useEffect, useMemo, useState } from 'react';
import { SimulatorSwitch } from '@/components/simulator-switch';
import {
	DenseVirtualList,
	formatBytes,
	limitSelection,
	SimulatorMetric,
} from '@/components/simulator-ui';
import {
	ConfirmAction,
	Disclosure,
	EmptyPanel,
	InfoPopover,
	KeyValue,
	PanelHeader,
	PanelNotice,
	StatusPill,
	Toolbar,
} from '@/components/ui';
import {
	allSelectedCheckpointsAvailable,
	allSelectedNeedAttention,
	lostSlimming,
	MAX_BATCH_SIZE,
	managedOverrideUdids,
	restoreAndDisableInput,
	slimmingActionBlocks,
	type UnknownTupleAcknowledgement,
	unknownCompatibilityBinding,
} from '@/simulator/slimming-ui-model';
import { useSimulatorRuntime } from '@/state/simulator-runtime';
import {
	type SlimmingActionInput,
	useSlimmingRuntime,
} from '@/state/slimming-runtime';
import {
	SLIMMING_CONFIRMATIONS,
	SLIMMING_EXPERIMENTAL_ACKNOWLEDGEMENT,
	type SlimmingCondition,
	type SlimmingDoctorResult,
	type SlimmingJob,
	type SlimmingPlan,
	type SlimmingProfile,
	type SlimmingSimulator,
	type SlimmingSimulatorStatus,
} from '../../../shared/slimming-protocol';

const DEVICE_STATES: Record<SlimmingSimulator['state'], string> = {
	booted: 'Running',
	shutdown: 'Off',
	booting: 'Starting',
	'shutting-down': 'Stopping',
	creating: 'Creating',
	unknown: 'Unknown',
};
const DEFAULT_DOCTOR_CAPABILITIES = [
	'push-notifications',
	'storekit',
	'healthkit',
	'universal-links',
	'photo-library',
] as const;

export function SlimmingPanel() {
	const simulatorRuntime = useSimulatorRuntime();
	const {
		state,
		isBridgeAvailable,
		isLoading,
		runtimeError,
		refresh,
		setEnabled,
		acknowledgeCompatibility,
		runAction,
		cancelJob,
	} = useSlimmingRuntime();
	const [selectedProfileId, setSelectedProfileId] = useState('');
	const [selectedUdids, setSelectedUdids] = useState<string[]>([]);
	const [disableDialogOpen, setDisableDialogOpen] = useState(false);

	useEffect(() => {
		if (state.profiles.some((profile) => profile.id === selectedProfileId))
			return;
		setSelectedProfileId(state.profiles[0]?.id ?? '');
	}, [selectedProfileId, state.profiles]);

	// The first booted simulator can be another agent's lane. Only the
	// operator selects targets, and a refresh never silently adds a device.
	useEffect(() => {
		const visible = new Set(
			state.simulators.map((simulator) => simulator.udid)
		);
		setSelectedUdids((current) => {
			const retained = current.filter((udid) => visible.has(udid));
			return retained.length === current.length ? current : retained;
		});
	}, [state.simulators]);

	const targets = useMemo(
		() =>
			state.simulators.toSorted(
				(left, right) =>
					Number(right.state === 'booted') - Number(left.state === 'booted')
			),
		[state.simulators]
	);
	const runtimeNames = useMemo(
		() =>
			new Map(
				simulatorRuntime.state.runtimes.map((runtime) => [
					runtime.identifier,
					runtime.name,
				])
			),
		[simulatorRuntime.state.runtimes]
	);
	const selectedProfile =
		state.profiles.find((profile) => profile.id === selectedProfileId) ?? null;
	const selectedSimulators = targets.filter((simulator) =>
		selectedUdids.includes(simulator.udid)
	);
	const selectable = targets.filter(
		(device) =>
			device.isAvailable &&
			(device.state === 'shutdown' || device.state === 'booted')
	);
	const batch = selectable.slice(0, MAX_BATCH_SIZE);
	const hasSelection = selectedUdids.length > 0;
	const canInspect =
		isBridgeAvailable &&
		state.helper.readOnlyAvailable &&
		selectedUdids.length > 0 &&
		selectedUdids.every((udid) =>
			selectable.some((device) => device.udid === udid)
		);
	const selectedStatuses = selectedUdids
		.map((udid) => state.statusBySimulator[udid])
		.filter((status): status is SlimmingSimulatorStatus => Boolean(status));
	const selectedPlans = selectedUdids
		.map((udid) => state.previewBySimulator[udid])
		.filter((plan): plan is SlimmingPlan =>
			Boolean(plan && plan.profileId === selectedProfileId)
		);
	const currentMetricSamples = selectedUdids
		.map((udid) => simulatorRuntime.state.metrics.byDevice[udid])
		.filter(
			(metrics): metrics is NonNullable<typeof metrics> =>
				metrics !== undefined &&
				!metrics.error &&
				simulatorRuntime.state.devices.some(
					(device) =>
						device.udid === metrics.deviceUdid && device.state === 'booted'
				)
		);
	const hasCompleteCurrentMetrics =
		selectedUdids.length > 0 &&
		currentMetricSamples.length === selectedUdids.length;
	const currentMemoryBytes = hasCompleteCurrentMetrics
		? currentMetricSamples.reduce(
				(sum, metrics) => sum + metrics.memoryBytes,
				0
			)
		: null;
	const currentProcessCount = hasCompleteCurrentMetrics
		? currentMetricSamples.reduce(
				(sum, metrics) => sum + metrics.processCount,
				0
			)
		: null;
	const categoryById = useMemo(
		() => new Map(state.categories.map((category) => [category.id, category])),
		[state.categories]
	);
	const profileCategories = selectedProfile
		? selectedProfile.categoryIds
				.map((id) => categoryById.get(id))
				.filter((category) => category !== undefined)
		: [];
	const changingServices = selectedPlans.reduce(
		(total, plan) =>
			total + plan.toDisableServiceIds.length + plan.toEnableServiceIds.length,
		0
	);
	const selectedUnknownTupleBinding =
		unknownCompatibilityBinding(selectedStatuses);
	const plansReady =
		selectedUdids.length > 0 &&
		selectedPlans.length === selectedUdids.length &&
		selectedPlans.every(
			(plan) => plan.profileId === selectedProfileId && plan.executable
		);
	const mutationAvailable =
		isBridgeAvailable &&
		state.helper.status === 'available' &&
		!state.helper.error &&
		!state.helper.mutationUnavailableReason &&
		state.setting.experimentalMutationsEnabled;
	const canApply =
		mutationAvailable &&
		canInspect &&
		Boolean(selectedProfile) &&
		plansReady &&
		!selectedUnknownTupleBinding;
	const managedUdids = managedOverrideUdids(state.statusBySimulator);
	const managedStatuses = managedUdids
		.map((udid) => state.statusBySimulator[udid])
		.filter((status): status is SlimmingSimulatorStatus => Boolean(status));
	const needsAttention = selectedStatuses.filter(
		(status) => status.condition === 'needs-attention'
	).length;

	const submit = (action: SlimmingActionInput, successMessage: string) =>
		void runAction(action, { successMessage });

	return (
		<section className="panel-root">
			<SlimmingDisableDialog
				isOpen={disableDialogOpen}
				managedStatuses={managedStatuses}
				managedUdids={managedUdids}
				restoreBlock={
					state.helper.mutationUnavailableReason ??
					state.helper.error ??
					slimmingActionBlocks(managedUdids, state).restore
				}
				onLeaveOverrides={() =>
					void setEnabled({
						enabled: false,
						disposition: 'leave-overrides-in-place',
					})
				}
				onOpenChange={setDisableDialogOpen}
				onRestore={async (typedAcknowledgement) => {
					const binding = unknownCompatibilityBinding(managedStatuses);
					const validated = restoreAndDisableInput(
						managedUdids,
						binding,
						typedAcknowledgement
					);
					if (!validated) return;
					if (binding) {
						const acknowledgement = await acknowledgeCompatibility({
							simulatorUdids: managedUdids,
							acknowledgement: typedAcknowledgement,
						});
						if (!acknowledgement.accepted) return;
					}
					const request = restoreAndDisableInput(managedUdids, null, '');
					if (request) await setEnabled(request);
				}}
			/>
			<PanelHeader
				actions={
					<div className="sim-slimming-header-actions">
						<SimulatorSwitch
							aria-label="Enable SimSlim"
							isDisabled={
								!isBridgeAvailable ||
								(!state.setting.experimentalMutationsEnabled &&
									(state.helper.status !== 'available' ||
										Boolean(
											state.helper.error ||
												state.helper.mutationUnavailableReason
										)))
							}
							isSelected={state.setting.experimentalMutationsEnabled}
							onChange={(selected) => {
								if (selected) {
									void setEnabled({ enabled: true });
									return;
								}
								if (managedUdids.length === 0) {
									void setEnabled({
										enabled: false,
										disposition: 'leave-overrides-in-place',
									});
									return;
								}
								setDisableDialogOpen(true);
							}}
						>
							<span className="sim-slimming-switch-label">Enable SimSlim</span>
						</SimulatorSwitch>
						<Button
							aria-label="Refresh Simulator Slimming state"
							isDisabled={!isBridgeAvailable || isLoading}
							isIconOnly
							size="sm"
							variant="secondary"
							onPress={() => void refresh()}
						>
							<RefreshCw
								className={`h-3.5 w-3.5 ${isLoading ? 'animate-spin' : ''}`}
							/>
						</Button>
					</div>
				}
				description="Turn off background services on a test simulator. Preview a profile before applying it. Changes are experimental and may restart the simulator."
				meta={
					<HelperStatus
						status={state.helper.status}
						catalog={state.helper.catalogVersion}
						previewOnly={Boolean(
							state.helper.mutationUnavailableReason || state.helper.error
						)}
					/>
				}
				title="SimSlim"
			/>
			{runtimeError ? (
				<PanelNotice title="Slimming helper unavailable." tone="danger">
					{runtimeError}
				</PanelNotice>
			) : null}
			{state.helper.error ? (
				<PanelNotice title="Native helper reported an error." tone="danger">
					{state.helper.error}
				</PanelNotice>
			) : null}
			{state.setting.warning ? (
				<PanelNotice title="Managed overrides remain in place." tone="warning">
					{state.setting.warning}
				</PanelNotice>
			) : null}
			{lostSlimming(state).map(({ profile, simulators }) => (
				<div
					className="offline-banner action-banner"
					key={profile.id}
					role="status"
				>
					<CircleAlert aria-hidden="true" className="h-3.5 w-3.5 shrink-0" />
					<span className="action-banner-text">
						<strong>
							No longer slimmed: {simulators.map(({ name }) => name).join(', ')}
							.
						</strong>{' '}
						macOS turned the services back on, which an update can do. Preview
						and apply {profile.name} to turn them off again.
					</span>
					<span className="action-banner-actions">
						<Button
							size="sm"
							variant="ghost"
							onPress={() => {
								setSelectedProfileId(profile.id);
								setSelectedUdids(simulators.map(({ udid }) => udid));
							}}
						>
							Select {simulators.length === 1 ? 'it' : 'them'}
						</Button>
					</span>
				</div>
			))}
			<Toolbar>
				<div className="sim-toolbar-field">
					<span>Profile</span>
					<NativeSelect
						className="sim-slimming-profile-select"
						fullWidth={false}
					>
						<NativeSelect.Trigger
							aria-label="Slimming profile"
							disabled={state.profiles.length === 0}
							value={selectedProfileId}
							onChange={(event) => {
								setSelectedProfileId(event.currentTarget.value);
							}}
						>
							{state.profiles.length === 0 ? (
								<NativeSelect.Option value="">
									No profiles available
								</NativeSelect.Option>
							) : null}
							{state.profiles.map((profile) => (
								<NativeSelect.Option key={profile.id} value={profile.id}>
									{profile.name}
								</NativeSelect.Option>
							))}
							<NativeSelect.Indicator>
								<ChevronDown className="h-3 w-3" />
							</NativeSelect.Indicator>
						</NativeSelect.Trigger>
					</NativeSelect>
				</div>
				<span className="sim-toolbar-spacer" />
				<Button
					isDisabled={!canInspect || !selectedProfile}
					size="sm"
					variant={plansReady ? 'secondary' : 'primary'}
					onPress={() =>
						submit(
							{
								kind: 'profile.preview',
								profileId: selectedProfileId,
								simulatorUdids: selectedUdids,
							},
							'Profile preview completed.'
						)
					}
				>
					<ClipboardCheck className="h-3.5 w-3.5" /> Preview changes
				</Button>
				<Button
					isDisabled={!canInspect || !selectedProfile}
					size="sm"
					variant="ghost"
					onPress={() =>
						submit(
							{
								kind: 'profile.verify',
								profileId: selectedProfileId,
								simulatorUdids: selectedUdids,
							},
							'Profile verification completed.'
						)
					}
				>
					<BadgeCheck className="h-3.5 w-3.5" /> Check profile
				</Button>
			</Toolbar>
			<div className="sim-metric-grid">
				<SimulatorMetric
					detail={`of ${selectable.length} available`}
					icon={<Gauge className="h-3.5 w-3.5" />}
					label="Selected"
					value={String(selectedUdids.length)}
				/>
				<SimulatorMetric
					detail={
						currentMemoryBytes === null
							? 'Running devices only'
							: 'In use by selection'
					}
					icon={<Cpu className="h-3.5 w-3.5" />}
					label="Memory now"
					value={
						currentMemoryBytes === null ? '—' : formatBytes(currentMemoryBytes)
					}
				/>
				<SimulatorMetric
					detail={plansReady ? 'Planned changes' : 'Preview required'}
					icon={<HardDriveDownload className="h-3.5 w-3.5" />}
					label="Services"
					value={plansReady ? String(changingServices) : '—'}
				/>
				<SimulatorMetric
					detail={
						needsAttention === 1
							? 'device needs attention'
							: 'devices need attention'
					}
					icon={<ShieldAlert className="h-3.5 w-3.5" />}
					label="Recovery"
					tone={needsAttention > 0 ? 'warning' : 'default'}
					value={String(needsAttention)}
				/>
			</div>
			{state.simulators.length === 0 ? (
				<div className="sim-slimming-empty panel-scroll min-h-0 flex-1">
					<EmptyPanel
						compact
						description="Create a test device in Simulators, then refresh SimSlim."
						icon={<Activity className="h-5 w-5" />}
						title="No Simulator slimming targets"
					/>
				</div>
			) : (
				<div className="sim-slimming-layout">
					<section className="sim-surface sim-slimming-targets">
						<header className="sim-surface-header">
							<div>
								<h2>Simulator targets</h2>
							</div>
							<Button
								isDisabled={!hasSelection && batch.length === 0}
								size="sm"
								variant="ghost"
								onPress={() => {
									setSelectedUdids(
										hasSelection ? [] : batch.map((simulator) => simulator.udid)
									);
								}}
							>
								{hasSelection
									? 'Clear selection'
									: selectable.length > MAX_BATCH_SIZE
										? `Select first ${MAX_BATCH_SIZE}`
										: 'Select all available'}
							</Button>
						</header>
						{selectedUdids.length === MAX_BATCH_SIZE && (
							<p className="sim-inline-note" role="status">
								{MAX_BATCH_SIZE} selected. Deselect one before adding another.
							</p>
						)}
						<DenseVirtualList
							ariaLabel="Simulator slimming targets"
							className="sim-slimming-target-list"
							dependencies={[state.statusBySimulator, runtimeNames]}
							items={targets}
							getId={(simulator) => simulator.udid}
							rowHeight={62}
							textValue={(simulator) =>
								`${simulator.name} ${simulator.udid.slice(0, 8)}`
							}
							selectedIds={selectedUdids}
							onSelectedIdsChange={(ids) =>
								setSelectedUdids((current) =>
									limitSelection(current, ids, MAX_BATCH_SIZE)
								)
							}
							renderItem={(simulator) => {
								const status = state.statusBySimulator[simulator.udid];
								return (
									<>
										<div className="sim-list-copy">
											<strong>{simulator.name}</strong>
											<span title={simulator.udid}>
												{runtimeNames.get(simulator.runtimeIdentifier) ??
													simulator.runtimeIdentifier
														.replace('com.apple.CoreSimulator.SimRuntime.', '')
														.replace('-', ' ')
														.replaceAll('-', '.')}{' '}
												·{' '}
												{simulator.isAvailable
													? DEVICE_STATES[simulator.state]
													: 'Unavailable'}{' '}
												· {simulator.udid.slice(0, 8)}
											</span>
										</div>
										{status &&
										(status.lostProfileId ||
											['needs-attention', 'drifted', 'partial'].includes(
												status.condition
											)) ? (
											<ConditionPill status={status} />
										) : null}
									</>
								);
							}}
						/>
					</section>
					<section className="sim-surface panel-scroll">
						<ProfileWorkspace
							canApply={canApply}
							canInspect={canInspect}
							categories={profileCategories}
							cancelJob={(jobId) => void cancelJob(jobId)}
							currentMemoryBytes={currentMemoryBytes}
							currentProcessCount={currentProcessCount}
							mutationAvailable={mutationAvailable}
							onRun={submit}
							plans={selectedPlans}
							profile={selectedProfile}
							selectedSimulators={selectedSimulators}
							selectedStatuses={selectedStatuses}
							selectedUdids={selectedUdids}
							state={state}
							onAcknowledgeUnknownTuple={async (acknowledgement) => {
								if (acknowledgement.binding !== selectedUnknownTupleBinding)
									return;
								await acknowledgeCompatibility({
									simulatorUdids: selectedUdids,
									acknowledgement: acknowledgement.value,
								});
							}}
							unknownTupleBinding={selectedUnknownTupleBinding}
						/>
					</section>
				</div>
			)}
		</section>
	);
}

function ProfileWorkspace({
	profile,
	categories,
	selectedUdids,
	selectedSimulators,
	selectedStatuses,
	plans,
	currentMemoryBytes,
	currentProcessCount,
	mutationAvailable,
	canApply,
	canInspect,
	unknownTupleBinding,
	onAcknowledgeUnknownTuple,
	state,
	onRun,
	cancelJob,
}: {
	profile: SlimmingProfile | null;
	categories: Array<{
		id: string;
		name: string;
		description: string;
		downside: string;
	}>;
	selectedUdids: string[];
	selectedSimulators: SlimmingSimulator[];
	selectedStatuses: SlimmingSimulatorStatus[];
	plans: SlimmingPlan[];
	currentMemoryBytes: number | null;
	currentProcessCount: number | null;
	mutationAvailable: boolean;
	canApply: boolean;
	canInspect: boolean;
	unknownTupleBinding: string | null;
	onAcknowledgeUnknownTuple: (
		acknowledgement: UnknownTupleAcknowledgement
	) => void | Promise<void>;
	state: ReturnType<typeof useSlimmingRuntime>['state'];
	onRun: (action: SlimmingActionInput, successMessage: string) => void;
	cancelJob: (jobId: string) => void;
}) {
	if (!profile) {
		return (
			<EmptyPanel
				description="The signed helper did not publish a profile catalog. Refresh after helper verification completes."
				icon={<Ban className="h-5 w-5" />}
				title="No slimming profiles available"
			/>
		);
	}
	const hasUnknownTuple = Boolean(unknownTupleBinding);
	const unknownTupleReady = !hasUnknownTuple;
	const blocks = slimmingActionBlocks(selectedUdids, state);
	const blockedPreview = plans.find((plan) => !plan.executable);
	const targetCount = `${selectedUdids.length} simulator${selectedUdids.length === 1 ? '' : 's'}`;
	const canChange = mutationAvailable && canInspect && unknownTupleReady;
	const issues = new Set<string>();
	if (selectedUdids.length > 0 && !canInspect) {
		issues.add(
			'Select available simulators that are running or shut down. Refresh when a simulator finishes starting or stopping.'
		);
	} else if (selectedUdids.length > 0) {
		if (blockedPreview)
			issues.add(
				blockedPreview.blockedReason ??
					'This profile cannot be applied to every selected simulator.'
			);
		if (mutationAvailable) {
			if (!blockedPreview && blocks.apply) issues.add(blocks.apply);
			if (blocks.undo) issues.add(blocks.undo);
			if (blocks.restore) issues.add(blocks.restore);
		}
	}
	const canUndo =
		canChange &&
		!blocks.undo &&
		allSelectedCheckpointsAvailable(selectedUdids, state.statusBySimulator);
	// Offered where the needs-attention state shows; main asks before it runs.
	const canForget =
		state.helper.status === 'available' &&
		allSelectedNeedAttention(selectedUdids, state.statusBySimulator);

	return (
		<div className="sim-slimming-workspace">
			<header className="sim-report-heading">
				<div>
					<div className="flex items-center gap-2">
						<h2>{profile.name}</h2>
						{Boolean(profile.preservedServiceIds?.length) && (
							<InfoPopover label="Services kept enabled">
								<p className="mt-2">
									These services stay enabled because they remained registered
									after reboot during iOS 26.5 testing:
								</p>
								<ul className="mt-2 space-y-1 font-mono text-[12px] break-all">
									{profile.preservedServiceIds?.map((serviceId) => (
										<li key={serviceId}>{serviceId}</li>
									))}
								</ul>
							</InfoPopover>
						)}
					</div>
					<span>{profile.description}</span>
				</div>
				<StatusPill tone={profile.experimental ? 'warning' : 'default'}>
					{profile.experimental ? 'Experimental' : 'Built-in profile'}
				</StatusPill>
			</header>

			<section className="sim-slimming-action-card">
				<div className="sim-slimming-action-copy">
					<strong>
						{selectedUdids.length === 0
							? 'Select a test simulator'
							: `${targetCount} selected`}
					</strong>
					<span>
						{selectedUdids.length === 0
							? `Choose up to ${MAX_BATCH_SIZE} simulators from the list, then preview changes.`
							: plans.length === selectedUdids.length
								? `Services to disable: ${plans.reduce((sum, plan) => sum + plan.toDisableServiceIds.length, 0)} · Restore: ${plans.reduce((sum, plan) => sum + plan.toEnableServiceIds.length, 0)}${plans.some((plan) => plan.requiresReboot) ? ' · Restart required' : ''}`
								: 'Preview changes before applying this profile.'}
					</span>
				</div>
				{selectedSimulators.some((device) => device.state === 'shutdown') ? (
					<span className="mt-1 block text-xs text-muted">
						Preview and feature checks temporarily start shut-down simulators.
					</span>
				) : null}
				{selectedUdids.length > 0 && (
					<div className="sim-action-row sim-slimming-action-buttons">
						<ConfirmAction
							confirmLabel="Apply profile"
							description={`SimSlim will save a checkpoint and apply ${profile.name} to ${targetCount}. You may need to confirm a restart.`}
							isDisabled={!canApply || Boolean(blocks.apply)}
							title={`Apply ${profile.name}?`}
							triggerIcon={<SlidersHorizontal className="h-3.5 w-3.5" />}
							triggerLabel="Apply profile"
							triggerVariant="primary"
							tone="warning"
							onConfirm={() =>
								onRun(
									{
										kind: 'profile.apply',
										profileId: profile.id,
										simulatorUdids: selectedUdids,
										confirmation: SLIMMING_CONFIRMATIONS.apply,
									},
									`${profile.name} was queued for ${targetCount}.`
								)
							}
						/>
						<ConfirmAction
							confirmLabel="Undo last change"
							description={`Restore the last saved checkpoint on ${targetCount}.`}
							isDisabled={!canUndo}
							title="Undo the last SimSlim change?"
							triggerIcon={<Undo2 className="h-3.5 w-3.5" />}
							triggerLabel="Undo last change"
							triggerVariant="secondary"
							tone="warning"
							onConfirm={() =>
								onRun(
									{
										kind: 'profile.undo',
										simulatorUdids: selectedUdids,
										confirmation: SLIMMING_CONFIRMATIONS.undo,
									},
									'Checkpoint rollback queued.'
								)
							}
						/>
						<ConfirmAction
							confirmLabel="Restore all"
							description={`Restore all services managed by SimSlim on ${targetCount}. Other services stay as they are.`}
							isDisabled={!canChange || Boolean(blocks.restore)}
							title="Restore all managed services?"
							triggerIcon={<ListRestart className="h-3.5 w-3.5" />}
							triggerLabel="Restore services"
							triggerVariant="ghost"
							onConfirm={() =>
								onRun(
									{
										kind: 'profile.restore',
										simulatorUdids: selectedUdids,
										confirmation: SLIMMING_CONFIRMATIONS.restore,
									},
									'Managed-service restore queued.'
								)
							}
						/>
						{canForget ? (
							<Button
								size="sm"
								variant="ghost"
								onPress={() =>
									onRun(
										{
											kind: 'pending.forget',
											simulatorUdids: selectedUdids,
											confirmation: SLIMMING_CONFIRMATIONS.forget,
										},
										'Emergency restore point forgotten.'
									)
								}
							>
								<Ban className="h-3.5 w-3.5" /> Forget restore point
							</Button>
						) : null}
						<Button
							isDisabled={!canInspect}
							size="sm"
							variant="ghost"
							onPress={() =>
								onRun(
									{
										kind: 'doctor.run',
										simulatorUdids: selectedUdids,
										requiredCapabilities: [...DEFAULT_DOCTOR_CAPABILITIES],
									},
									'Capability doctor completed.'
								)
							}
						>
							<HeartPulse className="h-3.5 w-3.5" /> Check app features
						</Button>
					</div>
				)}
				{!mutationAvailable &&
				(selectedUdids.length > 0 || state.helper.mutationUnavailableReason) ? (
					<p className="sim-inline-note is-warning">
						{state.helper.mutationUnavailableReason ??
							state.helper.error ??
							'Enable SimSlim to apply a profile. You can preview changes while it is off.'}
					</p>
				) : null}
				{Array.from(issues, (issue) => (
					<p className="sim-inline-note is-warning" role="status" key={issue}>
						{issue}
					</p>
				))}
				{mutationAvailable &&
				canInspect &&
				!(blocks.apply && blocks.undo && blocks.restore) &&
				unknownTupleBinding ? (
					<UnknownTupleAcknowledgementDialog
						key={unknownTupleBinding}
						binding={unknownTupleBinding}
						onAcknowledge={onAcknowledgeUnknownTuple}
						statuses={selectedStatuses}
					/>
				) : null}
			</section>

			<Disclosure
				title="Affected services and app features"
				defaultOpen={selectedUdids.length === 0}
			>
				<section className={selectedUdids.length ? 'sim-slimming-grid' : ''}>
					<div className="sim-detail-section">
						<div className="sim-section-heading">
							<div>
								<h3>Profile categories</h3>
							</div>
							<span>{categories.length}</span>
						</div>
						<div
							className={`sim-profile-categories ${selectedUdids.length ? '' : 'grid-cols-2'}`}
						>
							{categories.map((category) => (
								<div key={category.id}>
									<CircleMinus className="mt-1 h-3.5 w-3.5 shrink-0 text-muted" />
									<span>
										<span className="flex items-center gap-1">
											<strong>{category.name}</strong>
											<InfoPopover label={category.name}>
												{category.description}
											</InfoPopover>
										</span>
										<small>{category.downside}</small>
									</span>
								</div>
							))}
						</div>
					</div>
					{selectedUdids.length > 0 && (
						<div className="sim-detail-section">
							<div className="sim-section-heading">
								<h3>Current resource use</h3>
								<InfoPopover label="Current resource use">
									Live process footprint from the selected running simulators.
									These readings do not measure savings. Compare the same app
									workload before and after a successful apply.
								</InfoPopover>
							</div>
							<div className="sim-evidence-grid">
								<div>
									<span>Memory</span>
									<strong>
										{currentMemoryBytes === null
											? '—'
											: formatBytes(currentMemoryBytes)}
									</strong>
								</div>
								<div>
									<span>Processes</span>
									<strong>{currentProcessCount ?? '—'}</strong>
								</div>
							</div>
						</div>
					)}
				</section>
			</Disclosure>
			{selectedUdids.length > 0 && (
				<section className="sim-detail-section">
					<div className="sim-section-heading">
						<div>
							<h3>Selected target status</h3>
							<p>
								Compatibility, service changes, checkpoints and app features
							</p>
						</div>
						<span>{selectedSimulators.length}</span>
					</div>
					<div className="sim-target-status-table">
						{selectedSimulators.map((simulator) => {
							const status = state.statusBySimulator[simulator.udid];
							const preview = state.previewBySimulator[simulator.udid];
							const plan =
								preview?.profileId === profile.id ? preview : undefined;
							const doctor = state.doctorBySimulator[simulator.udid];
							const checkpoint = state.checkpointBySimulator[simulator.udid];
							return (
								<details key={simulator.udid}>
									<summary>
										<span>
											<strong>{simulator.name}</strong>
											<code>{simulator.udid}</code>
										</span>
										<ConditionPill status={status} />
									</summary>
									{(plan?.blockedReason || status?.message) && (
										<p className="sim-inline-note is-warning">
											{plan?.blockedReason ?? status?.message}
										</p>
									)}
									<dl>
										<KeyValue
											label="Compatibility"
											value={
												preview?.compatibility?.status ??
												status?.compatibility?.status ??
												'Not checked'
											}
										/>
										<KeyValue
											label="Managed services"
											value={
												status
													? `${status.managedDisabledCount}/${status.managedServiceCount} disabled`
													: 'Not checked'
											}
										/>
										<KeyValue
											label="Preview"
											value={
												plan
													? `${plan.toDisableServiceIds.length} disable · ${plan.toEnableServiceIds.length} restore${plan.requiresReboot ? ' · reboot' : ''}`
													: 'Not previewed'
											}
										/>
										<KeyValue
											label="Checkpoint"
											value={
												checkpoint
													? new Date(checkpoint.createdAt).toLocaleString()
													: 'None'
											}
										/>
										<KeyValue
											label="App feature services"
											value={
												doctor
													? doctor.healthy
														? 'Healthy'
														: `${doctor.capabilities.filter((capability) => !capability.available).length} capabilities blocked`
													: 'Not run'
											}
										/>
									</dl>
									{doctor ? <FeatureChecks result={doctor} /> : null}
								</details>
							);
						})}
					</div>
				</section>
			)}

			<section className="sim-detail-section">
				<div className="sim-section-heading">
					<div>
						<h3>Recent activity</h3>
						<InfoPopover label="SimSlim activity">
							Each simulator is changed and verified in sequence. An
							unsuccessful change triggers recovery.
						</InfoPopover>
					</div>
					<History className="h-3.5 w-3.5" />
				</div>
				{state.jobs.length === 0 ? (
					<p className="sim-section-empty">No SimSlim activity yet.</p>
				) : (
					<div className="sim-slimming-jobs">
						{state.jobs
							.toReversed()
							.slice(0, 8)
							.map((job) => (
								<JobRow
									job={job}
									key={job.id}
									onCancel={() => cancelJob(job.id)}
								/>
							))}
					</div>
				)}
			</section>
		</div>
	);
}

function FeatureChecks({ result }: { result: SlimmingDoctorResult }) {
	const labels: Record<string, string> = {
		'push-notifications': 'Push notifications',
		storekit: 'StoreKit',
		healthkit: 'HealthKit',
		'universal-links': 'Universal links',
		'photo-library': 'Photos',
	};
	return (
		<div className="p-3">
			<div className="flex items-center gap-2">
				<strong>App service checks</strong>
				<InfoPopover label="App service checks">
					Checks whether simulator service overrides block these features. Use
					your app to test actual purchases, permissions, notifications, and
					links after applying a profile.
				</InfoPopover>
			</div>
			<ul
				className="mt-2 space-y-2 text-sm"
				aria-label="App service check results"
			>
				{result.capabilities.map((capability) => (
					<li
						key={capability.id}
						className="flex items-center justify-between gap-3"
					>
						<span>{labels[capability.id] ?? capability.id}</span>
						<StatusPill tone={capability.available ? 'success' : 'danger'}>
							{capability.available ? 'Available' : 'Blocked'}
						</StatusPill>
					</li>
				))}
			</ul>
		</div>
	);
}

function UnknownTupleAcknowledgementDialog({
	binding,
	statuses,
	onAcknowledge,
}: {
	binding: string;
	statuses: SlimmingSimulatorStatus[];
	onAcknowledge: (
		acknowledgement: UnknownTupleAcknowledgement
	) => void | Promise<void>;
}) {
	const [typedValue, setTypedValue] = useState('');
	const unknownCompatibilities = statuses.flatMap((status) => {
		const compatibility = status.compatibility;
		return compatibility?.status === 'unknown' &&
			compatibility.acknowledgementRequired &&
			!compatibility.acknowledged
			? [{ simulatorUdid: status.simulatorUdid, compatibility }]
			: [];
	});
	const exact = typedValue === SLIMMING_EXPERIMENTAL_ACKNOWLEDGEMENT;
	return (
		<AlertDialog
			onOpenChange={(open) => (open ? undefined : setTypedValue(''))}
		>
			<AlertDialog.Trigger className="sim-unknown-ack">
				<ShieldAlert className="h-4 w-4 shrink-0" />
				<span>
					<strong>Review system compatibility</strong>
					<small>
						Review these untested systems before applying, undoing or restoring
						changes.
					</small>
				</span>
			</AlertDialog.Trigger>
			<AlertDialog.Backdrop className="bg-black/40 backdrop-blur-sm dark:bg-black/70">
				<AlertDialog.Container
					className="border border-foreground/12 bg-overlay shadow-2xl"
					size="lg"
				>
					<AlertDialog.Dialog>
						<AlertDialog.Header>
							<AlertDialog.Icon status="warning">
								<ShieldAlert className="h-5 w-5" />
							</AlertDialog.Icon>
							<AlertDialog.Heading>Review untested systems</AlertDialog.Heading>
						</AlertDialog.Header>
						<AlertDialog.Body>
							<div className="sim-ack-dialog-body">
								<p>
									SimSlim has not been verified with these combinations of
									macOS, Xcode and simulator runtime. Your acknowledgement
									applies only to the configurations listed here.
								</p>
								<div className="sim-tuple-list">
									{unknownCompatibilities.map(
										({ simulatorUdid, compatibility }) => (
											<div key={`${simulatorUdid}-${compatibility.key}`}>
												<code>{simulatorUdid}</code>
												<span>
													macOS {compatibility.tuple.macOSBuild} · Xcode{' '}
													{compatibility.tuple.xcodeBuild} ·{' '}
													{compatibility.tuple.runtimeIdentifier} ·{' '}
													{compatibility.tuple.hostArchitecture} · catalog{' '}
													{compatibility.tuple.catalogVersion}
												</span>
											</div>
										)
									)}
								</div>
								<div className="sim-ack-input">
									<span>
										Type <code>{SLIMMING_EXPERIMENTAL_ACKNOWLEDGEMENT}</code>{' '}
										exactly
									</span>
									<Input
										aria-label="Unknown compatibility acknowledgement"
										autoComplete="off"
										value={typedValue}
										onChange={(event) =>
											setTypedValue(event.currentTarget.value)
										}
									/>
								</div>
							</div>
						</AlertDialog.Body>
						<AlertDialog.Footer>
							<Button size="sm" slot="close" variant="ghost">
								Cancel
							</Button>
							<Button
								isDisabled={!exact}
								size="sm"
								slot="close"
								variant="primary"
								onPress={() => onAcknowledge({ binding, value: typedValue })}
							>
								Acknowledge this system
							</Button>
						</AlertDialog.Footer>
					</AlertDialog.Dialog>
				</AlertDialog.Container>
			</AlertDialog.Backdrop>
		</AlertDialog>
	);
}

function SlimmingDisableDialog({
	isOpen,
	managedStatuses,
	managedUdids,
	restoreBlock,
	onOpenChange,
	onRestore,
	onLeaveOverrides,
}: {
	isOpen: boolean;
	managedStatuses: SlimmingSimulatorStatus[];
	managedUdids: string[];
	restoreBlock: string | undefined;
	onOpenChange: (open: boolean) => void;
	onRestore: (typedAcknowledgement: string) => void;
	onLeaveOverrides: () => void;
}) {
	const [typedAcknowledgement, setTypedAcknowledgement] = useState('');
	const unknownBinding = unknownCompatibilityBinding(managedStatuses);
	const restoreInput = restoreAndDisableInput(
		managedUdids,
		unknownBinding,
		typedAcknowledgement
	);
	return (
		<AlertDialog
			isOpen={isOpen}
			onOpenChange={(open) => {
				onOpenChange(open);
				if (!open) setTypedAcknowledgement('');
			}}
		>
			<AlertDialog.Backdrop className="bg-black/40 backdrop-blur-sm dark:bg-black/70">
				<AlertDialog.Container
					className="border border-foreground/12 bg-overlay shadow-2xl"
					size="lg"
				>
					<AlertDialog.Dialog>
						<AlertDialog.Header>
							<AlertDialog.Icon status="warning">
								<ListRestart className="h-5 w-5" />
							</AlertDialog.Icon>
							<AlertDialog.Heading>
								Managed services are still changed
							</AlertDialog.Heading>
						</AlertDialog.Header>
						<AlertDialog.Body>
							<div className="sim-disable-dialog-body">
								<p>
									Choose how to handle {managedUdids.length} Simulator
									{managedUdids.length === 1 ? '' : 's'} before experimental
									mutations are disabled.
								</p>
								<div className="sim-managed-targets">
									{managedUdids.map((udid) => (
										<code key={udid}>{udid}</code>
									))}
								</div>
								<div className="sim-disable-choice is-recommended">
									<strong>Recommended: restore, verify, then disable</strong>
									<span>
										The helper restores every listed target sequentially,
										verifies the managed services, and disables mutations only
										after success.
									</span>
								</div>
								<div className="sim-disable-choice is-risky">
									<strong>Leave overrides in place and disable</strong>
									<span>
										No services are restored. Fleet remains in read-only mode
										with a persistent warning and restoration guidance.
									</span>
								</div>
								{managedUdids.length > MAX_BATCH_SIZE ? (
									<p className="sim-field-error" role="alert">
										Restore-and-disable supports at most {MAX_BATCH_SIZE}{' '}
										managed targets. Restore smaller batches from this workspace
										first.
									</p>
								) : null}
								{restoreBlock ? (
									<p className="sim-field-error" role="alert">
										{restoreBlock}
									</p>
								) : null}
								{unknownBinding && !restoreBlock ? (
									<div className="sim-ack-input">
										<span>
											Unknown compatibility is present. Type{' '}
											<code>{SLIMMING_EXPERIMENTAL_ACKNOWLEDGEMENT}</code>{' '}
											exactly to restore and verify.
										</span>
										<Input
											aria-label="Restore unknown compatibility acknowledgement"
											autoComplete="off"
											value={typedAcknowledgement}
											onChange={(event) =>
												setTypedAcknowledgement(event.currentTarget.value)
											}
										/>
									</div>
								) : null}
							</div>
						</AlertDialog.Body>
						<AlertDialog.Footer>
							<Button size="sm" slot="close" variant="ghost">
								Cancel
							</Button>
							<Button
								className="bg-danger text-danger-foreground hover:bg-danger/90"
								size="sm"
								slot="close"
								variant="ghost"
								onPress={onLeaveOverrides}
							>
								Leave overrides &amp; disable
							</Button>
							<Button
								isDisabled={!restoreInput || Boolean(restoreBlock)}
								size="sm"
								slot="close"
								variant="primary"
								onPress={() => onRestore(typedAcknowledgement)}
							>
								Restore, verify &amp; disable
							</Button>
						</AlertDialog.Footer>
					</AlertDialog.Dialog>
				</AlertDialog.Container>
			</AlertDialog.Backdrop>
		</AlertDialog>
	);
}

function HelperStatus({
	status,
	catalog,
	previewOnly,
}: {
	catalog: string | undefined;
	previewOnly: boolean;
	status: 'checking' | 'available' | 'unavailable' | 'untrusted';
}) {
	const version = catalog?.match(/^simslim-(v\d+\.\d+\.\d+)-/)?.[1];
	return (
		<span className={`sim-helper-status is-${status}`} title={catalog}>
			{status === 'available' ? (
				<BadgeCheck className="h-3 w-3" />
			) : (
				<CircleAlert className="h-3 w-3" />
			)}
			{version ? `${version} · ` : ''}
			{status === 'available'
				? previewOnly
					? 'Preview only'
					: 'Ready'
				: status}
		</span>
	);
}

function ConditionPill({
	status,
}: {
	status: SlimmingSimulatorStatus | undefined;
}) {
	if (status?.lostProfileId) {
		return <StatusPill tone="warning">Slimming lost</StatusPill>;
	}
	const condition = status?.condition;
	const tone =
		condition === 'managed-clean' || condition === 'profile-match'
			? 'success'
			: condition === 'drifted' || condition === 'partial'
				? 'warning'
				: condition === 'needs-attention'
					? 'danger'
					: 'default';
	const labels: Record<SlimmingCondition, string> = {
		'managed-clean': 'Unmodified',
		'profile-match': 'Profile applied',
		drifted: 'Changed',
		partial: 'Partial',
		unknown: 'Not checked',
		'needs-attention': 'Check required',
	};
	return (
		<StatusPill tone={tone}>
			{condition ? labels[condition] : 'Not checked'}
		</StatusPill>
	);
}

function JobRow({ job, onCancel }: { job: SlimmingJob; onCancel: () => void }) {
	const running = [
		'queued',
		'preflight',
		'running',
		'verifying',
		'rolling-back',
	].includes(job.status);
	const percent = Math.min(
		100,
		Math.max(0, (job.currentIndex / job.total) * 100)
	);
	return (
		<div className="sim-slimming-job">
			<header>
				<span>
					<strong>
						{
							{
								'profile.preview': 'Preview profile',
								'profile.verify': 'Check profile',
								'profile.apply': 'Apply profile',
								'profile.restore': 'Restore services',
								'profile.undo': 'Undo last change',
								'doctor.run': 'Check app features',
								'pending.forget': 'Forget restore point',
							}[job.kind]
						}
					</strong>
				</span>
				<StatusPill
					tone={
						job.status === 'complete'
							? 'success'
							: job.status === 'failed' || job.status === 'needs-attention'
								? 'danger'
								: running
									? 'info'
									: 'default'
					}
				>
					{job.status}
				</StatusPill>
			</header>
			<p>{job.message}</p>
			<div className="sim-job-progress">
				<span style={{ width: `${percent}%` }} />
			</div>
			<footer>
				<span>
					{job.currentIndex}/{job.total} targets
				</span>
				{running ? (
					<Button size="sm" variant="ghost" onPress={onCancel}>
						<RotateCcw className="h-3 w-3" /> Cancel
					</Button>
				) : null}
			</footer>
		</div>
	);
}
