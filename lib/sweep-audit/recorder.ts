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
import {
	SweepAuditCheckpointReadError,
	type SweepAuditStore,
} from "@/lib/sweep-audit/store";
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
export const CANCEL_CHECKPOINT_SAVE_ERROR =
	"Couldn't save the listing cancel checkpoint. The cancel was not sent.";

/** One run's audit trail: every change is saved as it happens. */
export interface SweepAuditRun {
	readonly id: string;
	record(): SweepAuditRecord;
	/** A run stage before the sweep (cancel, transfer, persist, reroot...) */
	stage(stage: string): void;
	cancelStarted(outpoint: string, listing?: PayKeyListing): Promise<string>;
	cancelFailed(outpoint: string): Promise<void>;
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
	attemptLabel?: string,
) => Promise<
	| { txid: string; tokenReturn?: PayKeyListing; matchesAttempt?: boolean }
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
	interrupted: boolean,
) {
	let resolved = record;
	for (const checkpoint of record.listingCancels ?? []) {
		const { outpoint, txid, otherSpendTxid, tokenReturn } = checkpoint;
		if (txid || otherSpendTxid || checkpoint.outsideCancelTxid) continue;
		const canCredit = interrupted && !checkpoint.cancelFailed;
		const spend = await lookup(
			outpoint,
			record.cancelWalletKey,
			tokenReturn,
			canCredit ? checkpoint.attemptLabel : undefined,
		);
		if (!spend) continue;
		if ("txid" in spend) {
			const listing = tokenReturn?.tokenId
				? tokenReturn
				: (spend.tokenReturn ?? tokenReturn);
			const credit = canCredit && spend.matchesAttempt === true;
			resolved = withCheckpoint(resolved, {
				outpoint,
				...(credit ? { txid: spend.txid } : { outsideCancelTxid: spend.txid }),
				...(listing && { tokenReturn: listing }),
			});
			if (credit) resolved = withCancelTxid(resolved, spend.txid);
		} else if ("otherSpendTxid" in spend) {
			resolved = withCheckpoint(resolved, { outpoint, ...spend });
		} else if (
			!checkpoint.spendUnknown ||
			(!tokenReturn && spend.tokenReturn)
		) {
			resolved = withCheckpoint(resolved, { ...checkpoint, ...spend });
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
	const blocked = new Set<string>();
	const records = await store.list(identityKey).catch((error: unknown) => {
		if (!(error instanceof SweepAuditCheckpointReadError)) throw error;
		// Leave the local checkpoints in place until they can be merged with IndexedDB.
		for (const record of error.checkpoints) {
			if (record.chain !== chain || runningHere.has(record.id)) continue;
			for (const { outpoint } of record.listingCancels ?? [])
				blocked.add(outpoint);
		}
		return [];
	});
	for (const record of records) {
		if (record.chain !== chain || runningHere.has(record.id)) continue;
		let resolved = await resolveCancels(
			record,
			lookup,
			record.status === "running",
		);
		if (saveTokenReturn) {
			for (const {
				outpoint,
				txid,
				spendUnknown,
				tokenReturn,
				outsideCancelTxid,
				otherSpendTxid,
			} of resolved.listingCancels ?? []) {
				if (!tokenReturn || otherSpendTxid) continue;
				const cancelTxid = txid || outsideCancelTxid;
				if (
					cancelTxid &&
					saveTokenReturn({ listing: tokenReturn, txid: cancelTxid })
				) {
					// The next run can now find the return in pending token storage.
					resolved = withCheckpoint(resolved, {
						outpoint,
						txid,
						outsideCancelTxid,
					});
				} else if (cancelTxid || spendUnknown || txid === null) {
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
		const write = queue.then(() => deps.store.put(record));
		queue = write.catch((error: unknown) => {
			console.error("[sweep-audit] could not save the run record", {
				runId: record.id,
				error,
			});
			// The next change saves the whole record again.
			lastSaved = "";
			deps.onSaveError?.(SWEEP_AUDIT_SAVE_ERROR, error);
		});
		return write;
	};

	const saveCancel = (record: SweepAuditRecord, required = false) => {
		if (record === current) return;
		current = record;
		let checkpointed = false;
		try {
			if (deps.store.checkpointCancel) {
				deps.store.checkpointCancel(current);
				checkpointed = true;
			}
		} catch (error) {
			console.error("[sweep-audit] could not checkpoint the cancel", error);
		}
		const write = save();
		if (required && !checkpointed) return write;
	};

	const cancelFailed = async (outpoint: string) => {
		outpoint = normalizeOutpoint(outpoint);
		const checkpoint = current.listingCancels?.find(
			(item) => item.outpoint === outpoint,
		);
		if (checkpoint && !checkpoint.cancelFailed) {
			await saveCancel(
				withCheckpoint(current, { ...checkpoint, cancelFailed: true }),
				true,
			)?.catch(() => {});
		}
	};

	save();

	return {
		id,
		record: () => current,
		stage(stage) {
			current = withSweepStage(current, stage, now());
			save();
		},
		async cancelStarted(outpoint, listing) {
			outpoint = normalizeOutpoint(outpoint);
			const attemptLabel = `migration cancel ${crypto.randomUUID()}`;
			try {
				await saveCancel(
					withCheckpoint(current, {
						outpoint,
						attemptLabel,
						...(listing?.token === "bsv21" && { tokenReturn: listing }),
					}),
					true,
				);
				return attemptLabel;
			} catch (cause) {
				void cancelFailed(outpoint);
				throw new Error(CANCEL_CHECKPOINT_SAVE_ERROR, { cause });
			}
		},
		cancelFailed,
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
				saveCancel(await resolveCancels(current, deps.lookupCancel, false));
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
