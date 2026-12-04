"use client";

import type { OneSatContext } from "@1sat/actions";
import { PublicKey } from "@bsv/sdk";
import { Info, Loader2, RefreshCw } from "lucide-react";
import { useEffect, useRef, useState } from "react";
import { toast } from "sonner";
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
	type PreparedIndexingQuote,
	payTokenIndexing,
	quoteTokenIndexing,
	retryTokenIndexingPayment,
	unresolvedIndexingPayments,
} from "@/lib/wallet/token-indexing";

export interface SweepTokenIndexingProps {
	tokens: IndexingToken[];
	context: OneSatContext | null;
	identityKey: string | null;
	kind: SweepAuditKind;
	onCheckAgain: () => void | Promise<void>;
}

type RowState =
	| IndexingDecision
	| { kind: "quoting" | "paying" }
	| { kind: "confirming"; quote: PreparedIndexingQuote }
	| { kind: "pay-failed" | "quote-failed"; message: string };

type PendingPayment = Extract<IndexingDecision, { kind: "pending" }>["payment"];

function canRelease(payment: PendingPayment) {
	return payment.status === "preparing" || payment.status === "prepared";
}

function paymentCaption(payment: PendingPayment): string {
	if (payment.status === "preparing")
		return "Payment preparation was interrupted. You can release any reserved inputs.";
	if (payment.status === "prepared")
		return "Payment was never approved. Release the reserved inputs to try again.";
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
	const [refresh, setRefresh] = useState(0);
	const [hidden, setHidden] = useState<Record<string, boolean>>({});
	const [recovery, setRecovery] = useState<{
		context: OneSatContext;
		identityKey: string;
		payments: PendingPayment[];
	} | null>(null);
	const paying = useRef(false);
	const liveContext = useRef(context);
	useEffect(() => {
		liveContext.current = context;
		return () => {
			liveContext.current = null;
		};
	}, [context]);

	// biome-ignore lint/correctness/useExhaustiveDependencies: Rescanning and finishing a payment can change the checkpoints.
	useEffect(() => {
		if (!context || !identityKey || busy) return;
		let current = true;
		void unresolvedIndexingPayments(context)
			.then((payments) => {
				if (current) setRecovery({ context, identityKey, payments });
			})
			.catch((error) => {
				if (current)
					toast.error(error instanceof Error ? error.message : String(error));
			});
		return () => {
			current = false;
		};
	}, [context, identityKey, tokens, busy, refresh]);

	if (!context || !identityKey) return null;
	const orphanedPayments =
		recovery?.context === context && recovery.identityKey === identityKey
			? recovery.payments.filter(
					(payment) =>
						!tokens.some((token) => token.tokenId === payment.tokenId),
				)
			: [];
	if (!tokens.length && !orphanedPayments.length) return null;
	const checkAgain = async (tokenId?: string) => {
		if (paying.current) return;
		paying.current = true;
		setBusy(true);
		try {
			const ids = tokenId
				? [tokenId]
				: (await unresolvedIndexingPayments(context)).map(
						(payment) => payment.tokenId,
					);
			const results = await Promise.allSettled(
				ids.map((id) => retryTokenIndexingPayment(context, id)),
			);
			for (const result of results) {
				if (result.status === "rejected") {
					const error = result.reason;
					toast.error(error instanceof Error ? error.message : String(error));
				} else if (result.value?.kind === "failed") {
					toast.error(result.value.message);
				}
			}
			setRefresh((n) => n + 1);
			await onCheckAgain();
		} catch (error) {
			toast.error(error instanceof Error ? error.message : String(error));
		} finally {
			paying.current = false;
			setBusy(false);
		}
	};

	return (
		<div
			className={
				!orphanedPayments.length &&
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
				{orphanedPayments.map((payment) => (
					<div key={payment.tokenId} className="min-w-0 px-4 py-3 text-sm">
						<p className="truncate font-medium" title={payment.tokenId}>
							{payment.tokenId}
						</p>
						<p className="text-muted-foreground text-xs [overflow-wrap:anywhere]">
							{paymentCaption(payment)} Payment account was{" "}
							{payerCaption(payment, payment.payer)}.
						</p>
						{canRelease(payment) && (
							<ReleaseInputs
								busy={busy}
								onRelease={() => void checkAgain(payment.tokenId)}
							/>
						)}
					</div>
				))}
				{tokens.map((token) => (
					<IndexingRow
						key={`${identityKey}:${context.chain}:${token.tokenId}`}
						token={token}
						context={context}
						identityKey={identityKey}
						busy={busy}
						refresh={refresh}
						onRelease={() => void checkAgain(token.tokenId)}
						onVisibility={(visible) =>
							setHidden((rows) =>
								!!rows[token.tokenId] === !visible
									? rows
									: { ...rows, [token.tokenId]: !visible },
							)
						}
						onPay={async (quote, approve) => {
							if (paying.current)
								throw new Error("An indexing payment is already in progress.");
							paying.current = true;
							setBusy(true);
							try {
								return await payTokenIndexing(
									context,
									quote,
									{ kind: props.kind, identityKey },
									approve,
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

function ReleaseInputs({
	busy,
	onRelease,
}: {
	busy: boolean;
	onRelease: () => void;
}) {
	return (
		<Button variant="outline" size="sm" disabled={busy} onClick={onRelease}>
			Release inputs
		</Button>
	);
}

function IndexingRow({
	token,
	context,
	identityKey,
	busy,
	refresh,
	onRelease,
	onVisibility,
	onPay,
}: {
	token: IndexingToken;
	context: OneSatContext;
	identityKey: string;
	busy: boolean;
	refresh: number;
	onRelease: () => void;
	onVisibility: (visible: boolean) => void;
	onPay: (
		quote: IndexingQuote,
		approve: (prepared: PreparedIndexingQuote) => Promise<boolean>,
	) => Promise<PendingPayment | null>;
}) {
	const [state, setState] = useState<RowState>({ kind: "quoting" });
	const [attempt, setAttempt] = useState(0);
	const review = useRef<((approved: boolean) => void) | null>(null);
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
			review.current?.(false);
			review.current = null;
		};
	}, [context, tokenId, ticker, outpoints, attempt, refresh]);

	const visible = state.kind !== "ineligible";
	useEffect(() => {
		onVisibility(visible);
	}, [visible, onVisibility]);
	if (state.kind === "ineligible") return null;

	const pay = async (quote: IndexingQuote) => {
		setState({ kind: "paying" });
		const { promise, resolve } = Promise.withResolvers<boolean>();
		review.current = resolve;
		try {
			const payment = await onPay(quote, (prepared) => {
				if (review.current === resolve)
					setState({ kind: "confirming", quote: prepared });
				return promise;
			});
			if (payment) setState({ kind: "pending", payment });
			else setAttempt((n) => n + 1);
		} catch (error) {
			setState({
				kind: "pay-failed",
				message: `${error instanceof Error ? error.message : String(error)} Payment account was ${payerCaption(quote, quote.account === identityKey ? "identity" : "legacy")}.`,
			});
		} finally {
			if (review.current === resolve) review.current = null;
		}
	};
	const confirmation = state.kind === "confirming" ? state.quote : null;
	const decide = (approved: boolean) => {
		review.current?.(approved);
		review.current = null;
		setState({ kind: "paying" });
	};

	return (
		<div className="flex flex-wrap items-center gap-3 px-4 py-3">
			<div className="min-w-0 flex-1 text-sm">
				<p className="truncate font-medium">{token.ticker}</p>
				<p className="text-muted-foreground text-xs [overflow-wrap:anywhere]">
					{caption(state, identityKey)}
				</p>
				{confirmation && (
					<ul className="mt-1 space-y-1 text-muted-foreground text-xs">
						{confirmation.outputs.map((output, index) => (
							// biome-ignore lint/suspicious/noArrayIndexKey: The signed transaction fixes the output order.
							<li key={index} className="[overflow-wrap:anywhere]">
								{formatBsv(output.satoshis)} BSV to{" "}
								{indexingRecipient(output, confirmation.chain)}
							</li>
						))}
						<li>Network fee {formatBsv(confirmation.fee)} BSV</li>
						<li>Total wallet debit {formatBsv(confirmation.totalDebit)} BSV</li>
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
			{state.kind === "pending" && canRelease(state.payment) && (
				<ReleaseInputs busy={busy} onRelease={onRelease} />
			)}
			{state.kind === "quote" && state.quote.satoshis > 0 && (
				<Button size="sm" disabled={busy} onClick={() => void pay(state.quote)}>
					Fund
				</Button>
			)}
			{confirmation && (
				<div className="flex gap-2">
					<Button variant="outline" size="sm" onClick={() => decide(false)}>
						Cancel
					</Button>
					<Button size="sm" onClick={() => decide(true)}>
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
			return `Pay from ${payerCaption(state.quote, state.quote.account === identityKey ? "identity" : "legacy")}?`;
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
