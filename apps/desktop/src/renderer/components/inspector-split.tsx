import { type ReactNode, useState } from 'react';

export function InspectorSplit({
	children,
	detail,
}: {
	children: ReactNode;
	detail: ReactNode;
}) {
	const [percent, resize] = useState(42);
	return (
		<div
			className="split-panel inspector-split"
			style={{
				gridTemplateColumns: `minmax(0,1fr) 6px clamp(288px,${percent}%,calc(100% - 330px))`,
			}}
		>
			{children}
			<input
				type="range"
				className="pane-grip"
				aria-label="Inspector width"
				aria-orientation="horizontal"
				min={30}
				max={62}
				value={percent}
				onChange={(e) => resize(e.currentTarget.valueAsNumber)}
				onPointerDown={(e) => {
					e.preventDefault();
					e.currentTarget.focus();
					e.currentTarget.setPointerCapture(e.pointerId);
				}}
				onPointerMove={(e) => {
					if (!e.currentTarget.hasPointerCapture(e.pointerId)) return;
					const rect = e.currentTarget.parentElement?.getBoundingClientRect();
					if (rect)
						resize(
							Math.min(
								62,
								Math.max(
									30,
									Math.round((100 * (rect.right - e.clientX)) / rect.width)
								)
							)
						);
				}}
			/>
			<aside className="detail-pane">{detail}</aside>
		</div>
	);
}
