import { normalizeOutpoint } from "@1sat/types";
import {
	createSweepAuditRecord,
	finishSweepAudit,
	type ListingCancelCheckpoint,
	type SweepAuditInit,
	type SweepAuditRecord,
	withSweepProgress,
	withSweepStage,
} from "@/lib/sweep-audit/record";
import type { SweepAuditStore } from "@/lib/sweep-audit/store";
import {
	emptySweepResult,
	type SweepProgress,
	type SweepResult,
} from "@/lib/sweep-migration";
import type { ReturnedToken } from "@/lib/wallet/first-run-migration";
import type { PayKeyListing } from "@/lib/wallet/pay-key-transfer";

/** Runs this page is running now; any other "running" record was interrupted. */
const runningHere = new Set<string>();

export function sweepAuditRunsHere(): ReadonlySet<string> {
	return runningHere;
}

export const SWEEP_AUDIT_SAVE_ERROR =
	"Couldn't save this run's support report in this browser.";

/** One run's audit trail: every change is saved as it happens. */
export interface SweepAuditRun {
	readonly id: string;
	record(): SweepAuditRecord;
	/** A run stage before the sweep (cancel, transfer, persist, reroot...) */
	stage(stage: string): void;
	cancelStarted(outpoint: string, listing?: PayKeyListing): void;
	/** A listing cancel just broadcast. */
	cancelled(txid: string, outpoint?: string, keepTokenReturn?: boolean): void;
	/** Resolve a cancel whose wallet response never arrived. */
	reconcileCancels(): Promise<string[]>;
	/** The sweep's progress; saved when steps, txids or errors change */
	progress(progress: SweepProgress): void;
	finish(result: SweepResult | null, progress?: SweepProgress | null): void;
	/** The run threw: why, and whatever it had done by then */
	fail(error: unknown, partial?: Partial<SweepResult> | null): void;
	/** Resolves once every save so far has been tried */
	flushed(): Promise<void>;
}

export interface SweepAuditDeps {
	store: SweepAuditStore;
	cancelWalletKey?: string;
	lookupCancel?: CancelSpendLookup;
	now?: () => Date;
	newId?: () => string;
	/** Every new state of the record, saved or not */
	onChange?: (record: SweepAuditRecord) => void;
	/** A save failed; it was logged with console.error */
	onSaveError?: (message: string, error: unknown) => void;
}

/** Undefined means a spend was not established. */
export type CancelSpendLookup = (
	outpoint: string,
	cancelWalletKey?: string,
	tokenReturn?: PayKeyListing,
) => Promise<
	| { txid: string; tokenReturn?: PayKeyListing }
	| { otherSpendTxid: string }
	| { spendUnknown: true; tokenReturn?: PayKeyListing }
	| undefined
>;

function withCheckpoint(
	record: SweepAuditRecord,
	checkpoint: ListingCancelCheckpoint,
): SweepAuditRecord {
	const checkpoints = record.listingCancels ?? [];
	const existing = checkpoints.find(
		(item) => item.outpoint === checkpoint.outpoint,
	);
	return {
		...record,
		listingCancels: existing
			? checkpoints.map((item) => (item === existing ? checkpoint : item))
			: [...checkpoints, checkpoint],
	};
}

function withCancelTxid(
	record: SweepAuditRecord,
	txid: string,
): SweepAuditRecord {
	return txid && !record.txids.cancel.includes(txid)
		? {
				...record,
				txids: { ...record.txids, cancel: [...record.txids.cancel, txid] },
			}
		: record;
}

async function resolveCancels(
	record: SweepAuditRecord,
	lookup: CancelSpendLookup,
) {
	let resolved = record;
	for (const checkpoint of record.listingCancels ?? []) {
		const { outpoint, txid, otherSpendTxid, tokenReturn } = checkpoint;
		if (txid || otherSpendTxid) continue;
		const spend = await lookup(outpoint, record.cancelWalletKey, tokenReturn);
		if (!spend) continue;
		if ("txid" in spend) {
			const listing = tokenReturn?.tokenId
				? tokenReturn
				: (spend.tokenReturn ?? tokenReturn);
			resolved = withCancelTxid(
				withCheckpoint(resolved, {
					outpoint,
					txid: spend.txid,
					...(listing && { tokenReturn: listing }),
				}),
				spend.txid,
			);
		} else if (
			"otherSpendTxid" in spend ||
			!checkpoint.spendUnknown ||
			(!tokenReturn && spend.tokenReturn)
		) {
			resolved = withCheckpoint(resolved, { outpoint, ...spend });
		}
	}
	return resolved;
}

export async function recoverSweepAuditCancels(
	store: SweepAuditStore,
	identityKey: string,
	chain: SweepAuditInit["chain"],
	lookup: CancelSpendLookup,
	saveTokenReturn?: (token: ReturnedToken) => boolean,
): Promise<string[]> {
	const records = (await store.list(identityKey)).filter(
		(record) => record.chain === chain,
	);
	const completed = new Set(
		records.flatMap((record) =>
			(record.listingCancels ?? [])
				.filter(({ txid, otherSpendTxid }) => txid || otherSpendTxid)
				.map(({ outpoint }) => outpoint),
		),
	);
	const blocked = new Set<string>();
	for (const record of records) {
		if (runningHere.has(record.id)) continue;
		let resolved = await resolveCancels(
			record,
			async (outpoint, walletKey, tokenReturn) => {
				if (completed.has(outpoint)) return;
				const spend = await lookup(outpoint, walletKey, tokenReturn);
				if (spend && !("spendUnknown" in spend)) completed.add(outpoint);
				return spend;
			},
		);
		if (saveTokenReturn) {
			for (const {
				outpoint,
				txid,
				spendUnknown,
				tokenReturn,
			} of resolved.listingCancels ?? []) {
				if (!tokenReturn) continue;
				if (txid && saveTokenReturn({ listing: tokenReturn, txid })) {
					// The next run can now find the return in pending token storage.
					resolved = withCheckpoint(resolved, { outpoint, txid });
				} else if (
					txid ||
					((spendUnknown || txid === null) && !completed.has(outpoint))
				) {
					blocked.add(outpoint);
				}
			}
		}
		if (resolved !== record) await store.put(resolved);
	}
	return [...blocked];
}

/**
 * Start a run's audit record and save it at once, so a tab closed mid-sweep
 * still leaves the record and every txid broadcast up to the last step.
 * Saves are queued in order; a failed save is logged and reported, and the
 * next change tries again.
 */
export function startSweepAudit(
	init: SweepAuditInit,
	deps: SweepAuditDeps,
): SweepAuditRun {
	const now = deps.now ?? (() => new Date());
	const id = deps.newId?.() ?? crypto.randomUUID();
	let current = createSweepAuditRecord(init, id, now());
	if (deps.cancelWalletKey) current.cancelWalletKey = deps.cancelWalletKey;
	let lastSaved = "";
	let lastProgress: SweepProgress | null = null;
	let queue: Promise<void> = Promise.resolve();
	runningHere.add(id);

	const save = () => {
		const json = JSON.stringify(current);
		if (json === lastSaved) return;
		lastSaved = json;
		const record = current;
		deps.onChange?.(record);
		queue = queue.then(() =>
			deps.store.put(record).catch((error: unknown) => {
				console.error("[sweep-audit] could not save the run record", {
					runId: record.id,
					error,
				});
				// The next change saves the whole record again.
				lastSaved = "";
				deps.onSaveError?.(SWEEP_AUDIT_SAVE_ERROR, error);
			}),
		);
	};

	const saveCancel = (record: SweepAuditRecord) => {
		if (record === current) return;
		current = record;
		try {
			deps.store.checkpointCancel?.(current);
		} catch (error) {
			console.error("[sweep-audit] could not checkpoint the cancel", error);
			deps.onSaveError?.(SWEEP_AUDIT_SAVE_ERROR, error);
		}
		save();
	};

	save();

	return {
		id,
		record: () => current,
		stage(stage) {
			current = withSweepStage(current, stage, now());
			save();
		},
		cancelStarted(outpoint, listing) {
			outpoint = normalizeOutpoint(outpoint);
			if (current.listingCancels?.some((item) => item.outpoint === outpoint))
				return;
			saveCancel(
				withCheckpoint(current, {
					outpoint,
					...(listing?.token === "bsv21" && { tokenReturn: listing }),
				}),
			);
		},
		cancelled(txid, outpoint, keepTokenReturn) {
			let record = withCancelTxid(current, txid);
			if (outpoint) {
				outpoint = normalizeOutpoint(outpoint);
				const tokenReturn = keepTokenReturn
					? current.listingCancels?.find((item) => item.outpoint === outpoint)
							?.tokenReturn
					: undefined;
				record = withCheckpoint(record, {
					outpoint,
					txid,
					...(tokenReturn && { tokenReturn }),
				});
			}
			saveCancel(record);
		},
		async reconcileCancels() {
			if (deps.lookupCancel) {
				saveCancel(await resolveCancels(current, deps.lookupCancel));
			}
			return (current.listingCancels ?? [])
				.filter((cancel) => cancel.txid)
				.map((cancel) => cancel.outpoint);
		},
		progress(progress) {
			lastProgress = progress;
			current = withSweepProgress(current, progress);
			save();
		},
		finish(result, progress) {
			const last = progress ?? lastProgress;
			current = finishSweepAudit(
				current,
				{ result, steps: last?.steps },
				now(),
			);
			runningHere.delete(id);
			save();
		},
		fail(error, partial) {
			const failure = error instanceof Error ? error.message : String(error);
			// partialRunResult: listing cancels and pay-key moves made before
			// the run stopped, with their errors
			const result: SweepResult | null = partial
				? emptySweepResult(partial)
				: null;
			current = finishSweepAudit(
				current,
				{ result, steps: lastProgress?.steps, failure },
				now(),
			);
			runningHere.delete(id);
			save();
		},
		flushed: () => queue,
	};
}
