"use client";

import { Coins, KeyRound, Loader2 } from "lucide-react";
import type { ReactNode } from "react";
import { isOneColorAvailable } from "@/lib/chain-endpoints";
import { useMounted } from "@/lib/hooks/use-mounted";
import { useWalletToolbox } from "@/providers/wallet-toolbox-provider";

/** Marks a token this wallet can mint: it holds a mint authority. */
export function OneColorAuthorityChip({
	authorities,
}: {
	authorities: number;
}) {
	if (authorities <= 0) return null;
	return (
		<span
			className="inline-flex shrink-0 items-center gap-1 rounded-full bg-primary/10 px-2 py-0.5 text-primary text-xs"
			title={`${authorities} mint authorit${authorities === 1 ? "y" : "ies"}: this wallet can mint`}
		>
			<KeyRound aria-hidden="true" className="size-3" />
			Can mint
		</span>
	);
}

export function OneColorNotice({ children }: { children: ReactNode }) {
	return (
		<div
			className="flex flex-col items-center justify-center py-12 text-center text-muted-foreground"
			role="status"
		>
			<Coins className="mb-4 size-12 opacity-50" />
			{children}
		</div>
	);
}

export function OneColorLoading({ label }: { label: string }) {
	return (
		<div className="flex items-center justify-center py-12">
			<Loader2 className="size-8 animate-spin text-muted-foreground" />
			<span className="ml-3 text-muted-foreground">{label}</span>
		</div>
	);
}

/**
 * Whether the wallet's 1Color tokens can be read here, before any read:
 * "unavailable" on a chain without 1Color, "locked" with no wallet open,
 * "external" while a connected wallet is read through the app-facing view
 * (read-only here: it sends and mints itself), "ready" for the built-in
 * wallet.
 */
export type OneColorAccess =
	| "loading"
	| "unavailable"
	| "locked"
	| "external"
	| "ready";

export function useOneColorAccess(): OneColorAccess {
	const { chain, connectionMode, isInitialized, isInitializing } =
		useWalletToolbox();
	// Pages prerender as mainnet, so nothing chain-specific is decided until
	// the client knows the active account's network: a testnet account is
	// never sent away from a 1Color page, and hydration never mismatches.
	const mounted = useMounted();
	if (!mounted) return "loading";
	if (!isOneColorAvailable(chain)) return "unavailable";
	if (isInitializing) return "loading";
	if (!isInitialized) return "locked";
	if (connectionMode === "external") return "external";
	return "ready";
}
