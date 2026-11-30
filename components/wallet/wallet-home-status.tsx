"use client";

import { RefreshCw } from "lucide-react";
import Link from "next/link";
import { Button } from "@/components/ui/button";
import { Notice } from "@/components/ui/notice";
import { endpointsOf } from "@/lib/chain-endpoints";
import { useWalletChain } from "@/lib/hooks/use-wallet-chain";
import { useWalletToolbox } from "@/providers/wallet-toolbox-provider";

/** Testnet only: where to get test coins, shown under the balance. */
export function TestnetFaucetLink() {
	const chain = useWalletChain();
	const { faucet } = endpointsOf(chain);
	if (chain !== "test" || !faucet) return null;
	return (
		<a
			className="inline-flex w-fit items-center text-muted-foreground text-xs underline underline-offset-4 hover:text-foreground max-md:min-h-11"
			href={faucet}
			rel="noopener noreferrer"
			target="_blank"
		>
			Get test coins
		</a>
	);
}

/**
 * Wallet home's only sync surface: a notice while the built-in wallet's sync
 * has an error (start-up, any check, or the balance), with Retry and the full
 * status (Diagnostics). The rows themselves live on Diagnostics, one tap from
 * the header's status dot.
 */
export function WalletSyncAlert() {
	const { connectionMode, hasActiveSync, syncStatus, syncWallet } =
		useWalletToolbox();
	if (connectionMode !== "built-in" || !syncStatus.error) return null;
	const reason = syncStatus.error;
	return (
		<Notice title="Wallet sync failed" tone="danger">
			<div className="flex flex-col items-start gap-3">
				{reason && <span className="wrap-anywhere">{reason}</span>}
				<div className="flex flex-wrap gap-2">
					<Button
						disabled={hasActiveSync}
						onClick={syncWallet}
						size="sm"
						variant="outline"
					>
						<RefreshCw
							className={hasActiveSync ? "motion-safe:animate-spin" : ""}
							data-icon="inline-start"
						/>
						Retry sync
					</Button>
					<Button asChild size="sm" variant="ghost">
						<Link href="/wallet/diagnostics">Details</Link>
					</Button>
				</div>
			</div>
		</Notice>
	);
}
