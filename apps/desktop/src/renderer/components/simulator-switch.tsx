import { Switch } from '@heroui/react/switch';
import { type ReactNode, useId } from 'react';

type SwitchProps = {
	'aria-describedby'?: string;
	'aria-label'?: string;
	className?: string;
	isDisabled?: boolean;
	isSelected: boolean;
	onChange: (selected: boolean) => void;
};

/**
 * Switch.Content owns the input and its label. Keep the track inside it so
 * clicking either the track or the text operates the same control.
 */
export function SimulatorSwitch({
	children,
	controlFirst,
	...props
}: SwitchProps & { children?: ReactNode; controlFirst?: boolean }) {
	const track = (
		<Switch.Control>
			<Switch.Thumb />
		</Switch.Control>
	);
	return (
		<Switch {...props} size="sm">
			<Switch.Content>
				{controlFirst ? track : null}
				{children}
				{controlFirst ? null : track}
			</Switch.Content>
		</Switch>
	);
}

export function SimulatorFieldSwitch({
	label,
	icon,
	description,
	'aria-describedby': reason,
	...props
}: SwitchProps & {
	label: string;
	icon?: ReactNode;
	description?: ReactNode;
}) {
	const descriptionId = useId();
	const describedBy = [description ? descriptionId : undefined, reason]
		.filter(Boolean)
		.join(' ');
	return (
		<SimulatorSwitch
			{...props}
			aria-label={label}
			{...(describedBy ? { 'aria-describedby': describedBy } : {})}
		>
			{icon ? <span className="sim-setting-icon">{icon}</span> : null}
			<span className="sim-switch-copy">
				<strong>{label}</strong>
				{description ? <small id={descriptionId}>{description}</small> : null}
			</span>
		</SimulatorSwitch>
	);
}
