import { useCallback, useMemo } from "react";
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

/** False when the browser refused the write. */
export function savePendingTokenReturns(
	storage: Pick<Storage, "setItem" | "removeItem">,
	key: string,
	returns: readonly ReturnedToken[],
): boolean {
	try {
		if (returns.length === 0) storage.removeItem(key);
		else storage.setItem(key, JSON.stringify(returns));
		return true;
	} catch (error) {
		console.error("[migration] could not save pending token returns", error);
		return false;
	}
}

function browserStorage(): Storage | null {
	try {
		return typeof window === "undefined" ? null : window.localStorage;
	} catch {
		return null;
	}
}

/** This tab's copy, by key; outlives the screens that read it. */
const tabCopy = new Map<string, ReturnedToken[]>();

function mergeReturns(
	a: readonly ReturnedToken[],
	b: readonly ReturnedToken[],
): ReturnedToken[] {
	const byTxid = new Map<string, ReturnedToken>();
	for (const item of [...a, ...b]) byTxid.set(item.txid, item);
	return [...byTxid.values()];
}

/**
 * `read` gives the saved list as it is now, so a run started in one tab sees
 * what another tab saved; `save` replaces it. The tab also keeps its own
 * copy, so a failed browser write still protects the next run in this tab,
 * from either screen.
 */
export function usePendingTokenReturns(key: string | null): {
	read: () => ReturnedToken[];
	save: (next: ReturnedToken[]) => boolean;
} {
	const read = useCallback(() => {
		const kept = key ? (tabCopy.get(key) ?? []) : [];
		const storage = browserStorage();
		const stored = key && storage ? loadPendingTokenReturns(storage, key) : [];
		return mergeReturns(stored, kept);
	}, [key]);
	const save = useCallback(
		(next: ReturnedToken[]) => {
			if (key) tabCopy.set(key, [...next]);
			const storage = browserStorage();
			return key && storage
				? savePendingTokenReturns(storage, key, next)
				: false;
		},
		[key],
	);
	return useMemo(() => ({ read, save }), [read, save]);
}

/**
 * Migration runs in progress in this tab, by old pay address. A run started
 * from a screen that was left and opened again must not start a second one
 * while the first is still cancelling or moving.
 */
const running = new Set<string>();

/** False when a run for `key` is already in progress in this tab. */
export function beginMigrationRun(key: string | null): boolean {
	if (!key) return true;
	if (running.has(key)) return false;
	running.add(key);
	return true;
}

export function endMigrationRun(key: string | null): void {
	if (key) running.delete(key);
}
