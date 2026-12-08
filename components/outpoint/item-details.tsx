"use client";

import { Check, Copy, Info } from "lucide-react";
import Link from "next/link";
import { useState } from "react";
import { Button } from "@/components/ui/button";
import { DetailList, DetailRow } from "@/components/ui/detail-list";
import {
	Popover,
	PopoverContent,
	PopoverTrigger,
} from "@/components/ui/popover";

export interface ItemHistoryEntry {
	outpoint: string;
	spent: boolean;
}

const short = (outpoint: string) =>
	outpoint.length > 20
		? `${outpoint.slice(0, 8)}…${outpoint.slice(-8)}`
		: outpoint;

function CopyValue({ value, label }: { value: string; label: string }) {
	const [copied, setCopied] = useState(false);
	const [failed, setFailed] = useState(false);
	const copy = () => {
		// navigator.clipboard is missing off HTTPS; then the full value is shown
		// to select by hand.
		if (!navigator.clipboard) {
			setFailed(true);
			return;
		}
		navigator.clipboard.writeText(value).then(
			() => {
				setFailed(false);
				setCopied(true);
				setTimeout(() => setCopied(false), 1500);
			},
			(error: unknown) => {
				console.error("[outpoint] copy failed", error);
				setFailed(true);
			},
		);
	};
	return (
		<span className="inline-flex flex-col items-end gap-1">
			<span className="inline-flex items-center gap-1">
				<span title={value}>{short(value)}</span>
				<Button
					type="button"
					variant="ghost"
					size="icon"
					className="size-6"
					aria-label={`Copy ${label}`}
					onClick={copy}
				>
					{copied ? (
						<Check className="size-3.5" />
					) : (
						<Copy className="size-3.5" />
					)}
				</Button>
			</span>
			{failed && (
				<span role="alert" className="flex flex-col items-end gap-0.5">
					<span className="font-sans text-destructive">
						Couldn’t copy. Select it here:
					</span>
					<span className="select-all break-all text-right">{value}</span>
				</span>
			)}
		</span>
	);
}

/**
 * The details most people don't need, behind an info button: the item's ID,
 * its first version, the seller, the exact file type and where it has been.
 */
export function ItemDetails({
	outpoint,
	origin,
	seller,
	contentType,
	history,
	historyAvailable,
}: {
	outpoint: string;
	origin: string;
	seller?: string;
	contentType?: string;
	history: ItemHistoryEntry[];
	historyAvailable: boolean;
}) {
	return (
		<Popover>
			<PopoverTrigger asChild>
				<Button
					type="button"
					variant="ghost"
					size="icon"
					className="size-7 text-muted-foreground"
					aria-label="Item details"
				>
					<Info className="size-4" />
				</Button>
			</PopoverTrigger>
			<PopoverContent align="start" className="w-80 max-w-[calc(100vw-2rem)]">
				<DetailList className="gap-2 text-xs">
					<DetailRow label="ID">
						<CopyValue value={outpoint} label="ID" />
					</DetailRow>
					{origin !== outpoint && (
						<DetailRow label="First version">
							<Link
								href={`/outpoint/${origin}`}
								className="underline-offset-4 hover:underline"
							>
								{short(origin)}
							</Link>
						</DetailRow>
					)}
					{seller && (
						<DetailRow label="Seller">
							<CopyValue value={seller} label="seller address" />
						</DetailRow>
					)}
					{contentType && (
						<DetailRow label="File type">{contentType}</DetailRow>
					)}
				</DetailList>
				<div className="mt-3 border-t border-border pt-3">
					<p className="mb-2 text-xs text-muted-foreground">History</p>
					{!historyAvailable ? (
						<p className="text-xs text-muted-foreground" role="status">
							History unavailable right now.
						</p>
					) : history.length === 0 ? (
						<p className="text-xs text-muted-foreground">No moves yet.</p>
					) : (
						<ul className="flex max-h-48 flex-col gap-1 overflow-y-auto font-mono text-xs">
							{history.map((entry) => (
								<li
									key={entry.outpoint}
									className="flex min-w-0 items-center justify-between gap-3"
								>
									<Link
										href={`/outpoint/${entry.outpoint}`}
										className="min-w-0 truncate underline-offset-4 hover:underline"
										aria-current={
											entry.outpoint === outpoint ? "page" : undefined
										}
									>
										{short(entry.outpoint)}
									</Link>
									<span className="shrink-0 font-sans text-muted-foreground">
										{entry.spent ? "Moved" : "Current"}
									</span>
								</li>
							))}
						</ul>
					)}
				</div>
			</PopoverContent>
		</Popover>
	);
}
