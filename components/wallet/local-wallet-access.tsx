"use client";

import { useEffect, useRef } from "react";
import { Button } from "@/components/ui/button";
import {
	Dialog,
	DialogContent,
	DialogDescription,
	DialogFooter,
	DialogHeader,
	DialogTitle,
} from "@/components/ui/dialog";
import { cn } from "@/lib/utils";

/**
 * The surfaces around the browser's question for reaching a wallet on this
 * computer (BRC-325): the explanation before it, the wait while it is open,
 * and the help after a block. The connect screen shows them inline; the
 * account menu shows the explanation and the help in a short dialog that
 * closes before the browser asks, so the browser's question is the only
 * thing asking.
 */

export const PRIMER_TITLE = "Find your desktop wallet";
export const PRIMER_LOOK = "Look for my wallet";
export const PRIMER_SKIP = "Not now";
export const STOP_WAITING = "Stop waiting";

export function PrimerText({ host }: { host: string }) {
	return (
		<p className="text-muted-foreground">
			Your browser will ask to let {host || "this site"} reach apps on this
			device. Allow it to find your wallet. Your keys stay in your wallet.
		</p>
	);
}

export function WaitingText() {
	return (
		<p role="status">
			Answer your browser's question near the top of the window.
		</p>
	);
}

export function BlockedHelpText() {
	return (
		<p className="text-muted-foreground">
			Your browser blocks this site from reaching apps on this device. In
			Chrome, open the control left of the address bar and allow Apps on device.
		</p>
	);
}

export function LocalWalletPrimer({
	host,
	onLook,
	onSkip,
	className,
}: {
	host: string;
	onLook: () => void;
	onSkip: () => void;
	className?: string;
}) {
	const ref = useRef<HTMLElement>(null);
	useEffect(() => {
		ref.current?.focus();
	}, []);
	return (
		<section
			ref={ref}
			aria-labelledby="local-wallet-primer-title"
			tabIndex={-1}
			className={cn("space-y-3 text-left text-sm outline-none", className)}
			onKeyDown={(event) => {
				if (event.key === "Escape") {
					event.stopPropagation();
					onSkip();
				}
			}}
		>
			<p id="local-wallet-primer-title" className="font-medium">
				{PRIMER_TITLE}
			</p>
			<PrimerText host={host} />
			<div className="grid grid-cols-2 gap-2">
				<Button variant="secondary" onClick={onLook}>
					{PRIMER_LOOK}
				</Button>
				<Button variant="secondary" onClick={onSkip}>
					{PRIMER_SKIP}
				</Button>
			</div>
		</section>
	);
}

export function LocalWalletWaiting({
	onStop,
	className,
}: {
	onStop: () => void;
	className?: string;
}) {
	return (
		<div className={cn("space-y-3 text-left text-sm", className)}>
			<WaitingText />
			<Button variant="secondary" size="sm" onClick={onStop}>
				{STOP_WAITING}
			</Button>
		</div>
	);
}

export function LocalWalletBlockedHelp({
	onHide,
	className,
}: {
	onHide: () => void;
	className?: string;
}) {
	return (
		<section
			aria-label="Your browser blocks this site from reaching apps on this computer"
			className={cn("space-y-2 text-left text-sm", className)}
		>
			<BlockedHelpText />
			<Button variant="ghost" size="sm" onClick={onHide}>
				Hide
			</Button>
		</section>
	);
}

/**
 * The account menu's dialog for a desktop wallet: the short explanation
 * before the browser's question, or the help after a block. Look closes it
 * first, so the browser's own question is the only thing on screen.
 */
export function LocalWalletDialog({
	panel,
	host,
	onLook,
	onClose,
}: {
	panel: "primer" | "help" | null;
	host: string;
	onLook: () => void;
	onClose: () => void;
}) {
	return (
		<Dialog
			open={panel !== null}
			onOpenChange={(open) => {
				if (!open) onClose();
			}}
		>
			<DialogContent className="sm:max-w-sm">
				<DialogHeader>
					<DialogTitle>
						{panel === "help" ? "Desktop wallet blocked" : PRIMER_TITLE}
					</DialogTitle>
					<DialogDescription asChild>
						<div className="text-sm">
							{panel === "help" ? (
								<BlockedHelpText />
							) : (
								<PrimerText host={host} />
							)}
						</div>
					</DialogDescription>
				</DialogHeader>
				<DialogFooter>
					{panel === "help" ? (
						<Button onClick={onClose}>OK</Button>
					) : (
						<>
							<Button variant="secondary" onClick={onClose}>
								{PRIMER_SKIP}
							</Button>
							<Button onClick={onLook}>{PRIMER_LOOK}</Button>
						</>
					)}
				</DialogFooter>
			</DialogContent>
		</Dialog>
	);
}
