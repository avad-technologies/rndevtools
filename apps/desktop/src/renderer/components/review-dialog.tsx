import { Button } from '@heroui/react/button';
import { X } from 'lucide-react';
import { type ReactNode, useEffect, useRef } from 'react';
export function ReviewDialog({
	title,
	children,
	close,
}: {
	title: string;
	children: ReactNode;
	close: () => void;
}) {
	const ref = useRef<HTMLDialogElement>(null);
	useEffect(() => {
		const dialog = ref.current;
		dialog?.showModal();
		dialog?.querySelector('input[type="search"]')?.closest('input')?.focus();
		return () => dialog?.close();
	}, []);
	return (
		<dialog
			ref={ref}
			aria-label={title}
			className="review-dialog no-drag"
			onCancel={(e) => {
				e.preventDefault();
				close();
			}}
		>
			<div className="review-title">
				<h2>{title}</h2>
				<Button
					variant="ghost"
					size="sm"
					isIconOnly
					aria-label="Close dialog"
					onPress={close}
				>
					<X size={16} />
				</Button>
			</div>
			{children}
		</dialog>
	);
}
