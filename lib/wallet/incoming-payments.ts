import type { Chain } from "@/lib/chain-endpoints";
import { reportDiagnostic } from "@/lib/runtime-diagnostics";

/**
 * What the PeerPay inbox sync did with each incoming payment, kept in this
 * browser for the Incoming payments list and receipt history. Wallet storage
 * decides what the wallet holds; a payment not taken stays in its MessageBox.
 */
export interface IncomingPaymentRecord {
	/** Same paid output from the same sender (see `paymentKeyOf`). */
	key: string;
	messageId: string;
	/** The MessageBox the payment was listed on. */
	host: string;
	sender: string;
	satoshis: number;
	/** When the sender left the message, as the MessageBox reports it. */
	createdAt: string;
	/**
	 * received: in the wallet. failed: the wallet could not take it this time;
	 * retried next sync. unreadable: can never be accepted; left in the box.
	 */
	status: "received" | "failed" | "unreadable";
	reason: string | null;
	updatedAt: number;
}

export interface IncomingPaymentsState {
	records: IncomingPaymentRecord[];
	/** MessageBoxes the last sync could not read. */
	unreachableHosts: string[];
}

/** A record as a sync run saw it: null `createdAt` when the server gave none. */
export type IncomingPaymentUpdate = Omit<IncomingPaymentRecord, "createdAt"> & {
	createdAt: string | null;
};

/** What one sync run saw, for `saveInboxSync`. */
export interface InboxSyncOutcome {
	updates: IncomingPaymentUpdate[];
	/** Hosts listed successfully, and every payment key listed on them. */
	listedHosts: string[];
	listedKeys: ReadonlySet<string>;
	unreachableHosts: string[];
}

interface Scope {
	chain: Chain;
	identityKey: string;
}

const RECORD_LIMIT = 100;
/**
 * Received keys stop a payment still listed in a box from alerting twice, so
 * they must outlast how far back a sync lists: 10 windows of 1000 messages a
 * box (`MAX_WINDOWS` x `WINDOW` in `peerpay-inbox`). Beyond that the oldest
 * are dropped; a message that old is no longer listed.
 */
export const RECEIVED_KEY_LIMIT = 12_000;
/** Alerts not yet shown; a dropped one stays deduped by its received key. */
export const PENDING_ALERT_LIMIT = 500;
/** What a save keeps when storage is full, to fit again. */
const REDUCED_RECORD_LIMIT = 20;
const REDUCED_ALERT_LIMIT = 50;
const KEY_PREFIX = "1sat:incoming-payments:";
const STATUSES = new Set(["received", "failed", "unreadable"]);
type PendingPaymentAlert = Pick<IncomingPaymentRecord, "key" | "satoshis">;

interface StoredIncomingPayments extends IncomingPaymentsState {
	/** Received keys are retained independently of the visible history limit. */
	receivedKeys: ReadonlySet<string>;
	pendingAlerts: PendingPaymentAlert[];
}

const EMPTY: StoredIncomingPayments = {
	records: [],
	unreachableHosts: [],
	receivedKeys: new Set(),
	pendingAlerts: [],
};
const listeners = new Set<() => void>();
const cache = new Map<string, { raw: string; state: StoredIncomingPayments }>();

/** The newest `limit` keys of an insertion-ordered set. */
function newestKeys(keys: Iterable<string>, limit: number): Set<string> {
	const all = [...keys];
	return new Set(all.length > limit ? all.slice(all.length - limit) : all);
}

const storageKey = ({ chain, identityKey }: Scope) =>
	`${KEY_PREFIX}${chain}:${identityKey}`;

const isRecord = (value: unknown): value is IncomingPaymentRecord => {
	if (value === null || typeof value !== "object") return false;
	const r = value as Record<string, unknown>;
	return (
		typeof r.key === "string" &&
		typeof r.messageId === "string" &&
		typeof r.host === "string" &&
		typeof r.sender === "string" &&
		typeof r.satoshis === "number" &&
		typeof r.createdAt === "string" &&
		typeof r.status === "string" &&
		STATUSES.has(r.status) &&
		(r.reason === null || typeof r.reason === "string") &&
		typeof r.updatedAt === "number"
	);
};

function isPendingAlert(value: unknown): value is PendingPaymentAlert {
	if (value === null || typeof value !== "object") return false;
	const alert = value as Partial<PendingPaymentAlert>;
	return (
		typeof alert.key === "string" &&
		typeof alert.satoshis === "number" &&
		Number.isSafeInteger(alert.satoshis) &&
		alert.satoshis > 0
	);
}

function parseState(raw: string, key: string): StoredIncomingPayments {
	try {
		const parsed: unknown = JSON.parse(raw);
		const source =
			parsed !== null && typeof parsed === "object" && !Array.isArray(parsed)
				? (parsed as Record<string, unknown>)
				: {};
		const records = Array.isArray(source.records)
			? source.records.filter(isRecord)
			: [];
		const receivedKeys = new Set(
			Array.isArray(source.receivedKeys)
				? source.receivedKeys.filter(
						(key): key is string => typeof key === "string",
					)
				: [],
		);
		for (const record of records) {
			if (record.status === "received") receivedKeys.add(record.key);
		}
		return {
			records,
			receivedKeys: newestKeys(receivedKeys, RECEIVED_KEY_LIMIT),
			pendingAlerts: Array.isArray(source.pendingAlerts)
				? source.pendingAlerts
						.filter(isPendingAlert)
						.slice(-PENDING_ALERT_LIMIT)
				: [],
			unreachableHosts: Array.isArray(source.unreachableHosts)
				? source.unreachableHosts.filter(
						(host): host is string => typeof host === "string",
					)
				: [],
		};
	} catch (error) {
		console.error("[incoming-payments] Unreadable record list", {
			key,
			error,
		});
		return EMPTY;
	}
}

/**
 * The saved state, parsed once per stored value (a value that fails to parse
 * too, so it is logged once). Throws only when storage itself is blocked.
 */
export function loadIncomingPayments(scope: Scope): StoredIncomingPayments {
	if (typeof window === "undefined") return EMPTY;
	const key = storageKey(scope);
	const raw = window.localStorage.getItem(key);
	if (!raw) return EMPTY;
	const cached = cache.get(key);
	if (cached?.raw === raw) return cached.state;
	const state = parseState(raw, key);
	cache.set(key, { raw, state });
	return state;
}

/**
 * Applies one sync run: updates records by payment key (a received payment
 * stays received), drops the failed or unreadable records of a host that
 * listed this run without that payment, and notes the hosts not read.
 * Returns the keys that first transitioned to received in this save.
 */
export function saveInboxSync(
	scope: Scope,
	outcome: InboxSyncOutcome,
): ReadonlySet<string> {
	const newlyReceived = new Set<string>();
	if (typeof window === "undefined") return newlyReceived;
	const listed = new Set(outcome.listedHosts);
	const byKey = new Map<string, IncomingPaymentRecord>();
	const before = loadIncomingPayments(scope);
	const receivedKeys = new Set(before.receivedKeys);
	const pendingAlerts = [...before.pendingAlerts];
	for (const record of before.records) {
		const stale =
			record.status !== "received" &&
			listed.has(record.host) &&
			!outcome.listedKeys.has(record.key);
		if (!stale) byKey.set(record.key, record);
	}
	for (const update of outcome.updates) {
		if (update.status === "received" && !receivedKeys.has(update.key)) {
			receivedKeys.add(update.key);
			newlyReceived.add(update.key);
			pendingAlerts.push({
				key: update.key,
				satoshis: update.satoshis,
			});
		}
		const existing = byKey.get(update.key);
		if (existing?.status === "received") continue;
		byKey.set(update.key, {
			...update,
			// With no server time, keep the time the payment was first seen.
			createdAt:
				update.createdAt ??
				existing?.createdAt ??
				new Date(update.updatedAt).toISOString(),
		});
	}
	const stored = storeIncomingPayments(scope, {
		records: [...byKey.values()]
			.sort((a, b) => b.createdAt.localeCompare(a.createdAt))
			.slice(0, RECORD_LIMIT),
		unreachableHosts: outcome.unreachableHosts,
		receivedKeys: newestKeys(receivedKeys, RECEIVED_KEY_LIMIT),
		pendingAlerts: pendingAlerts.slice(-PENDING_ALERT_LIMIT),
	});
	// Nothing saved, so nothing is alerted: the payments are in the wallet and
	// the sync goes on to acknowledge them rather than retry a full store.
	return stored ? newlyReceived : new Set();
}

function writeState(scope: Scope, state: StoredIncomingPayments): void {
	window.localStorage.setItem(
		storageKey(scope),
		JSON.stringify({
			...state,
			receivedKeys: [...state.receivedKeys],
		}),
	);
}

/**
 * Saves the state. A storage that refuses it (quota) gets a reduced one, which
 * keeps every received key; if that fails too it is logged and false returned.
 * Never throws, so a full storage can't stop messages being acknowledged.
 */
function storeIncomingPayments(
	scope: Scope,
	state: StoredIncomingPayments,
): boolean {
	try {
		try {
			writeState(scope, state);
		} catch (error) {
			console.warn("[incoming-payments] Storage refused the state", error);
			writeState(scope, {
				...state,
				records: state.records.slice(0, REDUCED_RECORD_LIMIT),
				pendingAlerts: state.pendingAlerts.slice(-REDUCED_ALERT_LIMIT),
			});
		}
	} catch (error) {
		reportDiagnostic({
			category: "provider",
			code: "provider.failed",
			operation: "wallet.incoming-payments.store",
			recoverable: true,
		});
		console.error("[incoming-payments] Could not save the state", error);
		return false;
	}
	for (const listener of listeners) listener();
	return true;
}

export function clearDeliveredPaymentAlerts(
	scope: Scope,
	keys: ReadonlySet<string>,
): void {
	const before = loadIncomingPayments(scope);
	const pendingAlerts = before.pendingAlerts.filter(
		({ key }) => !keys.has(key),
	);
	if (pendingAlerts.length !== before.pendingAlerts.length) {
		storeIncomingPayments(scope, { ...before, pendingAlerts });
	}
}

/** Calls `listener` on this tab's saves and on other tabs' syncs. */
export function subscribeIncomingPayments(listener: () => void): () => void {
	listeners.add(listener);
	const onStorage = (event: StorageEvent) => {
		if (event.key === null || event.key.startsWith(KEY_PREFIX)) listener();
	};
	if (typeof window !== "undefined") {
		window.addEventListener("storage", onStorage);
	}
	return () => {
		listeners.delete(listener);
		if (typeof window !== "undefined") {
			window.removeEventListener("storage", onStorage);
		}
	};
}
