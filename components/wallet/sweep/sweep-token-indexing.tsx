"use client";

import type { OneSatContext } from "@1sat/actions";
import { Info, Loader2, RefreshCw, TriangleAlert } from "lucide-react";
import { useCallback, useEffect, useState } from "react";
import { Button } from "@/components/ui/button";
import {
	Popover,
	PopoverContent,
	PopoverTrigger,
} from "@/components/ui/popover";
import { formatBsv } from "@/lib/wallet/sweep-summary";
import {
	type IndexingToken,
	payTokenIndexing,
	quoteTokenIndexing,
} from "@/lib/wallet/token-indexing";

type RowState =
	| { kind: "quoting" }
	| { kind: "quote-failed"; message: string }
	| { kind: "quoted"; sats: number }
	| { kind: "confirming"; sats: number }
	| { kind: "paying"; sats: number }
	| { kind: "paid"; filed: boolean }
	| { kind: "pay-failed"; sats: number; message: string };

/**
 * BSV-21 tokens the sweep can't move until the token index checks them. Each
 * row shows what the index asks to catch up on the token, and pays it from
 * this wallet on a second tap. Check again reruns the host's scan, which then
 * moves whatever the index has checked.
 */
export function SweepTokenIndexing({
	tokens,
	context,
	onCheckAgain,
	checkAgainLabel = "Check again",
}: {
	tokens: IndexingToken[];
	context: OneSatContext | null;
	onCheckAgain: () => void;
	checkAgainLabel?: string;
}) {
	if (tokens.length === 0 || !context) return null;
	return (
		<div className="flex flex-col gap-2">
			<div className="flex items-center gap-1.5 text-muted-foreground text-xs">
				<span>Needs indexing before it can move</span>
				<Popover>
					<PopoverTrigger
						aria-label="About token indexing"
						className="rounded-full p-0.5 hover:text-foreground"
					>
						<Info aria-hidden="true" className="size-3.5" />
					</PopoverTrigger>
					<PopoverContent className="w-72 text-sm">
						A token can only move once its index has checked it. The index
						checks a token after it's paid to track it. The payment goes to that
						token's index, helps everyone who holds the token, and isn't
						refunded. Indexing can take a few minutes after you pay.
					</PopoverContent>
				</Popover>
			</div>
			<div className="divide-y overflow-hidden rounded-xl border bg-card">
				{tokens.map((token) => (
					<IndexingRow key={token.tokenId} token={token} context={context} />
				))}
			</div>
			<Button variant="outline" size="sm" onClick={onCheckAgain}>
				<RefreshCw data-icon="inline-start" />
				{checkAgainLabel}
			</Button>
		</div>
	);
}

function IndexingRow({
	token,
	context,
}: {
	token: IndexingToken;
	context: OneSatContext;
}) {
	const [state, setState] = useState<RowState>({ kind: "quoting" });

	const quote = useCallback(async () => {
		setState({ kind: "quoting" });
		try {
			const sats = await quoteTokenIndexing(context, token.tokenId);
			setState({ kind: "quoted", sats });
		} catch (error) {
			console.error(
				`[token-indexing] quote for ${token.tokenId} failed:`,
				error,
			);
			setState({
				kind: "quote-failed",
				message: "Couldn't get the indexing cost.",
			});
		}
	}, [context, token.tokenId]);

	useEffect(() => {
		void quote();
	}, [quote]);

	const pay = async (sats: number) => {
		setState({ kind: "paying", sats });
		try {
			const paid = await payTokenIndexing(context, token.tokenId);
			setState({ kind: "paid", filed: paid.filed });
		} catch (error) {
			setState({
				kind: "pay-failed",
				sats,
				message:
					error instanceof Error
						? error.message
						: "The indexing payment failed. Nothing was paid.",
			});
		}
	};

	return (
		<div className="flex min-h-14 flex-wrap items-center gap-3 px-4 py-3">
			<span className="flex size-10 shrink-0 items-center justify-center rounded-lg bg-muted text-muted-foreground">
				<TriangleAlert aria-hidden="true" className="size-5" />
			</span>
			<div className="min-w-0 flex-1 text-sm">
				<p className="truncate font-medium">{token.ticker}</p>
				<p className="text-muted-foreground text-xs">{caption(state)}</p>
			</div>
			<RowAction
				state={state}
				onRetryQuote={() => void quote()}
				onConfirm={(sats) => setState({ kind: "confirming", sats })}
				onCancel={(sats) => setState({ kind: "quoted", sats })}
				onPay={(sats) => void pay(sats)}
			/>
		</div>
	);
}

function caption(state: RowState): string {
	switch (state.kind) {
		case "quoting":
			return "Checking the cost…";
		case "quote-failed":
			return state.message;
		case "quoted":
			return state.sats > 0
				? `Indexing costs ${formatBsv(state.sats)} BSV`
				: "Indexing is underway. Check again in a few minutes.";
		case "confirming":
			return `Pay ${formatBsv(state.sats)} BSV from this wallet?`;
		case "paying":
			return "Paying…";
		case "paid":
			return state.filed
				? "Paid. Check again in a few minutes."
				: "Paid. The index picks it up within about 20 minutes.";
		case "pay-failed":
			return state.message;
	}
}

function RowAction({
	state,
	onRetryQuote,
	onConfirm,
	onCancel,
	onPay,
}: {
	state: RowState;
	onRetryQuote: () => void;
	onConfirm: (sats: number) => void;
	onCancel: (sats: number) => void;
	onPay: (sats: number) => void;
}) {
	switch (state.kind) {
		case "quoting":
		case "paying":
			return (
				<Loader2
					aria-hidden="true"
					className="size-4 text-muted-foreground motion-safe:animate-spin"
				/>
			);
		case "quote-failed":
			return (
				<Button variant="outline" size="sm" onClick={onRetryQuote}>
					Retry
				</Button>
			);
		case "quoted":
		case "pay-failed":
			return state.sats > 0 ? (
				<Button size="sm" onClick={() => onConfirm(state.sats)}>
					Fund
				</Button>
			) : null;
		case "confirming":
			return (
				<div className="flex gap-2">
					<Button
						variant="outline"
						size="sm"
						onClick={() => onCancel(state.sats)}
					>
						Cancel
					</Button>
					<Button size="sm" onClick={() => onPay(state.sats)}>
						Pay
					</Button>
				</div>
			);
		case "paid":
			return null;
	}
}
