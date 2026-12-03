"use client";

import type { OneSatContext } from "@1sat/actions";
import { PublicKey } from "@bsv/sdk";
import { Info, Loader2, RefreshCw } from "lucide-react";
import { useEffect, useRef, useState } from "react";
import { Button } from "@/components/ui/button";
import {
	Popover,
	PopoverContent,
	PopoverTrigger,
} from "@/components/ui/popover";
import type {
	SweepAuditKind,
	SweepIndexingPayment,
} from "@/lib/sweep-audit/record";
import { formatBsv } from "@/lib/wallet/sweep-summary";
import {
	type IndexingDecision,
	type IndexingQuote,
	type IndexingToken,
	indexingRecipient,
	payTokenIndexing,
	quoteTokenIndexing,
	retryTokenIndexingPayment,
} from "@/lib/wallet/token-indexing";

export interface SweepTokenIndexingProps {
	tokens: IndexingToken[];
	context: OneSatContext | null;
	identityKey: string | null;
	kind: SweepAuditKind;
	onCheckAgain: () => void;
}

type RowState =
	| IndexingDecision
	| { kind: "quoting" | "paying" }
	| { kind: "confirming"; quote: IndexingQuote }
	| { kind: "pay-failed" | "quote-failed"; message: string };

function paymentCaption(payment: SweepIndexingPayment): string {
	if (payment.status === "sent") return "Payment sent. Waiting for the index.";
	if (payment.status === "unfiled")
		return `The payment was sent, but could not be filed with the token index. Transaction ID ${payment.txid}.`;
	return `Payment may have been sent. Transaction ID ${payment.txid}.`;
}

function payerCaption(
	{ account, chain }: Pick<IndexingQuote, "account" | "chain">,
	payer: SweepIndexingPayment["payer"],
) {
	const address = PublicKey.fromString(account).toAddress(chain);
	if (!payer) return address;
	const label =
		payer === "identity"
			? "the identity-key wallet"
			: "the legacy pay-key wallet";
	return `${label} (${address})`;
}

export function SweepTokenIndexing(props: SweepTokenIndexingProps) {
	const { tokens, context, onCheckAgain, identityKey } = props;
	const [busy, setBusy] = useState(false);
	const [checkError, setCheckError] = useState("");
	const [hidden, setHidden] = useState<Record<string, boolean>>({});
	const paying = useRef(false);
	const liveContext = useRef(context);
	useEffect(() => {
		liveContext.current = context;
		return () => {
			liveContext.current = null;
		};
	}, [context]);

	if (tokens.length === 0 || !context || !identityKey) return null;
	const checkAgain = async () => {
		if (paying.current) return;
		paying.current = true;
		setBusy(true);
		setCheckError("");
		try {
			const results = await Promise.allSettled(
				tokens.map(({ tokenId }) =>
					retryTokenIndexingPayment(context, tokenId),
				),
			);
			const failures = results.flatMap((result) =>
				result.status === "rejected"
					? [
							result.reason instanceof Error
								? result.reason.message
								: String(result.reason),
						]
					: [],
			);
			if (failures.length) setCheckError(failures.join(" "));
			else await onCheckAgain();
		} catch (error) {
			setCheckError(error instanceof Error ? error.message : String(error));
		} finally {
			paying.current = false;
			setBusy(false);
		}
	};

	return (
		<div
			className={
				tokens.every((token) => hidden[token.tokenId])
					? "hidden"
					: "flex flex-col gap-2"
			}
		>
			<div className="flex items-center gap-1.5 text-muted-foreground text-xs">
				<span>Token indexing</span>
				<Popover>
					<PopoverTrigger
						aria-label="About token indexing"
						className="rounded-full p-0.5 hover:text-foreground"
					>
						<Info aria-hidden="true" className="size-3.5" />
					</PopoverTrigger>
					<PopoverContent className="w-72 text-sm">
						The index checks queued outputs when it has enough funding. Your
						payment helps everyone who holds the token and isn't refunded.
						Indexing can take a few minutes after you pay.
					</PopoverContent>
				</Popover>
			</div>
			<div className="divide-y overflow-hidden rounded-xl border bg-card">
				{tokens.map((token) => (
					<IndexingRow
						key={`${identityKey}:${context.chain}:${token.tokenId}`}
						token={token}
						context={context}
						identityKey={identityKey}
						busy={busy}
						onVisibility={(visible) =>
							setHidden((rows) =>
								!!rows[token.tokenId] === !visible
									? rows
									: { ...rows, [token.tokenId]: !visible },
							)
						}
						onPay={async (quote) => {
							if (paying.current)
								throw new Error("An indexing payment is already in progress.");
							paying.current = true;
							setBusy(true);
							setCheckError("");
							try {
								return await payTokenIndexing(
									context,
									quote,
									{ kind: props.kind, identityKey },
									{ currentContext: () => liveContext.current },
								);
							} finally {
								paying.current = false;
								setBusy(false);
							}
						}}
					/>
				))}
			</div>
			{checkError && (
				<p
					role="alert"
					className="text-destructive text-xs [overflow-wrap:anywhere]"
				>
					{checkError}
				</p>
			)}
			<Button
				variant="outline"
				size="sm"
				disabled={busy}
				onClick={() => void checkAgain()}
			>
				<RefreshCw data-icon="inline-start" />
				Check again
			</Button>
		</div>
	);
}

function IndexingRow({
	token,
	context,
	identityKey,
	busy,
	onVisibility,
	onPay,
}: {
	token: IndexingToken;
	context: OneSatContext;
	identityKey: string;
	busy: boolean;
	onVisibility: (visible: boolean) => void;
	onPay: (quote: IndexingQuote) => Promise<SweepIndexingPayment>;
}) {
	const [state, setState] = useState<RowState>({ kind: "quoting" });
	const [attempt, setAttempt] = useState(0);
	const { tokenId, ticker } = token;
	const outpoints = token.outpoints.join(",");
	// biome-ignore lint/correctness/useExhaustiveDependencies: Retry explicitly requests a fresh quote.
	useEffect(() => {
		let current = true;
		setState({ kind: "quoting" });
		void quoteTokenIndexing(context, {
			tokenId,
			ticker,
			outpoints: outpoints.split(","),
		})
			.then((decision) => {
				if (current) setState(decision);
			})
			.catch((error) => {
				if (current)
					setState({
						kind: "quote-failed",
						message: error instanceof Error ? error.message : String(error),
					});
			});
		return () => {
			current = false;
		};
	}, [context, tokenId, ticker, outpoints, attempt]);

	const visible = state.kind !== "ineligible";
	useEffect(() => {
		onVisibility(visible);
	}, [visible, onVisibility]);
	if (state.kind === "ineligible") return null;

	const pay = async (quote: IndexingQuote) => {
		setState({ kind: "paying" });
		try {
			setState({ kind: "pending", payment: await onPay(quote) });
		} catch (error) {
			setState({
				kind: "pay-failed",
				message: `${error instanceof Error ? error.message : String(error)} Payment account was ${payerCaption(quote, quote.account === identityKey ? "identity" : "legacy")}.`,
			});
		}
	};
	const confirmation = state.kind === "confirming" ? state.quote : null;
	const recipients = new Map<string, number>();
	for (const output of confirmation?.outputs ?? []) {
		const recipient = indexingRecipient(
			output,
			confirmation?.chain ?? context.chain,
		);
		recipients.set(
			recipient,
			(recipients.get(recipient) ?? 0) + output.satoshis,
		);
	}

	return (
		<div className="flex flex-wrap items-center gap-3 px-4 py-3">
			<div className="min-w-0 flex-1 text-sm">
				<p className="truncate font-medium">{token.ticker}</p>
				<p className="text-muted-foreground text-xs [overflow-wrap:anywhere]">
					{caption(state, identityKey)}
				</p>
				{confirmation && (
					<ul className="mt-1 space-y-1 text-muted-foreground text-xs">
						{[...recipients].map(([recipient, satoshis]) => (
							<li key={recipient} className="[overflow-wrap:anywhere]">
								{formatBsv(satoshis)} BSV to {recipient}
							</li>
						))}
					</ul>
				)}
			</div>
			{(state.kind === "quoting" || state.kind === "paying") && (
				<Loader2
					aria-hidden="true"
					className="size-4 text-muted-foreground motion-safe:animate-spin"
				/>
			)}
			{(state.kind === "quote-failed" || state.kind === "pay-failed") && (
				<Button
					variant="outline"
					size="sm"
					disabled={busy}
					onClick={() => setAttempt((n) => n + 1)}
				>
					Retry quote
				</Button>
			)}
			{state.kind === "quote" && state.quote.satoshis > 0 && (
				<Button
					size="sm"
					disabled={busy}
					onClick={() => setState({ kind: "confirming", quote: state.quote })}
				>
					Fund
				</Button>
			)}
			{confirmation && (
				<div className="flex gap-2">
					<Button
						variant="outline"
						size="sm"
						onClick={() => setState({ kind: "quote", quote: confirmation })}
					>
						Cancel
					</Button>
					<Button
						size="sm"
						disabled={busy}
						onClick={() => void pay(confirmation)}
					>
						Pay
					</Button>
				</div>
			)}
		</div>
	);
}

function caption(state: RowState, identityKey: string): string {
	switch (state.kind) {
		case "quoting":
			return "Checking the cost…";
		case "quote":
			return state.quote.satoshis > 0
				? `Indexing costs ${formatBsv(state.quote.satoshis)} BSV`
				: "Indexing is underway. Check again in a few minutes.";
		case "confirming": {
			return `Pay ${formatBsv(state.quote.satoshis)} BSV from ${payerCaption(state.quote, state.quote.account === identityKey ? "identity" : "legacy")}?`;
		}
		case "paying":
			return "Paying…";
		case "pending":
			return `${paymentCaption(state.payment)} Payment account was ${payerCaption(state.payment, state.payment.payer)}.`;
		case "quote-failed":
		case "pay-failed":
			return state.message;
		case "ineligible":
			return "";
	}
}
