import { Button } from '@heroui/react/button';
import {
	ArrowUpRight,
	Box,
	Globe,
	Layers,
	Pin,
	Search,
	Smartphone,
	Terminal,
} from 'lucide-react';
import { useEffect, useRef, useState } from 'react';
import { identityFor, useInspectionPreference } from '@/lib/session-identity';
import { simulatorTools } from '@/simulator/simulator-config';
import { useDesktopRuntime } from '@/state/desktop-runtime';
import { useLaneRuntime } from '@/state/lane-runtime';
import { toolGroups } from '@/tool-config';
import {
	type DeviceInfo,
	displayDescriptorSchema,
} from '../../shared/protocol';
import { ReviewDialog } from './review-dialog';

const icons = {
	box: Box,
	globe: Globe,
	layers: Layers,
	terminal: Terminal,
	phone: Smartphone,
};
const tools = toolGroups.flatMap((g) => g.tools);
export function SessionMenu({ workspace }: { workspace: string }) {
	const [open, toggle] = useState(false);
	const { selectedDevice: device } = useDesktopRuntime();
	const { state } = useLaneRuntime();
	const app = device ? identityFor(device, state) : null;
	const preference = useInspectionPreference('display');
	const [editing, edit] = useState<string | null>(null);
	useEffect(() => {
		if (editing !== null && editing !== preference.key) edit(null);
	}, [editing, preference.key]);
	const custom = readDisplay(preference.value);
	const Icon = icons[custom?.icon ?? device?.info.display?.icon ?? 'phone'];
	useEffect(() => {
		const onKey = (e: KeyboardEvent) => {
			if (
				(e.metaKey || e.ctrlKey) &&
				e.key.toLowerCase() === 'k' &&
				!e.repeat &&
				!e.defaultPrevented &&
				!document.querySelector('dialog[open],[role=alertdialog],[role=dialog]')
			) {
				e.preventDefault();
				toggle(true);
			}
		};
		window.addEventListener('keydown', onKey);
		return () => window.removeEventListener('keydown', onKey);
	}, []);
	const status =
		device && app
			? [
					app.name,
					app.environment,
					app.lane?.branch,
					device.info.name,
					device.status,
					device.info.id.slice(-8),
				]
					.filter(Boolean)
					.join(' · ')
			: 'No connected app';
	return (
		<>
			<button
				type="button"
				title={`${status} · Find tools and pin sessions`}
				className="session-search no-drag"
				aria-label="Find tools and pin sessions"
				onClick={() => toggle(true)}
			>
				{app ? <Icon size={14} /> : <Search size={14} />}
				<span>
					{app
						? [
								custom?.shortName ??
									(app.name === device?.info.name ? 'App' : app.name),
								custom?.environment ?? app.environment,
								app.lane?.branch,
								workspace === 'simulator' ? device?.status : null,
							]
								.filter(Boolean)
								.join(' · ')
						: 'Find tools'}
				</span>
				<kbd>{navigator.platform.includes('Mac') ? '⌘' : 'Ctrl '}K</kbd>
			</button>
			{open && (
				<Palette
					close={() => toggle(false)}
					customize={
						device && preference.ready
							? () => {
									toggle(false);
									edit(preference.key);
								}
							: undefined
					}
				/>
			)}
			{editing === preference.key && device && (
				<EditDisplay
					current={custom}
					persistent={preference.persistent}
					onSave={(value) => {
						preference.save(value);
						edit(null);
					}}
					close={() => edit(null)}
				/>
			)}
		</>
	);
}
type Display = DeviceInfo['display'];
function readDisplay(value: string | undefined): Display {
	if (!value || value.length > 1024) return;
	try {
		return displayDescriptorSchema.safeParse(JSON.parse(value)).data;
	} catch {
		return;
	}
}
function EditDisplay({
	current,
	persistent,
	onSave,
	close,
}: {
	current: Display;
	persistent: boolean;
	onSave: (value: string) => void;
	close: () => void;
}) {
	const [name, rename] = useState(current?.shortName ?? '');
	const [env, setEnv] = useState(current?.environment ?? '');
	const [icon, setIcon] = useState<string>(current?.icon ?? '');
	const parsed = displayDescriptorSchema.safeParse({
		version: 1,
		shortName: name.trim() || undefined,
		environment: env.trim() || undefined,
		icon: icon || undefined,
	});
	return (
		<ReviewDialog title="Customize app label" close={close}>
			<p>
				{persistent
					? 'Saved locally for this repository, app and environment.'
					: 'Only for this connection. Repository or app identity is missing.'}{' '}
				Labels never change where actions are sent.
			</p>
			<div className="my-4">
				<label>
					Short name
					<input
						className="tool-search"
						placeholder="Use app name"
						maxLength={40}
						value={name}
						onChange={(e) => rename(e.target.value)}
					/>
				</label>
				<label>
					Environment label
					<input
						className="tool-search"
						placeholder="Use app environment"
						maxLength={32}
						value={env}
						onChange={(e) => setEnv(e.target.value)}
					/>
				</label>
				<label>
					Icon
					<select
						className="tool-search"
						value={icon}
						onChange={(e) => setIcon(e.target.value)}
					>
						<option value="">App default</option>
						{Object.keys(icons).map((label) => (
							<option key={label} value={label}>
								{label}
							</option>
						))}
					</select>
				</label>
			</div>
			<div className="review-options justify-end">
				<Button variant="ghost" size="sm" onPress={() => onSave('')}>
					Reset
				</Button>
				<Button
					size="sm"
					isDisabled={!parsed.success}
					onPress={() => parsed.success && onSave(JSON.stringify(parsed.data))}
				>
					Save label
				</Button>
			</div>
		</ReviewDialog>
	);
}
function Palette({
	close,
	customize,
}: {
	close: () => void;
	customize: (() => void) | undefined;
}) {
	const {
		selectedDevice: device,
		state,
		setSelectedDeviceId,
	} = useDesktopRuntime();
	const lanes = useLaneRuntime();
	const [query, search] = useState('');
	const [active, highlight] = useState(0);
	const list = useRef<HTMLDivElement>(null);
	const rows = [
		...[...(state?.devices ?? [])]
			.sort((a, b) => a.info.id.localeCompare(b.info.id))
			.map((d) => {
				const { lane, name, environment } = identityFor(d, lanes.state);
				return {
					id: `pin/${d.info.id}`,
					icon: Pin,
					title: [
						device?.info.id === d.info.id ? 'Selected' : 'Pin',
						name,
						environment,
						name === d.info.name ? null : d.info.name,
						d.info.id.slice(-8),
					]
						.filter(Boolean)
						.join(' · '),
					detail: [
						d.status,
						d.info.platform,
						d.info.bundleIdentifier,
						lane
							? lane.branch +
								' · Metro ' +
								lane.metro +
								' · backend ' +
								(lane.backend?.status ?? 'unlinked')
							: 'No verified lane',
					]
						.filter(Boolean)
						.join(' · '),
					choose: () => setSelectedDeviceId(d.info.id),
				};
			}),
		...tools.map((t) => ({
			id: `connected/${t.id}`,
			icon: t.icon,
			title: t.label,
			detail: 'Connected app',
			choose: () => {
				window.location.hash = `connected/${t.id}`;
			},
		})),
		...simulatorTools.map((t) => ({
			id: `simulator/${t.id}`,
			icon: t.icon,
			title: t.label,
			detail: 'Simulator workspace',
			choose: () => {
				window.location.hash = `simulator/${t.id}`;
			},
		})),
		...(device?.info.capabilities ?? []).flatMap((c) => {
			const tool = tools.find((t) => c.startsWith(`${t.id}.`));
			return tool
				? [
						{
							id: `action/${c}`,
							icon: ArrowUpRight,
							title: c.replace(/([a-z])([A-Z])/g, '$1 $2').replace('.', ' · '),
							detail: `Open ${tool.label} · review action there`,
							choose: () => {
								window.location.hash = `connected/${tool.id}`;
							},
						},
					]
				: [];
		}),
	].filter((row) =>
		query
			.toLowerCase()
			.trim()
			.split(/\s+/)
			.every((s) =>
				`${row.title} ${row.detail} ${row.id}`.toLowerCase().includes(s)
			)
	);
	const index = Math.min(active, rows.length - 1);
	function pick(i: number) {
		const row = rows[i];
		if (!row) return;
		row.choose();
		close();
	}
	function move(i: number) {
		if (!rows.length) return;
		const n = (i + rows.length) % rows.length;
		highlight(n);
		list.current?.children[n]?.scrollIntoView({ block: 'nearest' });
	}
	return (
		<ReviewDialog title="Sessions and tools" close={close}>
			<input
				type="search"
				className="tool-search"
				aria-label="Search sessions, tools and actions"
				placeholder="Search sessions, tools and actions…"
				value={query}
				onChange={(e) => {
					search(e.target.value);
					highlight(0);
					list.current?.scrollTo(0, 0);
				}}
				onKeyDown={(e) => {
					if (e.key === 'ArrowDown' || e.key === 'ArrowUp') {
						e.preventDefault();
						move(index + (e.key === 'ArrowDown' ? 1 : -1));
					}
					if (e.key === 'Enter') {
						e.preventDefault();
						pick(index);
					}
				}}
			/>
			<div className="tool-results" ref={list}>
				{rows.map(({ id, icon: Icon, title, detail }, i) => (
					<button
						key={id}
						className={i === index ? 'current' : ''}
						type="button"
						onFocus={() => highlight(i)}
						onClick={() => pick(i)}
					>
						<Icon className="w-4 h-4" />
						<span>
							{title}
							<small>{detail}</small>
						</span>
					</button>
				))}
				{!rows.length && <p className="p-4">No matching sessions or tools.</p>}
			</div>
			{customize && (
				<Button
					className="mt-2"
					size="sm"
					variant="secondary"
					onPress={customize}
				>
					Customize selected app label
				</Button>
			)}
			<p className="mt-2 text-xs">
				↑ ↓ to select · Enter to open · Esc to close. Pinning an app leaves
				Simulator control unchanged.
			</p>
		</ReviewDialog>
	);
}
