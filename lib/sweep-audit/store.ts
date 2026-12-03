import type {
	ListingCancelCheckpoint,
	SweepAuditRecord,
} from "@/lib/sweep-audit/record";

/**
 * Where sweep audit records live: one IndexedDB database in this browser,
 * one record per run, listed per wallet identity key. Nothing here leaves the
 * browser; the user exports a record to share it.
 */
export interface SweepAuditStore {
	/** Save a cancel checkpoint before the asynchronous put can run. */
	checkpointCancel?(record: SweepAuditRecord): void;
	put(record: SweepAuditRecord): Promise<void>;
	/** The run, when it belongs to this wallet. */
	get(identityKey: string, id: string): Promise<SweepAuditRecord | null>;
	/** This wallet's runs, newest first. */
	list(identityKey: string): Promise<SweepAuditRecord[]>;
}

export const SWEEP_AUDIT_DATABASE = "1sat-sweep-audit";
const RUNS = "runs";
const BY_IDENTITY = "identityKey";

export class SweepAuditCheckpointReadError extends Error {
	constructor(
		readonly checkpoints: SweepAuditRecord[],
		cause: unknown,
	) {
		super("Could not read the audit database with local cancel checkpoints", {
			cause,
		});
	}
}

function request<T>(req: IDBRequest<T>): Promise<T> {
	return new Promise((resolve, reject) => {
		req.onsuccess = () => resolve(req.result);
		req.onerror = () =>
			reject(req.error ?? new Error("IndexedDB request failed"));
	});
}

function done(transaction: IDBTransaction): Promise<void> {
	return new Promise((resolve, reject) => {
		transaction.oncomplete = () => resolve();
		transaction.onabort = () =>
			reject(transaction.error ?? new Error("IndexedDB transaction aborted"));
		transaction.onerror = () =>
			reject(transaction.error ?? new Error("IndexedDB transaction failed"));
	});
}

function open(factory: IDBFactory, name: string): Promise<IDBDatabase> {
	return new Promise((resolve, reject) => {
		const req = factory.open(name, 1);
		req.onupgradeneeded = () => {
			const db = req.result;
			if (!db.objectStoreNames.contains(RUNS)) {
				const store = db.createObjectStore(RUNS, { keyPath: "id" });
				store.createIndex(BY_IDENTITY, BY_IDENTITY, { unique: false });
			}
		};
		req.onsuccess = () => resolve(req.result);
		req.onerror = () =>
			reject(req.error ?? new Error(`Could not open ${name}`));
		req.onblocked = () =>
			console.warn("[sweep-audit] database open blocked by another tab");
	});
}

const newestFirst = (a: SweepAuditRecord, b: SweepAuditRecord) =>
	b.startedAt.localeCompare(a.startedAt);

/** The browser's store. Each call opens the database and closes it after. */
export function indexedDbSweepAuditStore(
	factory?: IDBFactory,
	name = SWEEP_AUDIT_DATABASE,
): SweepAuditStore {
	const withDb = async <T>(fn: (db: IDBDatabase) => Promise<T>) => {
		const idb =
			factory ?? (typeof indexedDB === "undefined" ? undefined : indexedDB);
		if (!idb) throw new Error("This browser has no IndexedDB");
		const db = await open(idb, name);
		try {
			return await fn(db);
		} finally {
			db.close();
		}
	};
	return {
		put: (record) =>
			withDb(async (db) => {
				const tx = db.transaction(RUNS, "readwrite");
				const complete = done(tx);
				tx.objectStore(RUNS).put(record);
				await complete;
			}),
		get: (identityKey, id) =>
			withDb(async (db) => {
				const tx = db.transaction(RUNS, "readonly");
				const record = await request<SweepAuditRecord | undefined>(
					tx.objectStore(RUNS).get(id),
				);
				return record && record.identityKey === identityKey ? record : null;
			}),
		list: (identityKey) =>
			withDb(async (db) => {
				const tx = db.transaction(RUNS, "readonly");
				const records = await request<SweepAuditRecord[]>(
					tx.objectStore(RUNS).index(BY_IDENTITY).getAll(identityKey),
				);
				return records.sort(newestFirst);
			}),
	};
}

/** A store held in memory, for tests. */
export function memorySweepAuditStore(): SweepAuditStore {
	const records = new Map<string, string>();
	const read = (json: string) => JSON.parse(json) as SweepAuditRecord;
	return {
		put: async (record) => {
			records.set(record.id, JSON.stringify(record));
		},
		get: async (identityKey, id) => {
			const json = records.get(id);
			const record = json ? read(json) : null;
			return record && record.identityKey === identityKey ? record : null;
		},
		list: async (identityKey) =>
			[...records.values()]
				.map(read)
				.filter((record) => record.identityKey === identityKey)
				.sort(newestFirst),
	};
}

let browserStore: SweepAuditStore | null = null;

const checkpointPrefix = (identityKey: string) =>
	`1sat-sweep-audit:cancel:${identityKey}:`;

/** Keep cancel checkpoints across a tab close during an IndexedDB write. */
export function checkpointedSweepAuditStore(
	store: SweepAuditStore,
	getStorage: () => Pick<
		Storage,
		"length" | "key" | "getItem" | "setItem" | "removeItem"
	>,
): SweepAuditStore {
	const keyFor = (record: SweepAuditRecord) =>
		checkpointPrefix(record.identityKey) + record.id;
	const read = (key: string): SweepAuditRecord | null => {
		try {
			const json = getStorage().getItem(key);
			return json ? JSON.parse(json) : null;
		} catch {
			return null;
		}
	};
	const merge = (
		saved: SweepAuditRecord,
		checkpoint: SweepAuditRecord,
	): SweepAuditRecord => {
		const cancels = new Map<string, ListingCancelCheckpoint>(
			saved.listingCancels?.map((cancel) => [cancel.outpoint, cancel]),
		);
		for (const cancel of checkpoint.listingCancels ?? []) {
			const savedCancel = cancels.get(cancel.outpoint);
			if (
				!savedCancel?.txid &&
				!savedCancel?.otherSpendTxid &&
				!savedCancel?.outsideCancelTxid
			) {
				cancels.set(cancel.outpoint, cancel);
			}
		}
		return {
			...saved,
			cancelWalletKey: saved.cancelWalletKey ?? checkpoint.cancelWalletKey,
			listingCancels: [...cancels.values()],
			txids: {
				...saved.txids,
				cancel: [
					...new Set([...saved.txids.cancel, ...checkpoint.txids.cancel]),
				],
			},
		};
	};
	return {
		checkpointCancel(record) {
			getStorage().setItem(keyFor(record), JSON.stringify(record));
		},
		async put(record) {
			await store.put(record);
			const key = keyFor(record);
			const checkpoint = read(key);
			if (
				checkpoint?.txids.cancel.every((txid) =>
					record.txids.cancel.includes(txid),
				) &&
				(checkpoint.listingCancels ?? []).every((pending) =>
					record.listingCancels?.some(
						(saved) =>
							saved.outpoint === pending.outpoint &&
							(!pending.txid || saved.txid === pending.txid) &&
							(!pending.otherSpendTxid ||
								saved.otherSpendTxid === pending.otherSpendTxid) &&
							(!pending.outsideCancelTxid ||
								saved.outsideCancelTxid === pending.outsideCancelTxid) &&
							(!pending.attemptLabel ||
								saved.attemptLabel === pending.attemptLabel ||
								saved.txid ||
								saved.otherSpendTxid ||
								saved.outsideCancelTxid) &&
							(!pending.cancelFailed ||
								saved.cancelFailed ||
								saved.txid ||
								saved.otherSpendTxid ||
								saved.outsideCancelTxid) &&
							(!pending.tokenReturn ||
								saved.tokenReturn ||
								saved.txid ||
								saved.otherSpendTxid ||
								saved.outsideCancelTxid),
					),
				)
			) {
				try {
					getStorage().removeItem(key);
				} catch {
					// The checkpoint is already committed to IndexedDB.
				}
			}
		},
		async get(identityKey, id) {
			const checkpoint = read(checkpointPrefix(identityKey) + id);
			const saved = await store.get(identityKey, id);
			return saved && checkpoint
				? merge(saved, checkpoint)
				: (saved ?? checkpoint);
		},
		async list(identityKey) {
			const prefix = checkpointPrefix(identityKey);
			const records = new Map<string, SweepAuditRecord>();
			try {
				const storage = getStorage();
				for (let i = 0; i < storage.length; i++) {
					const key = storage.key(i);
					if (!key?.startsWith(prefix)) continue;
					const checkpoint = read(key);
					if (checkpoint) records.set(checkpoint.id, checkpoint);
				}
			} catch {
				// IndexedDB can still have the full record.
			}
			const savedRecords = await store
				.list(identityKey)
				.catch((cause: unknown) => {
					if (records.size === 0) throw cause;
					throw new SweepAuditCheckpointReadError([...records.values()], cause);
				});
			for (const saved of savedRecords) {
				const checkpoint = records.get(saved.id);
				records.set(saved.id, checkpoint ? merge(saved, checkpoint) : saved);
			}
			return [...records.values()].sort(newestFirst);
		},
	};
}

/** The store this browser's pages share. */
export function sweepAuditStore(): SweepAuditStore {
	browserStore ??= checkpointedSweepAuditStore(
		indexedDbSweepAuditStore(),
		() => window.localStorage,
	);
	return browserStore;
}
