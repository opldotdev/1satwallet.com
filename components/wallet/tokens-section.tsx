"use client";

import { Coins, KeyRound } from "lucide-react";
import Link from "next/link";
import { useState } from "react";
import { Button } from "@/components/ui/button";
import { EmptyState } from "@/components/ui/empty-state";
import { Notice } from "@/components/ui/notice";
import { useBsv21Availability } from "@/lib/hooks/use-stack-features";
import { type CreatedToken, tokenDetailHref } from "@/lib/wallet/create-token";
import { useWalletToolbox } from "@/providers/wallet-toolbox-provider";
import { Bsv21AuthorityManager } from "./bsv21-authority-manager";
import { CreateToken } from "./create-token";
import { useOneColorAccess } from "./one-color-grid";
import { OneColorReceiveDialog } from "./one-color-receive";
import { TokenRowsSkeleton } from "./token-row";
import { WalletTokenList } from "./wallet-token-list";

/**
 * The Tokens section: Create token, Mint by token ID and (for the built-in
 * wallet on a chain with 1Color) Receive 1Color, then one list of every
 * token the wallet holds, each row marked BSV-21 or 1Color. Rows open each
 * token's page, where Send and Mint live.
 */
export function TokensSection() {
	const { isInitialized, isInitializing, oneSatContext } = useWalletToolbox();
	const { available: bsv21Available } = useBsv21Availability();
	const oneColorAccess = useOneColorAccess();
	const [created, setCreated] = useState<CreatedToken | null>(null);
	const [authorityStatus, setAuthorityStatus] = useState<string | null>(null);

	return (
		<div className="flex flex-col gap-6">
			<div className="flex flex-wrap items-center gap-2">
				<CreateToken onCreated={setCreated} />
				<Bsv21AuthorityManager
					onDone={setAuthorityStatus}
					trigger={
						<Button
							disabled={!(oneSatContext && bsv21Available)}
							size="sm"
							variant="ghost"
						>
							<KeyRound data-icon="inline-start" /> Mint by token ID
						</Button>
					}
				/>
				{oneColorAccess === "ready" ? <OneColorReceiveDialog /> : null}
			</div>
			{authorityStatus ? (
				<p className="text-primary text-sm wrap-anywhere" role="status">
					{authorityStatus}
				</p>
			) : null}
			{created ? (
				<Notice role="status" title="Token created">
					<span className="wrap-anywhere">{created.message}</span>
					{created.id ? (
						<>
							{" "}
							<Link
								className="text-foreground underline underline-offset-4"
								href={tokenDetailHref(created.standard, created.id)}
							>
								Open the token
							</Link>
						</>
					) : null}
				</Notice>
			) : null}
			{isInitializing ? (
				<TokenRowsSkeleton />
			) : !isInitialized ? (
				<EmptyState
					description="Or connect a wallet."
					icon={Coins}
					title="Unlock your wallet to see your tokens"
				/>
			) : (
				<WalletTokenList />
			)}
		</div>
	);
}
