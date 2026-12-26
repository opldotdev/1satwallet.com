"use client";

import { InfoIcon } from "lucide-react";
import type * as React from "react";
import { useRef, useState } from "react";

import {
	Popover,
	PopoverContent,
	PopoverTrigger,
} from "@/components/ui/popover";
import { cn } from "@/lib/utils";

/**
 * Small "i" mark that reveals detail. Opens on mouse hover, and toggles on
 * click or tap for touch devices that never fire a hover event.
 */
export function InfoHint({
	children,
	className,
	label = "More detail",
}: {
	children: React.ReactNode;
	className?: string;
	label?: string;
}) {
	const [open, setOpen] = useState(false);
	// A click right after a hover opened it keeps it open instead of closing it.
	const openedByHover = useRef(false);
	return (
		<Popover open={open} onOpenChange={setOpen}>
			<PopoverTrigger asChild>
				<button
					type="button"
					aria-label={label}
					onClick={(event) => {
						event.preventDefault();
						event.stopPropagation();
						if (openedByHover.current) {
							openedByHover.current = false;
							setOpen(true);
							return;
						}
						setOpen((value) => !value);
					}}
					onPointerEnter={(event) => {
						if (event.pointerType !== "mouse" || open) return;
						openedByHover.current = true;
						setOpen(true);
					}}
					onPointerLeave={(event) => {
						if (event.pointerType !== "mouse") return;
						openedByHover.current = false;
						setOpen(false);
					}}
					className="-m-1 inline-flex size-6 shrink-0 items-center justify-center rounded-full text-muted-foreground transition-colors hover:text-foreground focus-visible:outline-none focus-visible:ring-1 focus-visible:ring-ring"
				>
					<InfoIcon className="size-3.5" aria-hidden />
				</button>
			</PopoverTrigger>
			<PopoverContent
				className={cn("w-auto max-w-xs text-sm", className)}
				onOpenAutoFocus={(event) => event.preventDefault()}
			>
				{children}
			</PopoverContent>
		</Popover>
	);
}
