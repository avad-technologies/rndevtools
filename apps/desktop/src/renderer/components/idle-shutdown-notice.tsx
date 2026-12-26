import { Button } from '@heroui/react/button';
import { Power } from 'lucide-react';
import { useEffect, useState } from 'react';
import {
	markSimulatorInUse,
	setSimulatorKeepAwake,
	shutdownCountdown,
	useIdleSimulatorShutdown,
	warnedSimulators,
} from '@/lib/idle-simulator-shutdown';
import { useSimulatorRuntime } from '@/state/simulator-runtime';
import { idleShutdownReason } from '../../shared/simulator-idle-shutdown-protocol';
import { simulatorDisplayNames } from '../../shared/simulator-work';

const COUNTDOWN_INTERVAL_MS = 5_000;

/**
 * Says in every workspace that an idle Simulator is about to shut down, with
 * ways to stop that. It reads the runtimes itself, so their pushes
 * re-render this notice and not the panel below it.
 */
export function IdleShutdownNotice() {
	const { state, error } = useIdleSimulatorShutdown();
	const { state: simulator } = useSimulatorRuntime();
	const warned = warnedSimulators(state);
	const counting = warned.length > 0;
	const [failedSave, setFailedSave] = useState<string>();
	const [now, setNow] = useState(() => Date.now());
	useEffect(() => {
		if (!counting) return;
		setNow(Date.now());
		const timer = setInterval(() => setNow(Date.now()), COUNTDOWN_INTERVAL_MS);
		return () => clearInterval(timer);
	}, [counting]);
	if (!counting && !failedSave) return null;

	const names = simulatorDisplayNames(simulator.devices);
	const nameOf = (udid: string) =>
		names.get(udid.toUpperCase()) ?? 'A Simulator';
	const keepAwake = async (udid: string, durationMinutes?: 60) => {
		// The click clears this warning immediately. Keep a failed save visible.
		if (!(await setSimulatorKeepAwake(udid, true, durationMinutes)))
			setFailedSave(nameOf(udid));
	};
	return (
		<section aria-label="Idle Simulators" className="sim-idle-warnings">
			{failedSave ? (
				<div className="offline-banner action-banner is-danger" role="alert">
					<span className="action-banner-text">
						Could not save Keep awake for {failedSave}. Try again in Simulators.
					</span>
					<Button
						size="sm"
						variant="ghost"
						onPress={() => setFailedSave(undefined)}
					>
						Dismiss
					</Button>
				</div>
			) : null}
			{warned.map(({ udid, shutdownAt, heldVia }) => (
				<div className="offline-banner action-banner" key={udid}>
					<Power aria-hidden="true" className="h-3.5 w-3.5 shrink-0" />
					<span className="action-banner-text">
						<strong>
							{nameOf(udid)} shuts down {shutdownCountdown(shutdownAt, now)}.
						</strong>{' '}
						{idleShutdownReason(state.settings.timeoutMinutes, heldVia)}
						{error ? ` ${error}` : ''}
					</span>
					<span className="action-banner-actions">
						<Button
							aria-label={`Still using ${nameOf(udid)}`}
							size="sm"
							variant="ghost"
							onPress={() => void markSimulatorInUse(udid)}
						>
							Still using it
						</Button>
						<Button
							aria-label={`Keep ${nameOf(udid)} awake for 1 hour`}
							size="sm"
							variant="ghost"
							onPress={() => void keepAwake(udid, 60)}
						>
							Keep awake for 1 hour
						</Button>
						<Button
							aria-label={`Always keep ${nameOf(udid)} awake`}
							size="sm"
							variant="ghost"
							onPress={() => void keepAwake(udid)}
						>
							Always keep awake
						</Button>
					</span>
				</div>
			))}
			{/* Announced once per Simulator; the countdown is not. */}
			<output className="sr-only">
				{warned.map(({ udid }) => `${nameOf(udid)} shuts down soon.`).join(' ')}
			</output>
		</section>
	);
}
