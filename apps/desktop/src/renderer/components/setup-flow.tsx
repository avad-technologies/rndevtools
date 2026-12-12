import { Button } from '@heroui/react/button';
import { Modal } from '@heroui/react/modal';
import {
	Cable,
	CircleAlert,
	CircleCheck,
	CircleDashed,
	CircleDot,
	FolderGit2,
	GitBranch,
	Layers3,
	ListChecks,
	PanelLeft,
	RefreshCw,
	Smartphone,
	Tablet,
	TerminalSquare,
	X,
} from 'lucide-react';
import { type ComponentType, useEffect, useRef, useState } from 'react';
import { AgentSetupCheck } from '@/components/agent-setup-check';
import { SetupTasks } from '@/components/get-started';
import { CodePreview, Disclosure } from '@/components/ui';
import {
	adjacentSetupStep,
	closeSetup,
	openSetup,
	SETUP_STEPS,
	type SetupStep,
	setSetupStep,
	useOnboarding,
} from '@/lib/onboarding';
import { shortPath } from '@/simulator/fleet-model';
import { type MacCheck, macChecks } from '@/simulator/get-started-model';
import { useDesktopRuntime } from '@/state/desktop-runtime';
import { useLaneRuntime } from '@/state/lane-runtime';
import { useSimulatorRuntime } from '@/state/simulator-runtime';
import { useSlimmingRuntime } from '@/state/slimming-runtime';
import { useSupabaseState } from '@/state/supabase-runtime';
import appIcon from '../../../build/icon.png';

const STEPS: Record<
	SetupStep,
	{
		label: string;
		icon: ComponentType<{ className?: string }>;
		title: string;
		body: string;
	}
> = {
	welcome: {
		label: 'Overview',
		icon: PanelLeft,
		title: 'Welcome to RN Devtools',
		body: 'Run branches side by side. Each worktree gets a lane with its own Simulator and Metro port.',
	},
	mac: {
		label: 'Mac check',
		icon: TerminalSquare,
		title: 'Check your Mac',
		body: 'Verify Xcode and the iOS tools that control your Simulators. You can repeat this check after installing missing components.',
	},
	project: {
		label: 'Project',
		icon: FolderGit2,
		title: 'Add your project',
		body: 'Choose the Git repository that contains your app. RN Devtools lists the branches you have checked out in worktrees.',
	},
	app: {
		label: 'App connection',
		icon: Cable,
		title: 'Connect your app',
		body: 'To inspect requests, logs and state, add the client to your development build. You can use the Simulator tools without it.',
	},
	extras: {
		label: 'Extras',
		icon: Layers3,
		title: 'Choose extras',
		body: 'Connect your coding agents or explore local tools. These options are available later in the sidebar.',
	},
	ready: {
		label: 'Summary',
		icon: ListChecks,
		title: 'Your workspace',
		body: 'Select a task to revisit it. You can return to setup at any time from Settings.',
	},
};

const CLIENT_SNIPPET = `import {
  shouldStartDesktopClient,
  startDesktopClient,
} from '@rndevtools/react-native';

if (shouldStartDesktopClient({ isDevelopmentBuild: __DEV__ })) {
  startDesktopClient({ host });
}`;

/** A fresh workspace opens once. A deliberate dismissal is durable. */
export function SetupFlow() {
	const { setup, setupDone } = useOnboarding();
	const lanes = useLaneRuntime();
	const decided = useRef(false);
	useEffect(() => {
		if (decided.current || lanes.isLoading) return;
		decided.current = true;
		if (
			!setupDone &&
			!setup.open &&
			(setup.step !== 'welcome' ||
				(lanes.state.repositories.length === 0 &&
					lanes.state.lanes.length === 0))
		)
			openSetup(setup.step);
	}, [
		lanes.isLoading,
		lanes.state.lanes.length,
		lanes.state.repositories.length,
		setupDone,
		setup,
	]);
	return (
		<Modal.Backdrop
			className="setup-backdrop"
			isDismissable={false}
			isOpen={setup.open}
			onOpenChange={(open) => {
				if (!open) closeSetup();
			}}
		>
			<Modal.Container placement="center">
				<Modal.Dialog aria-labelledby="setup-title" className="setup-dialog">
					<SetupWindow step={setup.step} />
				</Modal.Dialog>
			</Modal.Container>
		</Modal.Backdrop>
	);
}

function SetupWindow({ step }: { step: SetupStep }) {
	const { bootstrap } = useDesktopRuntime();
	const copy = STEPS[step];
	const index = SETUP_STEPS.indexOf(step);
	const primary = useRef<HTMLButtonElement>(null);
	const backKey = bootstrap?.platform === 'darwin' ? '⌘[' : 'Ctrl+[';
	useEffect(() => {
		primary.current?.focus({ preventScroll: true });
	}, [step]);
	const next = () => {
		if (step === 'ready') {
			closeSetup();
			window.location.hash = 'simulator/fleet';
			return;
		}
		setSetupStep(adjacentSetupStep(step, 1));
	};
	const back = () => setSetupStep(adjacentSetupStep(step, -1));
	return (
		// biome-ignore lint/a11y/noStaticElementInteractions: keep desktop shortcuts in the active dialog and provide a Back button.
		<div
			className="setup-window"
			onKeyDown={(event) => {
				if (!event.metaKey && !event.ctrlKey) return;
				event.stopPropagation();
				if (event.key === '[') {
					event.preventDefault();
					if (index > 0) back();
				}
			}}
		>
			<div className="setup-rail">
				<div className="setup-identity">
					<img alt="" width={32} height={32} src={appIcon} />
					<strong>RN Devtools</strong>
				</div>
				<nav aria-label="Setup steps">
					{SETUP_STEPS.map((key) => {
						const { icon: Icon, label } = STEPS[key];
						return (
							<button
								key={key}
								type="button"
								aria-current={key === step ? 'step' : undefined}
								onClick={() => setSetupStep(key)}
							>
								<Icon className="h-4 w-4" />
								{label}
							</button>
						);
					})}
				</nav>
				<div className="setup-position">
					Step {index + 1} of {SETUP_STEPS.length}
				</div>
			</div>
			<section className="setup-main">
				<header className="setup-header">
					<Button
						aria-label="Close setup"
						className="setup-close"
						isIconOnly
						size="sm"
						variant="ghost"
						onPress={closeSetup}
					>
						<X className="h-4 w-4" />
					</Button>
					<h1 aria-live="polite" id="setup-title">
						{copy.title}
					</h1>
					<p>{copy.body}</p>
				</header>
				<div className="setup-stage" key={step}>
					<SetupStage step={step} />
				</div>
				<footer className="setup-footer">
					{step === 'welcome' ? (
						<Button size="sm" variant="ghost" onPress={closeSetup}>
							Skip setup
						</Button>
					) : (
						<Button size="sm" variant="ghost" onPress={back}>
							Back{' '}
							<span aria-hidden="true" className="setup-key">
								{backKey}
							</span>
						</Button>
					)}
					<Button ref={primary} size="sm" variant="primary" onPress={next}>
						{step === 'welcome'
							? 'Get started'
							: step === 'ready'
								? 'Open RN Devtools'
								: 'Continue'}
						<span aria-hidden="true" className="setup-key">
							↵
						</span>
					</Button>
				</footer>
			</section>
		</div>
	);
}

function SetupStage({ step }: { step: SetupStep }) {
	switch (step) {
		case 'welcome':
			return <WelcomePreview />;
		case 'mac':
			return <MacStage />;
		case 'project':
			return <ProjectStage />;
		case 'app':
			return <ConnectStage />;
		case 'extras':
			return <ExtrasStage />;
		case 'ready':
			return <SetupTasks />;
	}
}

const EXAMPLES = [
	{ branch: 'main', name: 'iPhone 17 Pro', port: 8100, icon: Smartphone },
	{ branch: 'fix/sign-in', name: 'iPhone 17', port: 8101, icon: Smartphone },
	{ branch: 'feature/tablet', name: 'iPad Pro 11″', port: 8102, icon: Tablet },
];

function WelcomePreview() {
	return (
		<>
			<div className="setup-preview">
				<div className="setup-list-head">
					<strong>Example workspace</strong>
					<span>3 lanes</span>
				</div>
				{EXAMPLES.map(({ name, branch, port, icon: Icon }) => (
					<div className="setup-preview-row" key={branch}>
						<span>
							<GitBranch aria-hidden="true" size={15} />
							<code>{branch}</code>
						</span>
						<span className="setup-connector" aria-hidden="true" />
						<span>
							<Icon aria-hidden="true" size={17} />
							{name}
						</span>
						<code>:{port}</code>
					</div>
				))}
			</div>
			<p className="setup-note">
				Choose any step to begin. You can leave setup and return from Get
				started in the sidebar.
			</p>
		</>
	);
}

const CHECK_ICONS: Record<
	MacCheck['state'],
	ComponentType<{ className?: string }>
> = {
	ready: CircleCheck,
	check: CircleAlert,
	checking: CircleDashed,
	optional: CircleDot,
};
const CHECK_LABELS: Record<MacCheck['state'], string> = {
	ready: 'Ready',
	check: 'Action needed',
	checking: 'Checking',
	optional: 'Optional',
};

function MacStage() {
	const {
		state,
		isBridgeAvailable,
		isLoading,
		refresh,
		runtimeError,
		runOnboardingOperation,
	} = useSimulatorRuntime();
	const [selecting, setSelecting] = useState(false);
	const [error, setError] = useState('');
	const checks = macChecks({
		capability: state.capability,
		runtimes: state.runtimes,
		native: state.native,
	});
	const busy = isLoading || selecting;
	if (!isBridgeAvailable)
		return (
			<p className="setup-note">
				Open the installed desktop app to check this Mac.
			</p>
		);
	return (
		<>
			<ul className="setup-checks">
				{checks.map((check) => {
					const Icon = CHECK_ICONS[check.state];
					return (
						<li className={`setup-check is-${check.state}`} key={check.id}>
							<Icon aria-hidden="true" className="setup-check-icon" />
							<span className="setup-row-copy">
								<strong>{check.name}</strong>
								<span>{check.detail}</span>
							</span>
							<span className="setup-check-state">
								{CHECK_LABELS[check.state]}
							</span>
						</li>
					);
				})}
			</ul>
			{error || runtimeError ? (
				<p role="alert" className="setup-error">
					{error || runtimeError}
				</p>
			) : null}
			<div className="setup-actions">
				<Button
					isDisabled={busy}
					size="sm"
					variant="secondary"
					onPress={async () => {
						setSelecting(true);
						setError('');
						const result = await runOnboardingOperation({
							kind: 'toolchain.selectXcode',
						});
						if (!result.completed && !result.cancelled)
							setError(
								result.error ?? 'Could not use this Xcode installation.'
							);
						setSelecting(false);
					}}
				>
					{selecting ? 'Selecting…' : 'Select Xcode…'}
				</Button>
				<Button
					size="sm"
					variant="ghost"
					isDisabled={busy}
					onPress={() => {
						setError('');
						void refresh();
					}}
				>
					<RefreshCw size={14} />
					{isLoading ? 'Checking…' : 'Check again'}
				</Button>
			</div>
		</>
	);
}

function ProjectStage() {
	const {
		state,
		isBridgeAvailable,
		pendingOperation,
		runOperation,
		actionStatus,
	} = useLaneRuntime();
	const [failed, setFailed] = useState(false);
	const add = async () => {
		setFailed(false);
		const receipt = await runOperation({ kind: 'lane.add-repository' });
		setFailed(!receipt?.completed && !receipt?.cancelled);
	};
	const anyRepository = state.repositories.length > 0;
	const choose = (
		<Button
			isDisabled={!isBridgeAvailable || pendingOperation !== null}
			size="sm"
			variant="secondary"
			onPress={add}
		>
			<FolderGit2 size={15} />
			{pendingOperation === 'lane.add-repository'
				? 'Choosing…'
				: anyRepository
					? 'Add another repository…'
					: 'Choose a repository…'}
		</Button>
	);
	return (
		<>
			{anyRepository ? (
				<div className="setup-actions">{choose}</div>
			) : (
				<div className="setup-empty">
					{choose}
					<span>
						{isBridgeAvailable
							? 'For a monorepo, choose the repository root.'
							: 'Open the desktop app to choose a repository.'}
					</span>
				</div>
			)}
			{failed ? (
				<p role="alert" className="setup-error">
					{actionStatus.kind === 'error'
						? actionStatus.message
						: 'Could not add the repository. Choose a Git working directory and try again.'}
				</p>
			) : null}
			{state.repositories.map((repository) => {
				const worktrees = state.worktrees.filter(
					(tree) => tree.repositoryRoot === repository
				);
				return (
					<section className="setup-repository" key={repository}>
						<div className="setup-list-head">
							<strong className="font-mono" title={repository}>
								{shortPath(repository)}
							</strong>
							<span>
								{worktrees.length} worktree{worktrees.length === 1 ? '' : 's'}
							</span>
						</div>
						{worktrees.map((worktree) => {
							const lane = state.lanes.find(
								(item) => item.worktreePath === worktree.path
							);
							return (
								<div className="setup-worktree" key={worktree.path}>
									<span className="setup-row-copy">
										<strong className="font-mono">{worktree.branch}</strong>
										<span title={worktree.path}>
											{shortPath(worktree.path)}
										</span>
									</span>
									<span className="setup-worktree-state">
										{lane
											? `Metro :${lane.port} · ${lane.metro}`
											: worktree.dirty
												? 'Uncommitted changes'
												: 'No lane'}
									</span>
								</div>
							);
						})}
					</section>
				);
			})}
			<p className="setup-note">
				Adding a repository won’t start a build. To run a lane, install the
				project dependencies and a compatible development client first.
			</p>
		</>
	);
}

function ConnectStage() {
	const { state } = useDesktopRuntime();
	const app = state?.devices.find((device) => device.status === 'online');
	const broker = state?.broker;
	const unavailable =
		broker?.status === 'error' || broker?.status === 'stopped';
	const [manager, setManager] = useState('pnpm');
	const [source, setSource] = useState('checkout');
	const install = `${manager} ${manager === 'npm' ? 'install' : 'add'} -D`;
	const command =
		source === 'registry'
			? `${install} @rndevtools/core @rndevtools/react-native`
			: `rndt="/path/to/rndevtools/packages"
pnpm --dir "$rndt/core" pack --out "$PWD/rndt-core.tgz" &&
pnpm --dir "$rndt/react-native" pack --out "$PWD/rndt-rn.tgz" &&
${install} ./rndt-core.tgz ./rndt-rn.tgz`;
	return (
		<div className="setup-connect">
			<div className="setup-connection" role="status">
				{app ? (
					<>
						<CircleCheck size={16} className="text-success-text" />
						{app.info.name} is connected
					</>
				) : unavailable ? (
					<>
						<CircleAlert size={16} className="text-danger-text" />
						Broker unavailable. Open Connected App → Diagnostics for details.
					</>
				) : broker?.status === 'listening' ? (
					<>
						<CircleDashed size={16} />
						Waiting for your app on{' '}
						<code>
							{broker.host}:{broker.port}
						</code>
					</>
				) : (
					<>
						<CircleDashed size={16} />
						Starting the device broker…
					</>
				)}
			</div>
			<CodePreview
				label="Install in your app"
				value={command}
				actions={
					<>
						<select
							value={source}
							aria-label="Package source"
							onChange={(event) => setSource(event.target.value)}
						>
							<option value="checkout">Source checkout</option>
							<option value="registry">Package registry</option>
						</select>
						<select
							value={manager}
							aria-label="Package manager"
							onChange={(event) => setManager(event.target.value)}
						>
							{['pnpm', 'npm', 'yarn', 'bun'].map((name) => (
								<option key={name}>{name}</option>
							))}
						</select>
					</>
				}
			/>
			<p>
				{source === 'checkout'
					? 'Run in your app directory with pnpm. Replace /path/to/rndevtools with the path to your RN Devtools checkout. Keep both archives with your app.'
					: 'Use this only if your registry hosts both packages. For preview builds, use Source checkout.'}
			</p>
			<Disclosure title="Connect the development client">
				<p>
					Use the host adapter from your app to provide device details,
					diagnostics, authorization and actions. See the host example in the
					@rndevtools/react-native README.
				</p>
				<CodePreview label="Development entry" value={CLIENT_SNIPPET} />
			</Disclosure>
			<Disclosure title="Keep release builds clean">
				<p>
					Wrap your Metro configuration with <code>withDevtoolsPruning</code>.
					Replace each development entry with a matching stub and run{' '}
					<code>rndevtools-verify-bundle</code> on release bundles in CI.
				</p>
			</Disclosure>
		</div>
	);
}

function ExtrasStage() {
	const [checkRevision, setCheckRevision] = useState(0);
	const { state: supabase } = useSupabaseState();
	const slimming = useSlimmingRuntime();
	const { isBridgeAvailable, runOnboardingOperation } = useSimulatorRuntime();
	const [agents, setAgents] = useState<{
		busy: boolean;
		lines?: string[];
		error?: string;
		cancelled?: boolean;
	}>({ busy: false });
	const [agentsVisible, setAgentsVisible] = useState(true);
	const configure = async () => {
		setAgents({ busy: true });
		const result = await runOnboardingOperation({ kind: 'agentCli.setup' });
		if (result.completed) {
			setAgents({ busy: false, lines: result.summary ?? [] });
			setCheckRevision((revision) => revision + 1);
		} else if (result.cancelled) setAgents({ busy: false, cancelled: true });
		else
			setAgents({
				busy: false,
				error: result.error ?? 'Setup failed. Try again.',
			});
	};
	const open = (panel: 'supabase' | 'slimming') => {
		closeSetup();
		window.location.hash = `simulator/${panel}`;
	};
	return (
		<>
			<div className="setup-options">
				<button
					type="button"
					aria-pressed={agentsVisible}
					onClick={() => setAgentsVisible(true)}
				>
					Coding agents
				</button>
				<button
					type="button"
					aria-pressed={!agentsVisible}
					onClick={() => setAgentsVisible(false)}
				>
					Local tools
				</button>
			</div>
			{agentsVisible ? (
				<>
					<div className="setup-extra">
						<span className="setup-row-copy">
							<strong>Connect Claude Code and Codex</strong>
							<span>
								Register MCP, skills and instructions across projects. You’ll
								review the changes before setup.
							</span>
						</span>
						<Button
							isDisabled={!isBridgeAvailable || agents.busy}
							size="sm"
							variant="secondary"
							onPress={configure}
						>
							{agents.busy ? 'Setting up…' : 'Set up'}
						</Button>
					</div>
					{agents.lines ? (
						<Disclosure
							title="Setup report"
							meta="Restart your agents to apply changes"
						>
							<ul className="setup-outcome">
								{agents.lines.map((line) => (
									<li key={line}>{line}</li>
								))}
							</ul>
						</Disclosure>
					) : null}
					{agents.cancelled ? (
						<p role="status" className="setup-note">
							No settings changed.
						</p>
					) : null}
					{agents.error ? (
						<p role="alert" className="setup-error">
							{agents.error}
						</p>
					) : null}
					<AgentSetupCheck refreshKey={checkRevision} />
				</>
			) : (
				<>
					<div className="setup-extra">
						<span className="setup-row-copy">
							<strong>
								Local Supabase <span className="tool-tag">Alpha</span>
							</strong>
							<span>
								{!supabase.availability.platform.supported
									? 'Unavailable on this Mac.'
									: 'Run an isolated local backend for each worktree using the native Supabase CLI.'}
							</span>
						</span>
						<Button
							size="sm"
							variant="secondary"
							onPress={() => open('supabase')}
						>
							{supabase.feature.enabled ? 'Open Supabase' : 'Review Supabase'}
						</Button>
					</div>
					<div className="setup-extra">
						<span className="setup-row-copy">
							<strong>
								SimSlim <span className="tool-tag">Experimental</span>
							</strong>
							<span>
								Reduce background Simulator services and keep a restore point
								for each change.
							</span>
						</span>
						<Button
							size="sm"
							variant="secondary"
							onPress={() => open('slimming')}
						>
							{slimming.state.setting.experimentalMutationsEnabled
								? 'Open SimSlim'
								: 'Review SimSlim'}
						</Button>
					</div>
					<p className="setup-note">
						Opening a tool takes you to its workspace. Return here from Get
						started → Resume setup.
					</p>
				</>
			)}
		</>
	);
}
