import { CircleArrowDown, LoaderCircle, RotateCw } from 'lucide-react';
import { useEffect, useState } from 'react';
import type { UpdateState } from '../../shared/update-protocol';

export function UpdateButton() {
	const [state, setState] = useState<UpdateState>({ status: 'idle' });
	useEffect(() => {
		const bridge = window.rnDevtools;
		if (!bridge?.subscribeUpdateState) return;
		let awaitingInitial = true;
		const unsubscribe = bridge.subscribeUpdateState((next) => {
			awaitingInitial = false;
			setState(next);
		});
		void bridge
			.getUpdateState()
			.then((initial) => {
				if (awaitingInitial) setState(initial);
			})
			.catch(() => {});
		return () => {
			awaitingInitial = false;
			unsubscribe();
		};
	}, []);

	if (state.status === 'idle') return null;
	const { version, status } = state;
	const busy = status === 'downloading' || status === 'installing';
	const failed = status === 'failed';
	const Icon = busy ? LoaderCircle : failed ? RotateCw : CircleArrowDown;
	const label = {
		available: 'Update available',
		downloading: 'Downloading',
		installing: 'Installing…',
		failed: 'Retry update',
	}[status];
	const hint = failed
		? state.step === 'download'
			? 'Could not download or verify the update. Check your connection and try again.'
			: 'Installation failed. Check that RN Devtools is in a writable Applications folder and try again.'
		: `Update RN Devtools to ${version} and restart`;
	return (
		<button
			type="button"
			className="desktop-update"
			title={hint}
			aria-label={`${label} · RN Devtools ${version}`}
			disabled={busy}
			onClick={() => {
				void window.rnDevtools?.installUpdate().catch(() => {
					setState({ status: 'failed', version, step: 'install' });
				});
			}}
		>
			<Icon
				size={15}
				aria-hidden="true"
				className={busy ? 'motion-safe:animate-spin' : ''}
			/>
			<span>{label}</span>
			<small>
				{state.status === 'downloading' ? `${state.percent}%` : version}
			</small>
		</button>
	);
}
