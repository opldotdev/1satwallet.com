import { fundBsv21Overlay, type OneSatContext } from "@1sat/actions";
import type { SweepResult } from "@/lib/sweep-migration";
import type { SweepSummary } from "@/lib/wallet/sweep-summary";

/**
 * A BSV-21 token the sweep can't move until the token index (the BSV-21
 * overlay) has checked its outputs. The index only checks a token it has
 * been paid to track: an unfunded token, or one whose backlog outgrew its
 * funding, stays unchecked until someone pays. Without a way to pay, the
 * sweep would wait on it forever.
 */
export interface IndexingToken {
	tokenId: string;
	ticker: string;
}

const shortId = (tokenId: string) => tokenId.slice(0, 8);

/**
 * Every BSV-21 token the sweep left or will leave behind for want of index
 * checks, once each: tokens the scan found inactive, tokens a run left behind,
 * and returned listing tokens a run is waiting on.
 */
export function tokensNeedingIndex(
	summary: Pick<SweepSummary, "inactiveTokens" | "tokens">,
	result: Pick<SweepResult, "leftBehind"> | null,
	pendingTokenIds: readonly string[] = [],
): IndexingToken[] {
	const tickers = new Map<string, string>();
	for (const t of summary.tokens) {
		if (t.kind === "bsv21") tickers.set(t.key.slice("bsv21:".length), t.ticker);
	}
	const found = new Map<string, IndexingToken>();
	const add = (tokenId: string, ticker?: string) => {
		if (!tokenId || found.has(tokenId)) return;
		found.set(tokenId, {
			tokenId,
			ticker: ticker ?? tickers.get(tokenId) ?? shortId(tokenId),
		});
	};
	for (const t of summary.inactiveTokens) add(t.tokenId, t.ticker);
	for (const left of result?.leftBehind ?? []) {
		if (left.stepId?.startsWith("token:")) {
			add(left.stepId.slice("token:".length));
		}
	}
	for (const tokenId of pendingTokenIds) add(tokenId);
	return [...found.values()];
}

/**
 * What the index asks to start checking the token and catch up on its
 * backlog, in sats. 0 when no payment is needed: the index is funded and
 * only has to finish its queue.
 */
export async function quoteTokenIndexing(
	ctx: OneSatContext,
	tokenId: string,
): Promise<number> {
	const bsv21 = ctx.services?.bsv21;
	if (!bsv21) throw new Error("This wallet has no token index service.");
	const template = await bsv21.getFundingTemplate(tokenId);
	return template.outputs.reduce((sum, o) => sum + o.satoshis, 0);
}

export interface TokenIndexingPayment {
	txid: string;
	/** True when the index confirmed it took the payment. */
	filed: boolean;
}

const FUNDING_ERRORS: Record<string, string> = {
	"funding-not-needed": "The index doesn't need a payment for this token now.",
	"services-required": "This wallet has no token index service.",
	"no-txid-returned": "The payment didn't go out. Nothing was paid.",
};

/** A short sentence for a failed indexing payment. Nothing was paid. */
export function tokenIndexingFailureMessage(error: string): string {
	const known = FUNDING_ERRORS[error.trim()];
	if (known) return known;
	const lower = error.toLowerCase();
	if (lower.includes("insufficient") || lower.includes("not enough")) {
		return "Not enough BSV in this wallet to pay for indexing. Nothing was paid.";
	}
	if (
		lower.includes("denied") ||
		lower.includes("declined") ||
		lower.includes("reject") ||
		lower.includes("cancel")
	) {
		return "The wallet declined the payment. Nothing was paid.";
	}
	return "The indexing payment failed. Nothing was paid.";
}

/**
 * Pays the index's quote for `tokenId` from this wallet
 * (`fundBsv21Overlay`). A payment that went out but wasn't filed with the
 * index still counts: the index finds it at its fee address on its next
 * check. Throws, with the full error logged, when nothing was paid.
 */
export async function payTokenIndexing(
	ctx: OneSatContext,
	tokenId: string,
	fund: typeof fundBsv21Overlay.execute = fundBsv21Overlay.execute,
): Promise<TokenIndexingPayment> {
	const result = await fund(ctx, { tokenId });
	if (result.txid && result.error === "funding-submit-failed") {
		console.error(
			`[token-indexing] ${tokenId}: paid in ${result.txid}, but the index didn't take the filing`,
		);
		return { txid: result.txid, filed: false };
	}
	if (result.error || !result.txid) {
		const error = result.error ?? "no-txid-returned";
		console.error(`[token-indexing] ${tokenId}: payment failed: ${error}`);
		throw new Error(tokenIndexingFailureMessage(error));
	}
	return { txid: result.txid, filed: true };
}
