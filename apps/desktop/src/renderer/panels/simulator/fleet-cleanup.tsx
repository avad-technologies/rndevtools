import { Button } from '@heroui/react/button';
import {
	ArrowDown,
	ArrowLeft,
	LoaderCircle,
	RefreshCw,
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
	StatusPill,
	Toolbar,
} from '@/components/ui';
import type { SimulatorCleanup } from '@/lib/simulator-cleanup';
import {
	cleanupDetail,
	cleanupLabel,
	cleanupRows,
	deletableSelection,
	deletionOutcome,
	suggestedCleanupUdids,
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
	const { deleteSimulators, error, inventory, isDeleting, isLoading, reload } =
		cleanup;
	const simulators = inventory?.simulators ?? NO_SIMULATORS;
	const [largestFirst, setLargestFirst] = useState(false);
	const rows = useMemo(
		() => cleanupRows(simulators, largestFirst),
		[simulators, largestFirst]
	);
	const [picked, setPicked] = useState<readonly CleanupSimulator[]>([]);
	const [outcome, setOutcome] =
		useState<ReturnType<typeof deletionOutcome>>(undefined);
	const retained = useMemo(
		() => deletableSelection(picked, simulators),
		[picked, simulators]
	);
	if (retained.length !== picked.length) setPicked(retained);
	const selected = retained.map(({ udid }) => udid);
	const select = (ids: readonly string[]) => {
		if (isDeleting) return;
		setOutcome(undefined);
		setPicked(rows.filter((row) => !row.inUse && ids.includes(row.udid)));
	};
	const inUse = useMemo(
		() => rows.flatMap((row) => (row.inUse === undefined ? [] : [row.udid])),
		[rows]
	);
	const suggested = useMemo(() => suggestedCleanupUdids(rows), [rows]);
	const deleteSelected = async () => {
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
							isDisabled={isLoading || isDeleting}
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
							isDisabled={isDeleting}
							size="sm"
							variant="secondary"
							onPress={onClose}
						>
							<ArrowLeft className="h-3.5 w-3.5" /> Back to Simulators
						</Button>
					</>
				}
				description={`Suggestions include Simulators unused for ${UNUSED_SIMULATOR_DAYS} days and those missing a runtime. Running, held and busy devices stay protected. Shared files can reduce the space freed.`}
				meta={
					inventory
						? `${simulators.length} Simulator${simulators.length === 1 ? '' : 's'} · ${diskUsage(simulators)}`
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
				<Button
					isDisabled={
						isDeleting || isLoading || Boolean(error) || suggested.length === 0
					}
					size="sm"
					variant="secondary"
					onPress={() => select(suggested)}
				>
					Select suggested{suggested.length > 0 ? ` (${suggested.length})` : ''}
				</Button>
				<Button
					aria-pressed={largestFirst}
					isDisabled={isDeleting || rows.length < 2}
					size="sm"
					variant={largestFirst ? 'secondary' : 'ghost'}
					onPress={() => setLargestFirst(!largestFirst)}
				>
					<ArrowDown className="h-3.5 w-3.5" /> Largest first
				</Button>
				<Button
					isDisabled={isDeleting || selected.length === 0}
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
							: 'None selected'}
				</span>
				<span className="sim-toolbar-spacer" />
				<Button
					isDisabled={
						isDeleting || isLoading || Boolean(error) || selected.length === 0
					}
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
			</Toolbar>
			<div className="sim-cleanup-list">
				{inventory ? (
					<DenseVirtualList
						ariaLabel="Simulators to clean up"
						dependencies={[rows]}
						disabledIds={inUse}
						emptyDescription="CoreSimulator reported no Simulators."
						emptyTitle="No Simulators"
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
