"use client";

import { Check, Copy } from "lucide-react";
import { useEffect, useState } from "react";
import { Button } from "@/components/ui/button";
import { useCopyWithSound } from "@/hooks/use-copy-with-sound";
import { cn } from "@/lib/utils";

const COPIED_MS = 1500;

/** Copies `value`, then shows a check for a moment. */
export function CopyValueButton({
	value,
	label,
	className,
	size = "icon",
	variant = "outline",
}: {
	value: string | null;
	label: string;
	className?: string;
	size?: "icon" | "icon-sm";
	variant?: "outline" | "ghost";
}) {
	const [, copy] = useCopyWithSound();
	const [copied, setCopied] = useState<string | null>(null);
	useEffect(() => {
		if (!copied) return;
		const timer = setTimeout(() => setCopied(null), COPIED_MS);
		return () => clearTimeout(timer);
	}, [copied]);
	const done = copied !== null && copied === value;
	return (
		<Button
			aria-label={done ? `Copied ${label}` : `Copy ${label}`}
			className={className}
			disabled={!value}
			onClick={(event) => {
				event.preventDefault();
				if (!value) return;
				void copy(value).then((ok) => {
					if (ok) setCopied(value);
					else console.error("[receive] copy failed", { label });
				});
			}}
			size={size}
			title={done ? "Copied" : "Copy"}
			type="button"
			variant={variant}
		>
			{done ? (
				<Check aria-hidden="true" className="text-success" />
			) : (
				<Copy aria-hidden="true" />
			)}
		</Button>
	);
}

type Shown = "handle" | "address";

/**
 * Where to send to this wallet, in one row: the handle when it has one, with
 * a Handle / Address switch, and one copy button for what is showing.
 * Without a handle it is the address alone.
 */
export function ReceiveValueRow({
	handle,
	address,
	addressLabel,
	addressPlaceholder,
}: {
	handle: string | null;
	address: string | null;
	addressLabel: string;
	/** Shown in place of a missing address ("Locked", "Unavailable"). */
	addressPlaceholder: string;
}) {
	const [picked, setPicked] = useState<Shown>("handle");
	const shown: Shown = handle && picked === "handle" ? "handle" : "address";
	const value = shown === "handle" ? handle : address;
	return (
		<div className="flex flex-col gap-1 rounded-md border border-border/50 bg-muted/50 p-2">
			<div className="flex items-center justify-between gap-2">
				<span className="text-[10px] font-medium text-muted-foreground uppercase">
					{shown === "handle" ? "Your handle" : addressLabel}
				</span>
				{handle && (
					<fieldset
						aria-label="Show handle or address"
						className="flex rounded-full bg-background/60 p-0.5"
					>
						{(["handle", "address"] as const).map((option) => (
							<button
								aria-pressed={shown === option}
								className={cn(
									"rounded-full px-2 py-0.5 text-[10px] font-medium capitalize transition-colors",
									shown === option
										? "bg-primary text-primary-foreground"
										: "text-muted-foreground hover:text-foreground",
								)}
								key={option}
								onClick={(event) => {
									event.preventDefault();
									setPicked(option);
								}}
								type="button"
							>
								{option}
							</button>
						))}
					</fieldset>
				)}
			</div>
			<div className="flex items-center justify-between gap-2">
				<span
					className="min-w-0 truncate font-mono text-xs text-foreground/80"
					title={value ?? undefined}
				>
					{value ?? addressPlaceholder}
				</span>
				<CopyValueButton
					className="h-6 w-6 shrink-0"
					label={shown === "handle" ? "handle" : addressLabel.toLowerCase()}
					value={value}
					variant="ghost"
				/>
			</div>
		</div>
	);
}
