"use client";

import type { OneSatContext } from "@1sat/actions";
import { normalizeOutpoint } from "@1sat/types";
import { PrivateKey } from "@bsv/sdk";
import { useCallback, useState } from "react";
import { deriveIdentityKey, type Keys } from "@/lib/keys";
import type {
	SweepAuditInit,
	SweepAuditRecord,
	SweepAuditSource,
} from "@/lib/sweep-audit/record";
import {
	type CancelSpendLookup,
	recoverSweepAuditCancels,
	SWEEP_AUDIT_SAVE_ERROR,
	type SweepAuditRun,
	startSweepAudit,
} from "@/lib/sweep-audit/recorder";
import {
	memorySweepAuditStore,
	sweepAuditStore,
} from "@/lib/sweep-audit/store";
import { readHoldings } from "@/lib/wallet/pay-key-transfer";

/**
 * The public identity key a wallet's sweep records are kept under: its
 * identity key, or for a wallet not yet migrated the identity key the
 * migration gives it (deriveIdentityKey), so a run and its retry after the
 * upgrade share one history. Only the public key leaves this function.
 */
export function sweepAuditIdentityKey(
	keys: Pick<Keys, "identityPk" | "payPk" | "ordPk">,
): string | null {
	try {
		if (keys.identityPk) {
			return PrivateKey.fromWif(keys.identityPk).toPublicKey().toString();
		}
		if (keys.payPk && keys.ordPk) {
			return deriveIdentityKey(keys.payPk, keys.ordPk).toPublicKey().toString();
		}
	} catch (error) {
		console.error(
			"[sweep-audit] could not read the wallet identity key",
			error,
		);
	}
	return null;
}

/** The legacy migration's sources, from the addresses the scan reads. */
export function migrationAuditSources(addresses: {
	payAddress?: string | null;
	ordAddress?: string | null;
	identityAddress?: string | null;
}): SweepAuditSource[] {
	const sources: SweepAuditSource[] = [];
	if (addresses.payAddress) {
		sources.push({
			address: addresses.payAddress,
			label: "Legacy pay",
			scheme: "original 1Sat payPk (bare WIF, P2PKH)",
		});
	}
	if (addresses.ordAddress) {
		sources.push({
			address: addresses.ordAddress,
			label: "Legacy ord",
			scheme: "original 1Sat ordPk (bare WIF, P2PKH)",
		});
	}
	if (addresses.identityAddress) {
		sources.push({
			address: addresses.identityAddress,
			label: "Legacy identity",
			scheme: "identity key (bare WIF, P2PKH)",
		});
	}
	return sources;
}

export function listingCancelLookup(
	ctx: OneSatContext,
	walletKey?: string,
): CancelSpendLookup {
	return async (outpoint, cancelWalletKey) => {
		const txo = ctx.services?.txo;
		const spend = txo && (await txo.getSpend(outpoint).catch(() => undefined));
		if (spend) return spend;

		const indexed =
			txo && (await txo.get(outpoint, { spend: true }).catch(() => null));
		if (indexed?.spend) return indexed.spend;

		// This outpoint was in the wallet when it was submitted for cancel.
		// Check the same wallet root so a re-root cannot look like a spend.
		if (walletKey && walletKey === cancelWalletKey) {
			const holdings = await readHoldings(ctx.wallet, false).catch(() => null);
			if (
				holdings &&
				!holdings.some((h) => normalizeOutpoint(h.output.outpoint) === outpoint)
			) {
				return null;
			}
		}
	};
}

/**
 * A sweep host's audit trail: begin() starts a run's record and saves it;
 * `record` is the latest run's record, `saveError` a short message when a
 * save failed (the failure itself is logged). Without the wallet's identity
 * key the record is kept on this page only, and saveError says so.
 */
export function useSweepAudit() {
	const [record, setRecord] = useState<SweepAuditRecord | null>(null);
	const [saveError, setSaveError] = useState<string | null>(null);
	const begin = useCallback(
		(
			init: Omit<SweepAuditInit, "identityKey">,
			identityKey: string | null,
			cancel?: { walletKey?: string; lookup: CancelSpendLookup },
		): SweepAuditRun => {
			setSaveError(null);
			if (!identityKey) {
				console.error(
					"[sweep-audit] no wallet identity key; this run's record is kept on this page only",
				);
				setSaveError(SWEEP_AUDIT_SAVE_ERROR);
			}
			return startSweepAudit(
				{ ...init, identityKey: identityKey ?? "unknown" },
				{
					store: identityKey ? sweepAuditStore() : memorySweepAuditStore(),
					cancelWalletKey: cancel?.walletKey,
					lookupCancel: cancel?.lookup,
					onChange: setRecord,
					onSaveError: (message) => setSaveError(message),
				},
			);
		},
		[],
	);
	const beginMigration = useCallback(
		async (
			init: Omit<SweepAuditInit, "identityKey">,
			identityKey: string | null,
			ctx: OneSatContext | null,
		) => {
			if (!ctx) return begin(init, identityKey);
			const root = await ctx.wallet
				.getPublicKey({ identityKey: true })
				.catch(() => null);
			const walletKey = root?.publicKey;
			const lookup = listingCancelLookup(ctx, walletKey);
			const run = begin(init, identityKey, { walletKey, lookup });
			if (identityKey) {
				try {
					await recoverSweepAuditCancels(
						sweepAuditStore(),
						identityKey,
						init.chain,
						lookup,
					);
				} catch (error) {
					console.error(
						"[sweep-audit] could not recover listing cancels",
						error,
					);
					setSaveError(SWEEP_AUDIT_SAVE_ERROR);
				}
			}
			return run;
		},
		[begin],
	);
	/** Forget the last run on screen (a new scan starts); its record stays saved. */
	const clear = useCallback(() => {
		setRecord(null);
		setSaveError(null);
	}, []);
	return { record, saveError, begin, beginMigration, clear };
}
