import { normalizeOutpoint } from "@1sat/types";
import {
	createSweepAuditRecord,
	finishSweepAudit,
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
	cancelStarted(outpoint: string): void;
	/** A listing cancel just broadcast. */
	cancelled(txid: string, outpoint?: string): void;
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

/** undefined means a spend was not established, null means spent with no txid. */
export type CancelSpendLookup = (
	outpoint: string,
	cancelWalletKey?: string,
) => Promise<string | null | undefined>;

function withCancel(
	record: SweepAuditRecord,
	outpoint: string | undefined,
	txid?: string | null,
): SweepAuditRecord {
	const checkpoints = record.listingCancels ?? [];
	const existing = checkpoints.find((cancel) => cancel.outpoint === outpoint);
	if (
		outpoint &&
		(!existing || (txid !== undefined && existing.txid !== txid))
	) {
		const cancel = txid === undefined ? { outpoint } : { outpoint, txid };
		record = {
			...record,
			listingCancels: existing
				? checkpoints.map((item) => (item === existing ? cancel : item))
				: [...checkpoints, cancel],
		};
	}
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
	for (const { outpoint, txid } of record.listingCancels ?? []) {
		if (txid !== undefined) continue;
		const spend = await lookup(outpoint, record.cancelWalletKey);
		if (spend !== undefined) resolved = withCancel(resolved, outpoint, spend);
	}
	return resolved;
}

export async function recoverSweepAuditCancels(
	store: SweepAuditStore,
	identityKey: string,
	chain: SweepAuditInit["chain"],
	lookup: CancelSpendLookup,
): Promise<void> {
	const records = (await store.list(identityKey)).filter(
		(record) => record.chain === chain,
	);
	const completed = new Set(
		records.flatMap((record) =>
			(record.listingCancels ?? [])
				.filter(({ txid }) => txid !== undefined)
				.map(({ outpoint }) => outpoint),
		),
	);
	for (const record of records) {
		if (runningHere.has(record.id)) continue;
		const resolved = await resolveCancels(
			record,
			async (outpoint, walletKey) => {
				if (completed.has(outpoint)) return;
				const spend = await lookup(outpoint, walletKey);
				if (spend !== undefined) completed.add(outpoint);
				return spend;
			},
		);
		if (resolved !== record) await store.put(resolved);
	}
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
		cancelStarted(outpoint) {
			saveCancel(withCancel(current, normalizeOutpoint(outpoint)));
		},
		cancelled(txid, outpoint) {
			saveCancel(
				withCancel(current, outpoint && normalizeOutpoint(outpoint), txid),
			);
		},
		async reconcileCancels() {
			if (deps.lookupCancel) {
				saveCancel(await resolveCancels(current, deps.lookupCancel));
			}
			return (current.listingCancels ?? [])
				.filter((cancel) => cancel.txid !== undefined)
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
