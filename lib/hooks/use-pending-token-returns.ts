import { useCallback, useEffect, useState } from "react";
import type { ReturnedToken } from "@/lib/wallet/first-run-migration";

/**
 * Returned BSV-21 a first run cancelled but the token overlay had not
 * confirmed when the run stopped. Kept in this browser per old pay address,
 * so a run started later, from either migration screen, still waits for them
 * before it moves anything. Outpoints, txids and token ids only.
 */
const PREFIX = "legacy_migration_unconfirmed_tokens_v1:";

export function pendingTokenReturnsKey(
	chain: "main" | "test",
	payAddress: string | null | undefined,
): string | null {
	return payAddress ? `${PREFIX}${chain}:${payAddress}` : null;
}

function isReturnedToken(value: unknown): value is ReturnedToken {
	if (!value || typeof value !== "object") return false;
	const { txid, listing } = value as { txid?: unknown; listing?: unknown };
	if (typeof txid !== "string" || !listing || typeof listing !== "object") {
		return false;
	}
	const l = listing as Record<string, unknown>;
	return (
		typeof l.outpoint === "string" &&
		typeof l.basket === "string" &&
		typeof l.id === "string" &&
		l.token === "bsv21" &&
		(l.tokenId === undefined || typeof l.tokenId === "string")
	);
}

export function loadPendingTokenReturns(
	storage: Pick<Storage, "getItem">,
	key: string,
): ReturnedToken[] {
	try {
		const raw = storage.getItem(key);
		if (!raw) return [];
		const parsed: unknown = JSON.parse(raw);
		return Array.isArray(parsed) ? parsed.filter(isReturnedToken) : [];
	} catch (error) {
		console.error("[migration] could not read pending token returns", error);
		return [];
	}
}

export function savePendingTokenReturns(
	storage: Pick<Storage, "setItem" | "removeItem">,
	key: string,
	returns: readonly ReturnedToken[],
): void {
	try {
		if (returns.length === 0) storage.removeItem(key);
		else storage.setItem(key, JSON.stringify(returns));
	} catch (error) {
		console.error("[migration] could not save pending token returns", error);
	}
}

function browserStorage(): Storage | null {
	try {
		return typeof window === "undefined" ? null : window.localStorage;
	} catch {
		return null;
	}
}

/** The pending returns for `key`, and a setter that also saves them. */
export function usePendingTokenReturns(
	key: string | null,
): [ReturnedToken[], (next: ReturnedToken[]) => void] {
	const [returns, setReturns] = useState<ReturnedToken[]>([]);
	useEffect(() => {
		const storage = browserStorage();
		setReturns(key && storage ? loadPendingTokenReturns(storage, key) : []);
	}, [key]);
	const update = useCallback(
		(next: ReturnedToken[]) => {
			setReturns(next);
			const storage = browserStorage();
			if (key && storage) savePendingTokenReturns(storage, key, next);
		},
		[key],
	);
	return [returns, update];
}
