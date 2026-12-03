"use client";

import { Coins, Loader2, RefreshCw } from "lucide-react";
import type { ReactNode } from "react";
import { Button } from "@/components/ui/button";
import { EmptyState } from "@/components/ui/empty-state";
import { useOneColorBalances } from "@/hooks/use-one-color-balances";
import { useBsv21Availability } from "@/lib/hooks/use-stack-features";
import { describeAssetSurface } from "@/lib/wallet/asset-query-state";
import { formatBsv21Amount } from "@/lib/wallet/bsv21-actions";
import { tokenDetailHref } from "@/lib/wallet/create-token";
import { oneColorTicker } from "@/lib/wallet/one-color";
import { shortOutpoint } from "@/lib/wallet/wallet-output-utils";
import { useWalletToolbox } from "@/providers/wallet-toolbox-provider";
import { OneColorAuthorityChip, useOneColorAccess } from "./one-color-grid";
import {
	Bsv21UnavailableNotice,
	bsv21Icon,
	bsv21Spendable,
	bsv21Ticker,
} from "./token-grid";
import {
	TokenList,
	type TokenProtocol,
	TokenRow,
	TokenRowsSkeleton,
} from "./token-row";

/** One row of the token list, whatever its standard. */
export type TokenListRow = {
	protocol: TokenProtocol;
	id: string;
	ticker: string;
	amount: string;
	caption: string;
	href: string;
	icon: string | undefined;
	authorities: number;
};

/**
 * Rows in a stable order: by ticker (ignoring case), then standard, then id,
 * so a standard that answers late never reshuffles the rows above it.
 * Amounts are not compared: decimals differ between tokens.
 */
export const sortTokenRows = (rows: TokenListRow[]): TokenListRow[] =>
	[...rows].sort(
		(a, b) =>
			a.ticker.localeCompare(b.ticker, undefined, { sensitivity: "base" }) ||
			a.protocol.localeCompare(b.protocol) ||
			a.id.localeCompare(b.id),
	);

/** One standard's state above the list: loading, or why it couldn't be read. */
function ProtocolStatus({
	children,
	onRetry,
	tone,
}: {
	children: ReactNode;
	onRetry?: () => void;
	tone: "loading" | "error" | "note";
}) {
	return (
		<div
			className="flex min-h-11 items-center justify-between gap-3 rounded-xl border px-4 py-2 text-sm"
			role={
				tone === "error" ? "alert" : tone === "loading" ? "status" : undefined
			}
		>
			<div className="flex min-w-0 items-center gap-2 text-muted-foreground">
				{tone === "loading" ? (
					<Loader2
						aria-hidden="true"
						className="size-4 shrink-0 animate-spin"
					/>
				) : null}
				<span className="min-w-0 wrap-anywhere">{children}</span>
			</div>
			{onRetry ? (
				<Button onClick={onRetry} size="sm" variant="outline">
					<RefreshCw data-icon="inline-start" /> Retry
				</Button>
			) : null}
		</div>
	);
}

/**
 * Every token the wallet holds in one list: BSV-21 on every chain, 1Color
 * where it has an overlay (testnet), each row marked with its standard and
 * opening the token's wallet page. A standard that is loading or failed
 * says so above the list without hiding the other's rows.
 */
export function WalletTokenList() {
	const {
		bsv21State,
		bsv21Tokens,
		chain,
		connectionMode,
		isBalanceLoading,
		refreshBalance,
	} = useWalletToolbox();
	const bsv21Service = useBsv21Availability();
	const oneColorAccess = useOneColorAccess();
	const oneColor = useOneColorBalances();

	const rows: TokenListRow[] = [];
	if (!isBalanceLoading) {
		for (const token of bsv21Tokens) {
			rows.push({
				protocol: "bsv21",
				id: token.id,
				ticker: bsv21Ticker(token),
				amount: formatBsv21Amount(bsv21Spendable(token), token.dec),
				caption: shortOutpoint(token.id),
				href: tokenDetailHref("bsv21", token.id),
				icon: bsv21Icon(token, chain, 40),
				authorities: 0,
			});
		}
	}
	const oneColorShown =
		oneColorAccess === "ready" || oneColorAccess === "external";
	if (oneColorShown && oneColor.isSuccess) {
		for (const token of oneColor.data) {
			rows.push({
				protocol: "1color",
				id: token.assetId,
				ticker: oneColorTicker(token),
				amount: formatBsv21Amount(token.available, token.dec),
				caption:
					token.pending > 0n
						? `${formatBsv21Amount(token.pending, token.dec)} pending`
						: shortOutpoint(token.assetId),
				href: tokenDetailHref("1color", token.assetId),
				icon: token.icon,
				authorities: token.authorities,
			});
		}
	}

	const bsv21Loading = isBalanceLoading;
	// BSV-21 wasn't read: the service is off, the wallet doesn't offer it, or
	// the read failed. Only a failed read gets Retry; the service notice says
	// why it is off, so it gets no second line.
	const bsv21Unread =
		!bsv21Loading &&
		(bsv21State.kind === "error" ||
			bsv21State.kind === "unsupported" ||
			(!bsv21Service.available && !bsv21Service.checking));
	const bsv21Failed =
		!bsv21Loading &&
		bsv21State.kind === "error" &&
		(bsv21Service.available || bsv21Service.checking);
	const oneColorLoading =
		oneColorAccess === "loading" || (oneColorShown && oneColor.isPending);
	const oneColorFailed = oneColorShown && oneColor.isError;
	const settled = !bsv21Loading && !oneColorLoading;

	const statuses: ReactNode[] = [];
	if (bsv21Failed) {
		statuses.push(
			<ProtocolStatus key="bsv21" onRetry={refreshBalance} tone="error">
				Couldn't load your BSV-21 tokens.
			</ProtocolStatus>,
		);
	}
	if (!bsv21Loading && bsv21State.kind === "unsupported") {
		statuses.push(
			<ProtocolStatus key="bsv21-unsupported" tone="note">
				BSV-21: {describeAssetSurface(bsv21State, "token")}
			</ProtocolStatus>,
		);
	}
	if (oneColorFailed) {
		statuses.push(
			<ProtocolStatus
				key="1color"
				onRetry={() => void oneColor.refetch()}
				tone="error"
			>
				{connectionMode === "external"
					? `Your wallet didn't share its 1Color tokens: ${oneColor.error.message}`
					: "Couldn't load your 1Color tokens."}
			</ProtocolStatus>,
		);
	}
	if (rows.length > 0) {
		if (bsv21Loading)
			statuses.push(
				<ProtocolStatus key="bsv21-loading" tone="loading">
					Loading BSV-21 tokens…
				</ProtocolStatus>,
			);
		if (oneColorLoading)
			statuses.push(
				<ProtocolStatus key="1color-loading" tone="loading">
					Loading 1Color tokens…
				</ProtocolStatus>,
			);
	}

	let list: ReactNode;
	if (rows.length > 0) {
		list = (
			<TokenList>
				{sortTokenRows(rows).map((row) => (
					<TokenRow
						amount={row.amount}
						badge={<OneColorAuthorityChip authorities={row.authorities} />}
						caption={row.caption}
						href={row.href}
						icon={row.icon}
						key={`${row.protocol}:${row.id}`}
						protocol={row.protocol}
						ticker={row.ticker}
					/>
				))}
			</TokenList>
		);
	} else if (!settled) {
		list = <TokenRowsSkeleton />;
	} else if (!bsv21Unread && !oneColorFailed) {
		list = (
			<EmptyState
				description="Tokens you receive or create show up here."
				icon={Coins}
				title="No tokens yet"
			/>
		);
	} else if (bsv21Unread && oneColorShown && !oneColorFailed) {
		// BSV-21 couldn't be read: say only what is known.
		list = (
			<EmptyState
				description="1Color tokens you receive or create show up here."
				icon={Coins}
				title="No 1Color tokens yet"
			/>
		);
	}

	return (
		<section aria-labelledby="tokens-list" className="flex flex-col gap-3">
			<h2 className="sr-only" id="tokens-list">
				Your tokens
			</h2>
			<Bsv21UnavailableNotice />
			{statuses}
			{list}
		</section>
	);
}
