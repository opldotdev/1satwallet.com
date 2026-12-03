"use client";

import { type OneSatContext, ORDINALS_BASKET } from "@1sat/actions";
import { BSV21, OrdLockV2 } from "@1sat/templates";
import { normalizeOutpoint, parseOutpoint } from "@1sat/types";
import { type LockingScript, OP, PrivateKey, Transaction } from "@bsv/sdk";
import { useCallback, useState } from "react";
import { deriveIdentityKey, type Keys } from "@/lib/keys";
import type {
	SweepAuditInit,
	SweepAuditRecord,
	SweepAuditSource,
} from "@/lib/sweep-audit/record";
import {
	CANCEL_CHECKPOINT_SAVE_ERROR,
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
import type { ReturnedToken } from "@/lib/wallet/first-run-migration";
import {
	type PayKeyListing,
	readHoldings,
} from "@/lib/wallet/pay-key-transfer";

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

function tokenListing(
	outpoint: string,
	script?: LockingScript,
): PayKeyListing | undefined {
	const token = script && BSV21.decode(script)?.tokenData;
	if (token?.op === "transfer") {
		return {
			outpoint,
			basket: ORDINALS_BASKET,
			id: outpoint,
			token: "bsv21",
			tokenId: token.id,
		};
	}
}

export function listingCancelLookup(
	ctx: OneSatContext,
	walletKey?: string,
): CancelSpendLookup {
	const readTx = async (txid: string) => {
		try {
			const raw = await ctx.services?.beef?.getRawTx(txid);
			if (!raw) return;
			const tx = Transaction.fromBinary(Array.from(raw));
			if (tx.id("hex") === txid) return tx;
		} catch {
			// Retry on the next reconciliation.
		}
	};
	return async (outpoint, cancelWalletKey, tokenReturn, attemptLabel) => {
		const txo = ctx.services?.txo;
		const { txid, vout } = parseOutpoint(outpoint);
		const unknownSpend = async () => {
			// Check the source inscription for checkpoints saved without listing details.
			const listing =
				tokenReturn ??
				tokenListing(
					outpoint,
					(await readTx(txid))?.outputs[vout]?.lockingScript,
				);
			return {
				spendUnknown: true as const,
				...(listing && { tokenReturn: listing }),
			};
		};
		const spend =
			(await txo?.getSpend(outpoint).catch(() => null)) ||
			(await txo?.get(outpoint, { spend: true }).catch(() => null))?.spend;
		if (spend) {
			const tx = await readTx(spend);
			const unlock = tx?.inputs.find(
				(input) =>
					input.sourceTXID === txid && input.sourceOutputIndex === vout,
			)?.unlockingScript;
			if (!tx || !unlock) return unknownSpend();
			// A v1 cancel is <signature> <public key> OP_1.
			const [signature, key, branch] = unlock.chunks;
			const v1Cancel =
				unlock.chunks.length === 3 &&
				signature?.data?.length &&
				(key?.data?.length === 33 || key?.data?.length === 65) &&
				branch?.op === OP.OP_1;
			if (!v1Cancel && !OrdLockV2.isCancel(unlock))
				return { otherSpendTxid: spend };

			let matchesAttempt = false;
			if (attemptLabel && walletKey && walletKey === cancelWalletKey) {
				try {
					const { actions } = await ctx.wallet.listActions({
						labels: [attemptLabel],
					});
					matchesAttempt = actions.some((action) => action.txid === spend);
				} catch {
					return unknownSpend();
				}
			}
			return {
				txid: spend,
				tokenReturn: tokenListing(outpoint, tx.outputs[0]?.lockingScript),
				matchesAttempt,
			};
		}

		// This outpoint was in the wallet when it was submitted for cancel.
		// Check the same wallet root so a re-root cannot look like a spend.
		if (walletKey && walletKey === cancelWalletKey) {
			const holdings = await readHoldings(ctx.wallet, false).catch(() => null);
			if (
				holdings &&
				!holdings.some((h) => normalizeOutpoint(h.output.outpoint) === outpoint)
			) {
				return unknownSpend();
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
			const run = startSweepAudit(
				{ ...init, identityKey: identityKey ?? "unknown" },
				{
					store: identityKey ? sweepAuditStore() : memorySweepAuditStore(),
					cancelWalletKey: cancel?.walletKey,
					lookupCancel: cancel?.lookup,
					onChange: setRecord,
					onSaveError: (message) => setSaveError(message),
				},
			);
			return identityKey
				? run
				: {
						...run,
						cancelStarted: async () => {
							throw new Error(CANCEL_CHECKPOINT_SAVE_ERROR);
						},
					};
		},
		[],
	);
	const beginMigration = useCallback(
		async (
			init: Omit<SweepAuditInit, "identityKey">,
			identityKey: string | null,
			ctx: OneSatContext | null,
			saveTokenReturn?: (token: ReturnedToken) => boolean,
		) => {
			if (!ctx) return { ...begin(init, identityKey), blockedTokenCancels: [] };
			const root = await ctx.wallet
				.getPublicKey({ identityKey: true })
				.catch(() => null);
			const walletKey = root?.publicKey;
			const lookup = listingCancelLookup(ctx, walletKey);
			const run = begin(init, identityKey, { walletKey, lookup });
			let blockedTokenCancels: string[] = [];
			if (identityKey) {
				try {
					blockedTokenCancels = await recoverSweepAuditCancels(
						sweepAuditStore(),
						identityKey,
						init.chain,
						lookup,
						saveTokenReturn,
					);
				} catch (error) {
					console.error(
						"[sweep-audit] could not recover listing cancels",
						error,
					);
					setSaveError(SWEEP_AUDIT_SAVE_ERROR);
				}
			}
			return { ...run, blockedTokenCancels };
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
