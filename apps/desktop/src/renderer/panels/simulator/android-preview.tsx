import { Button } from '@heroui/react/button';
import {
	ArrowLeft,
	Eye,
	House,
	LoaderCircle,
	ScreenShareOff,
	Smartphone,
} from 'lucide-react';
import { type PointerEvent, useEffect, useRef, useState } from 'react';
import { pointerToRatio } from '@/components/controllable-screen';
import type { AndroidOperation } from '../../../shared/android-protocol';

type Gesture = { id: number; x: number; y: number; time: number };

export function AndroidPreview({
	serial,
	transportId,
	readOnly,
	busy,
	input,
}: {
	serial: string | undefined;
	transportId: string | undefined;
	readOnly: boolean;
	busy: boolean;
	input: (op: AndroidOperation) => void;
}) {
	const [live, setLive] = useState(false);
	const [image, setImage] = useState('');
	const [error, setError] = useState('');
	const gesture = useRef<Gesture | undefined>(undefined);
	const capturePending = useRef(false);
	const interactive = !!serial && !!transportId && !busy && !readOnly;

	// Screen access is opt-in for each emulator transport. Pause while hidden,
	// during a gesture, or while waiting for an input operation to finish.
	useEffect(() => {
		if (!live || !serial || !transportId || busy) return;
		let disposed = false;
		let timer: number;
		async function capture(target: string) {
			if (!document.hidden && !gesture.current && !capturePending.current) {
				capturePending.current = true;
				try {
					const result = await window.rnDevtools?.runAndroidOperation({
						operation: 'capture',
						serial: target,
						transportId,
					});
					if (disposed) return;
					if (!result?.image || result.error)
						throw new Error(
							result?.error ?? 'Could not read the emulator screen.'
						);
					if (!gesture.current) setImage(result.image);
				} catch (error) {
					if (disposed) return;
					setLive(false);
					setImage('');
					setError(
						error instanceof Error ? error.message : 'Screen capture failed.'
					);
					return;
				} finally {
					capturePending.current = false;
				}
			}
			if (!disposed)
				timer = window.setTimeout(() => void capture(target), 1200);
		}
		void capture(serial);
		return () => {
			disposed = true;
			window.clearTimeout(timer);
		};
	}, [live, serial, transportId, busy]);

	function press(event: PointerEvent<HTMLImageElement>) {
		if (!interactive || !event.isPrimary || event.button !== 0) return;
		const frame = event.currentTarget;
		frame.setPointerCapture(event.pointerId);
		gesture.current = {
			id: event.pointerId,
			x: event.clientX,
			y: event.clientY,
			time: event.timeStamp,
		};
	}

	function release(event: PointerEvent<HTMLImageElement>) {
		const start = gesture.current;
		if (!start || start.id !== event.pointerId) return;
		gesture.current = undefined;
		if (!interactive || !serial) return;
		const rect = event.currentTarget.getBoundingClientRect();
		const from = pointerToRatio(rect, start.x, start.y);
		const to = pointerToRatio(rect, event.clientX, event.clientY);
		if (!from || !to) return;
		const base = { operation: 'input', serial, transportId } as const;
		if (Math.hypot(event.clientX - start.x, event.clientY - start.y) < 6) {
			input({ ...base, kind: 'tap', ...to });
		} else {
			input({
				...base,
				kind: 'swipe',
				fromX: from.x,
				fromY: from.y,
				toX: to.x,
				toY: to.y,
				durationMs: Math.min(
					5000,
					Math.max(50, Math.round(event.timeStamp - start.time))
				),
			});
		}
	}

	return (
		<div className="android-preview">
			<header>
				<h2>Screen</h2>
				{serial && transportId ? (
					<Button
						variant="ghost"
						size="sm"
						onPress={() => {
							setImage('');
							setError('');
							setLive(!live);
						}}
					>
						{live ? (
							<>
								<ScreenShareOff />
								Hide screen
							</>
						) : (
							<>
								<Eye />
								View screen
							</>
						)}
					</Button>
				) : null}
			</header>
			<div className="android-stage">
				{image ? (
					<img
						draggable={false}
						src={image}
						alt={`${serial} screen`}
						data-interactive={interactive}
						onPointerDown={press}
						onPointerUp={release}
						onLostPointerCapture={() => {
							gesture.current = undefined;
						}}
					/>
				) : live ? (
					<LoaderCircle
						className="animate-spin size-5"
						aria-label="Loading emulator screen"
					/>
				) : (
					<div>
						<Smartphone className="size-8 mx-auto mb-3" strokeWidth={1.2} />
						{error ? (
							<p role="alert">{error}</p>
						) : (
							<p>
								{serial && transportId
									? readOnly
										? 'View this emulator in read-only mode.'
										: 'View the screen to send taps and swipes.'
									: 'The preview is available when the emulator is running.'}
							</p>
						)}
					</div>
				)}
			</div>
			{serial && transportId ? (
				<footer>
					{readOnly ? (
						<span>View only</span>
					) : (
						<>
							<Button
								variant="ghost"
								size="sm"
								isDisabled={busy}
								onPress={() =>
									input({
										operation: 'input',
										serial,
										transportId,
										kind: 'back',
									})
								}
							>
								<ArrowLeft />
								Back
							</Button>
							<Button
								variant="ghost"
								size="sm"
								isDisabled={busy}
								onPress={() =>
									input({
										operation: 'input',
										serial,
										transportId,
										kind: 'home',
									})
								}
							>
								<House />
								Home
							</Button>
						</>
					)}
				</footer>
			) : null}
		</div>
	);
}
