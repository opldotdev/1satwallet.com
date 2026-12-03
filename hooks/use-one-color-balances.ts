"use client";

import { createContext } from "@1sat/actions";
import { useQuery } from "@tanstack/react-query";
import { type Chain, isOneColorAvailable } from "@/lib/chain-endpoints";
import { reportDiagnostic } from "@/lib/runtime-diagnostics";
import { getOneColorBalances } from "@/lib/wallet/one-color";
import {
	useWalletToolbox,
	type WalletConnectionMode,
} from "@/providers/wallet-toolbox-provider";

export const oneColorBalancesQueryKey = (
	chain: Chain,
	identityKey: string | null,
	connectionMode: WalletConnectionMode,
) => ["one-color", chain, identityKey, connectionMode] as const;

/**
 * 1Color holdings are read on a chain with a color overlay, from the
 * website's own wallet or from a connected one (through BRC-207's
 * app-facing view).
 */
export const isOneColorQueryEnabled = (state: {
	chain: Chain;
	connectionMode: WalletConnectionMode;
	hasWallet: boolean;
	identityKey: string | null;
}): boolean =>
	isOneColorAvailable(state.chain) &&
	state.connectionMode !== "none" &&
	state.hasWallet &&
	state.identityKey !== null;

/**
 * The wallet's 1Color balances: the built-in wallet read from its raw
 * wallet, a connected wallet through the view any app reads.
 */
export function useOneColorBalances() {
	const { wallet, services, chain, connectionMode, identityKey } =
		useWalletToolbox();
	return useQuery({
		queryKey: oneColorBalancesQueryKey(chain, identityKey, connectionMode),
		enabled: isOneColorQueryEnabled({
			chain,
			connectionMode,
			hasWallet: wallet !== null,
			identityKey,
		}),
		queryFn: async () => {
			if (!wallet) throw new Error("No wallet to read 1Color holdings from.");
			try {
				return await getOneColorBalances(
					createContext(wallet, { services: services ?? undefined, chain }),
					connectionMode === "external" ? "external" : "built-in",
				);
			} catch (error) {
				console.error("[1color] holdings read failed:", error);
				reportDiagnostic({
					category: "provider",
					code: "provider.failed",
					operation: "wallet.1color.holdings",
					recoverable: true,
					context: { retryable: true, connectionMode },
				});
				throw error;
			}
		},
	});
}
