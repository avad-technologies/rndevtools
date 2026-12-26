import { Button } from '@heroui/react/button';
import { NativeSelect } from '@heroui-pro/react/native-select';
import {
	ArrowDown,
	ArrowLeft,
	ChevronDown,
	LoaderCircle,
	RefreshCw,
	ShieldCheck,
	ShieldOff,
	Smartphone,
	Tablet,
	Trash2,
	Watch,
} from 'lucide-react';
import { useMemo, useState } from 'react';
import {
	DenseVirtualList,
	formatBytes,
	limitSelection,
} from '@/components/simulator-ui';
import {
	EmptyPanel,
	PanelHeader,
	PanelNotice,
	SearchControl,
	StatusPill,
	Toolbar,
} from '@/components/ui';
import type { SimulatorCleanup } from '@/lib/simulator-cleanup';
import {
	CLEANUP_FILTERS,
	type CleanupFilter,
	cleanupDetail,
	cleanupLabel,
	cleanupRows,
	deletionOutcome,
	filterCleanupRows,
	isCleanupSuggestion,
	retainedCleanupSelection,
} from '@/simulator/cleanup-model';
import {
	type CleanupSimulator,
	MAX_CLEANUP_DELETIONS,
	UNUSED_SIMULATOR_DAYS,
} from '../../../shared/simulator-cleanup-protocol';

const NO_SIMULATORS: readonly CleanupSimulator[] = [];
const FAMILY_ICONS = {
	phone: Smartphone,
	tablet: Tablet,
	watch: Watch,
	other: Smartphone,
};

function diskUsage(devices: readonly CleanupSimulator[]): string {
	const measured = devices.filter((device) => device.sizeBytes !== undefined);
	if (!measured.length && devices.length) return 'Size unknown';
	const total = measured.reduce(
		(bytes, device) => bytes + (device.sizeBytes ?? 0),
		0
	);
	return measured.length === devices.length
		? formatBytes(total)
		: `${formatBytes(total)} + ${devices.length - measured.length} unknown`;
}

/** Every Simulator with its last use and size, to pick the ones to delete. */
export function FleetCleanup({
	cleanup,
	onClose,
}: {
	cleanup: SimulatorCleanup;
	onClose: () => void;
}) {
	const {
		deleteSimulators,
		setProtection,
		error,
		inventory,
		isDeleting,
		isSaving,
		isLoading,
		reload,
	} = cleanup;
	const simulators = inventory?.simulators ?? NO_SIMULATORS;
	const busy = isDeleting || isSaving;
	const stale = busy || isLoading || Boolean(error);
	const [largestFirst, setLargestFirst] = useState(false);
	const [query, setQuery] = useState('');
	const [filter, setFilter] = useState<CleanupFilter>('all');
	const unlocking = filter === 'protected';
	const protectedCount = simulators.filter(
		(row) => row.protectedFromDeletion
	).length;
	const rows = useMemo(
		() =>
			cleanupRows(
				filterCleanupRows(simulators, filter, query, Date.now()),
				largestFirst
			),
		[simulators, largestFirst, filter, query]
	);
	const filtered = filter !== 'all' || query.trim() !== '';
	const [picked, setPicked] = useState<readonly CleanupSimulator[]>([]);
	const [outcome, setOutcome] =
		useState<ReturnType<typeof deletionOutcome>>(undefined);
	const retained = useMemo(
		() => retainedCleanupSelection(picked, rows, unlocking),
		[picked, rows, unlocking]
	);
	if (retained.length !== picked.length) setPicked(retained);
	const selected = retained.map(({ udid }) => udid);
	const disabledIds = useMemo(
		() =>
			unlocking
				? []
				: rows.flatMap((row) =>
						row.inUse || row.protectedFromDeletion ? [row.udid] : []
					),
		[rows, unlocking]
	);
	const select = (ids: readonly string[]) => {
		if (busy) return;
		setOutcome(undefined);
		setPicked(
			rows.filter(
				(row) => !disabledIds.includes(row.udid) && ids.includes(row.udid)
			)
		);
	};
	const changeFilter = (next: CleanupFilter) => {
		setFilter(next);
		setOutcome(undefined);
		setPicked([]);
	};
	const suggested = useMemo(() => rows.filter(isCleanupSuggestion), [rows]);
	const batch = suggested.slice(0, MAX_CLEANUP_DELETIONS);
	const toggleProtection = async () => {
		if (stale || !selected.length) return;
		setOutcome(undefined);
		if (await setProtection(selected, !unlocking)) {
			setPicked([]);
			const count = selected.length;
			setOutcome({
				title: `${unlocking ? 'Removed protection from' : 'Protected'} ${count} Simulator${count === 1 ? '' : 's'}.`,
				detail: '',
				failed: false,
			});
		}
	};
	const deleteSelected = async () => {
		if (unlocking || stale || !selected.length) return;
		setOutcome(undefined);
		const result = await deleteSimulators(selected);
		if (!result) return;
		setOutcome(deletionOutcome(result));
		if (result.confirmed) setPicked([]);
	};
	const now = Date.now();
	return (
		<section className="panel-root fleet-panel">
			<PanelHeader
				actions={
					<>
						<Button
							aria-label="Look for Simulators again"
							className="sim-icon-button"
							isDisabled={isLoading || busy}
							isIconOnly
							size="sm"
							variant="secondary"
							onPress={() => void reload()}
						>
							<RefreshCw
								className={`h-3.5 w-3.5 ${isLoading ? 'animate-spin' : ''}`}
							/>
						</Button>
						<Button
							isDisabled={busy}
							size="sm"
							variant="secondary"
							onPress={onClose}
						>
							<ArrowLeft className="h-3.5 w-3.5" /> Back to Simulators
						</Button>
					</>
				}
				description={
					unlocking
						? 'Protected Simulators cannot be erased or deleted. Removing protection leaves the device and its data intact.'
						: `Suggestions include unpaired Simulators unused for ${UNUSED_SIMULATOR_DAYS} days or missing a runtime. Protect devices you want to keep. Shared files can reduce the space freed.`
				}
				meta={
					inventory
						? `${filtered ? `${rows.length} of ` : ''}${simulators.length} Simulator${simulators.length === 1 ? '' : 's'} · ${diskUsage(rows)}`
						: undefined
				}
				title="Clean up Simulators"
			/>
			{error ? (
				<PanelNotice title="Check the Simulator list." tone="danger">
					{error}
				</PanelNotice>
			) : null}
			{outcome?.failed ? (
				<PanelNotice title={outcome.title} tone="danger">
					{outcome.detail}
				</PanelNotice>
			) : null}
			<Toolbar>
				<SearchControl
					ariaLabel="Search Simulators to clean up"
					placeholder="Name, runtime or UDID"
					widthClassName="w-[220px]"
					value={query}
					onChange={(next) => {
						setQuery(next);
						setOutcome(undefined);
					}}
				/>
				<NativeSelect className="sim-filter-select" fullWidth={false}>
					<NativeSelect.Trigger
						aria-label="Filter cleanup list"
						value={filter}
						disabled={busy}
						onChange={(event) =>
							changeFilter(event.currentTarget.value as CleanupFilter)
						}
					>
						{Object.entries(CLEANUP_FILTERS).map(([id, label]) => (
							<NativeSelect.Option key={id} value={id}>
								{label}
							</NativeSelect.Option>
						))}
						<NativeSelect.Indicator>
							<ChevronDown className="h-3 w-3" />
						</NativeSelect.Indicator>
					</NativeSelect.Trigger>
				</NativeSelect>
				<Button
					aria-pressed={largestFirst}
					isDisabled={busy || rows.length < 2}
					size="sm"
					variant={largestFirst ? 'secondary' : 'ghost'}
					onPress={() => setLargestFirst(!largestFirst)}
				>
					<ArrowDown className="h-3.5 w-3.5" /> Largest first
				</Button>
				<span className="sim-toolbar-spacer" />
				<Button
					aria-pressed={unlocking}
					isDisabled={busy}
					size="sm"
					variant={unlocking ? 'secondary' : 'ghost'}
					onPress={() => {
						setQuery('');
						changeFilter(unlocking ? 'all' : 'protected');
					}}
				>
					<ShieldCheck className="h-3.5 w-3.5" /> Protected ({protectedCount})
				</Button>
			</Toolbar>
			<Toolbar>
				{unlocking ? null : (
					<Button
						isDisabled={stale || suggested.length === 0}
						size="sm"
						variant="secondary"
						onPress={() => select(batch.map(({ udid }) => udid))}
					>
						{suggested.length > batch.length
							? `Select first ${batch.length} of ${suggested.length}`
							: `Select suggested${batch.length ? ` (${batch.length})` : ''}`}
					</Button>
				)}
				<Button
					isDisabled={busy || selected.length === 0}
					size="sm"
					variant="ghost"
					onPress={() => setPicked([])}
				>
					Clear
				</Button>
				<span className="sim-toolbar-meta" role="status">
					{selected.length > 0
						? `${selected.length} selected · ${diskUsage(retained)}${selected.length === MAX_CLEANUP_DELETIONS ? ' · limit reached' : ''}`
						: outcome && !outcome.failed
							? outcome.title
							: suggested.length > 0
								? `${diskUsage(suggested)} suggested`
								: 'None selected'}
				</span>
				<span className="sim-toolbar-spacer" />
				<Button
					isDisabled={stale || selected.length === 0}
					size="sm"
					variant="secondary"
					onPress={() => void toggleProtection()}
				>
					{unlocking ? (
						<ShieldOff className="h-3.5 w-3.5" />
					) : (
						<ShieldCheck className="h-3.5 w-3.5" />
					)}
					{isSaving
						? 'Saving…'
						: unlocking
							? 'Remove protection'
							: 'Protect selected'}
				</Button>
				{unlocking ? null : (
					<Button
						isDisabled={stale || selected.length === 0}
						size="sm"
						variant="danger"
						onPress={() => void deleteSelected()}
					>
						{isDeleting ? (
							<LoaderCircle className="h-3.5 w-3.5 animate-spin" />
						) : (
							<Trash2 className="h-3.5 w-3.5" />
						)}
						{isDeleting ? 'Deleting…' : 'Delete selected…'}
					</Button>
				)}
			</Toolbar>
			<div className="sim-cleanup-list">
				{inventory ? (
					<DenseVirtualList
						ariaLabel="Simulators to clean up"
						dependencies={[rows]}
						disabledIds={disabledIds}
						emptyDescription={
							filtered
								? 'Change the filter or clear the search.'
								: 'CoreSimulator reported no Simulators.'
						}
						emptyTitle={filtered ? 'No matching Simulators' : 'No Simulators'}
						getId={({ udid }) => udid}
						items={rows}
						renderItem={(row) => <CleanupRow now={now} simulator={row} />}
						rowHeight={56}
						selectedIds={selected}
						textValue={({ name, runtimeName }) => `${name} ${runtimeName}`}
						onSelectedIdsChange={(ids) => {
							select(limitSelection(selected, ids, MAX_CLEANUP_DELETIONS));
						}}
					/>
				) : error ? null : (
					<EmptyPanel
						description="Reading each Simulator's last use and size."
						icon={<LoaderCircle className="h-5 w-5 animate-spin" />}
						title="Looking for Simulators"
					/>
				)}
			</div>
		</section>
	);
}

function CleanupRow({
	now,
	simulator,
}: {
	now: number;
	simulator: CleanupSimulator;
}) {
	const Icon = FAMILY_ICONS[simulator.family];
	const label = cleanupLabel(simulator);
	return (
		<>
			<div className="sim-list-leading">
				<Icon className="h-5 w-5" />
			</div>
			<div className="sim-list-copy">
				<strong title={simulator.name}>{simulator.name}</strong>
				<span
					className="sim-cleanup-detail"
					title={cleanupDetail(simulator, now)}
				>
					{simulator.runtimeName} · <code>{simulator.udid.slice(0, 8)}</code> ·{' '}
					{cleanupDetail(simulator, now)}
				</span>
			</div>
			{label ? <StatusPill tone={label.tone}>{label.text}</StatusPill> : null}
			<span className="sim-cleanup-size">
				{simulator.sizeBytes === undefined
					? '—'
					: formatBytes(simulator.sizeBytes)}
			</span>
		</>
	);
}
