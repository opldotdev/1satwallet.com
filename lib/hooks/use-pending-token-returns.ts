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

type ReadableStorage = Pick<Storage, "length" | "key" | "getItem">;
type WritableStorage = Pick<Storage, "setItem" | "removeItem">;

/**
 * Each return is its own entry, `<key>:<txid>`, so tabs that add or drop
 * different returns never overwrite each other's.
 */
const entryKey = (key: string, txid: string) => `${key}:${txid}`;

export function loadPendingTokenReturns(
	storage: ReadableStorage,
	key: string,
): ReturnedToken[] {
	const returns: ReturnedToken[] = [];
	try {
		const keys: string[] = [];
		for (let i = 0; i < storage.length; i++) {
			const k = storage.key(i);
			if (k?.startsWith(`${key}:`)) keys.push(k);
		}
		for (const k of keys) {
			try {
				const parsed: unknown = JSON.parse(storage.getItem(k) ?? "null");
				if (isReturnedToken(parsed)) returns.push(parsed);
			} catch {
				// An unreadable entry is skipped.
			}
		}
	} catch (error) {
		console.error("[migration] could not read pending token returns", error);
	}
	return returns;
}

/**
 * Drop the `handled` txids and save each of `pending`, one entry each.
 * False when the browser refused a write.
 */
export function savePendingTokenReturns(
	storage: WritableStorage,
	key: string,
	handled: readonly string[],
	pending: readonly ReturnedToken[],
): boolean {
	const keep = new Set(pending.map((t) => t.txid));
	try {
		for (const txid of handled) {
			if (!keep.has(txid)) storage.removeItem(entryKey(key, txid));
		}
		for (const t of pending) {
			storage.setItem(entryKey(key, t.txid), JSON.stringify(t));
		}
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
 * what another tab saved. `update` changes only one run's entries: it drops
 * the txids that run handled and adds what it still has pending, leaving
 * entries another tab saved alone. The tab also keeps its own copy, so a
 * failed browser write still protects the next run in this tab, from either
 * screen. `update` returns false when the browser write failed.
 */
export function usePendingTokenReturns(key: string | null): {
	read: () => ReturnedToken[];
	update: (handled: readonly string[], pending: ReturnedToken[]) => boolean;
} {
	const read = useCallback(() => {
		const kept = key ? (tabCopy.get(key) ?? []) : [];
		const storage = browserStorage();
		const stored = key && storage ? loadPendingTokenReturns(storage, key) : [];
		return mergeReturns(stored, kept);
	}, [key]);
	const update = useCallback(
		(handled: readonly string[], pending: ReturnedToken[]) => {
			if (!key) return false;
			const drop = new Set(handled);
			const apply = (list: readonly ReturnedToken[]) =>
				mergeReturns(
					list.filter((t) => !drop.has(t.txid)),
					pending,
				);
			tabCopy.set(key, apply(tabCopy.get(key) ?? []));
			const storage = browserStorage();
			if (!storage) return false;
			return savePendingTokenReturns(storage, key, handled, pending);
		},
		[key],
	);
	return useMemo(() => ({ read, update }), [read, update]);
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
