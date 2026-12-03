import type { OneSatContext } from "@1sat/actions";
import {
	type Bsv21FundingTemplate,
	formatOrdinalOutpoint,
	isValidOutpoint,
	normalizeOutpoint,
} from "@1sat/types";
import { Utils } from "@bsv/sdk";
import { buildInfo } from "@/lib/build-info";
import {
	createSweepAuditRecord,
	finishSweepAudit,
	type SweepAuditKind,
	type SweepAuditRecord,
	type SweepIndexingPayment,
} from "@/lib/sweep-audit/record";
import { type SweepAuditStore, sweepAuditStore } from "@/lib/sweep-audit/store";
import type { SweepLeftBehind } from "@/lib/sweep-migration";
import type { ReturnedToken } from "@/lib/wallet/first-run-migration";

export interface IndexingToken {
	tokenId: string;
	ticker: string;
	outpoints: string[];
}

export function tokensNeedingIndex(
	balances: readonly {
		tokenId: string;
		symbol?: string;
		outputs: readonly { outpoint: string }[];
	}[],
	leftBehind: readonly SweepLeftBehind[] = [],
	returned: readonly ReturnedToken[] = [],
): IndexingToken[] {
	const tokens = new Map<string, IndexingToken>();
	const add = (id: string, outpoint: string, ticker?: string) => {
		if (!isValidOutpoint(id) || !isValidOutpoint(outpoint)) return;
		const tokenId = formatOrdinalOutpoint(id.toLowerCase());
		const token = tokens.get(tokenId) ?? {
			tokenId,
			ticker: ticker || tokenId.slice(0, 8),
			outpoints: [],
		};
		token.outpoints.push(normalizeOutpoint(outpoint));
		tokens.set(tokenId, token);
	};
	for (const token of balances) {
		for (const output of token.outputs) {
			add(token.tokenId, output.outpoint, token.symbol);
		}
	}
	for (const left of leftBehind) {
		if (left.stepId?.startsWith("token:")) {
			add(left.stepId.slice("token:".length), left.outpoint);
		}
	}
	for (const { listing, txid } of returned) {
		if (listing.tokenId) add(listing.tokenId, `${txid}.0`);
	}
	return [...tokens.values()].map((token) => ({
		...token,
		outpoints: [...new Set(token.outpoints)].sort(),
	}));
}

type FundingOutput = Bsv21FundingTemplate["outputs"][number];

export interface IndexingQuote {
	token: IndexingToken;
	chain: OneSatContext["chain"];
	account: string;
	satoshis: number;
	outputs: FundingOutput[];
}

export function indexingRecipient(
	output: FundingOutput,
	chain: IndexingQuote["chain"],
) {
	const script = /^76a914([0-9a-f]{40})88ac$/.exec(output.lockingScript);
	return script
		? Utils.toBase58Check(Utils.toArray(script[1], "hex"), [
				chain === "main" ? 0 : 111,
			])
		: output.lockingScript;
}

export type IndexingDecision =
	| { kind: "ineligible" }
	| { kind: "pending"; payment: SweepIndexingPayment }
	| { kind: "quote"; quote: IndexingQuote };

const quoteFailed = "Couldn't check the indexing cost.";
const changedQuote = "The indexing quote changed. Nothing was paid.";
const changedPayer = "The paying account changed. Nothing was paid.";
const paymentKey = (chain: OneSatContext["chain"], tokenId: string) =>
	`1sat-indexing-payment:${chain}:${tokenId}`;

function indexService(ctx: OneSatContext) {
	if (!ctx.services?.bsv21) throw new Error(quoteFailed);
	return ctx.services.bsv21;
}

async function readTemplate(ctx: OneSatContext, tokenId: string) {
	try {
		const { outputs } = await indexService(ctx).getFundingTemplate(tokenId);
		const normalized = outputs.map((output) => {
			const lockingScript = output.lockingScript.toLowerCase();
			if (
				!/^(?:[a-f0-9]{2})+$/.test(lockingScript) ||
				!Number.isSafeInteger(output.satoshis) ||
				output.satoshis <= 0
			) {
				throw new Error("Invalid funding output");
			}
			return {
				lockingScript,
				satoshis: output.satoshis,
				outputDescription: "Pay token index",
			};
		});
		const satoshis = normalized.reduce(
			(sum, output) => sum + output.satoshis,
			0,
		);
		if (!Number.isSafeInteger(satoshis))
			throw new Error("Invalid funding total");
		return { outputs: normalized, satoshis };
	} catch (cause) {
		throw new Error(quoteFailed, { cause });
	}
}

async function outputStates(
	ctx: OneSatContext,
	tokenId: string,
	outpoints: string[],
) {
	const states = await indexService(ctx).getOutputStatus(tokenId, outpoints);
	const byOutpoint = new Map(
		states.map(({ outpoint, state }) => [normalizeOutpoint(outpoint), state]),
	);
	// A queued output can have been spent before the token index processes it.
	const unchecked = outpoints.filter(
		(outpoint) => byOutpoint.get(outpoint) === "queued",
	);
	if (unchecked.length) {
		const txo = ctx.services?.txo;
		if (!txo)
			throw new Error("Couldn't check whether queued outputs were spent.");
		for (let i = 0; i < unchecked.length; i += 1000) {
			const batch = unchecked.slice(i, i + 1000);
			const spends = await txo.getSpends(batch);
			for (const [j, outpoint] of batch.entries()) {
				if (spends[j]) byOutpoint.set(outpoint, "spent");
			}
		}
	}
	return byOutpoint;
}

type SavedPayment = SweepIndexingPayment & {
	filing?: { tx: number[]; auditId: string; identityKey: string };
};

function readPayment(
	storage: Pick<Storage, "getItem">,
	key: string,
): SavedPayment | null {
	const entry = storage.getItem(key);
	return entry === null ? null : JSON.parse(entry);
}

export async function quoteTokenIndexing(
	ctx: OneSatContext,
	token: IndexingToken,
	storage: Storage = localStorage,
): Promise<IndexingDecision> {
	const key = paymentKey(ctx.chain, token.tokenId);
	const payment = readPayment(storage, key);
	if (payment?.status === "unfiled") return { kind: "pending", payment };
	const outpoints = [
		...new Set([...token.outpoints, ...(payment?.outpoints ?? [])]),
	];
	const states = await outputStates(ctx, token.tokenId, outpoints);
	const eligible = token.outpoints.filter(
		(outpoint) => states.get(outpoint) === "queued",
	);
	if (payment) {
		const settled = payment.outpoints.every((outpoint) => {
			const state = states.get(outpoint);
			return state === "valid" || state === "spent";
		});
		if (!settled) return { kind: "pending", payment };
		const latest = await paymentLocks().request(key, () => {
			const current = readPayment(storage, key);
			if (current?.txid !== payment.txid || current.status !== payment.status)
				return current;
			storage.removeItem(key);
			return null;
		});
		if (latest) return { kind: "pending", payment: latest };
	}
	if (token.outpoints.some((outpoint) => !states.has(outpoint))) {
		throw new Error(quoteFailed);
	}
	if (!eligible.length) return { kind: "ineligible" };
	const [{ publicKey }, template] = await Promise.all([
		ctx.wallet.getPublicKey({ identityKey: true }),
		readTemplate(ctx, token.tokenId),
	]);
	return {
		kind: "quote",
		quote: {
			...template,
			token: { ...token, outpoints: eligible },
			chain: ctx.chain,
			account: publicKey,
		},
	};
}

const paymentOutputs = (outputs: FundingOutput[]) =>
	outputs
		.map(({ satoshis, lockingScript }) => `${satoshis}:${lockingScript}`)
		.sort();

const fundingInProgress = new Set<string>();

function paymentLocks() {
	const locks = globalThis.navigator?.locks;
	if (!locks)
		throw new Error(
			"This browser doesn't support the cross-tab lock required for indexing payments.",
		);
	return locks;
}

async function releasePrepared(ctx: OneSatContext, reference: string) {
	try {
		const { aborted } = await ctx.wallet.abortAction({ reference });
		if (!aborted) throw new Error("The wallet did not abort the action.");
	} catch (cause) {
		throw new Error(
			`The payment was not sent. Releasing the prepared transaction failed (${reference}).`,
			{ cause },
		);
	}
}

async function saveBroadcastPayment(
	storage: Storage,
	key: string,
	store: Pick<SweepAuditStore, "put">,
	record: SweepAuditRecord,
	saved: SavedPayment,
) {
	const { filing: _, ...indexingPayment } = saved;
	const results = await Promise.allSettled([
		Promise.resolve().then(() => storage.setItem(key, JSON.stringify(saved))),
		Promise.resolve().then(() => store.put({ ...record, indexingPayment })),
	]);
	const failures = results.flatMap((result) =>
		result.status === "rejected" ? [result.reason] : [],
	);
	if (failures.length)
		throw new Error(
			`The payment was sent, but its record could not be saved. Transaction ID ${saved.txid}.`,
			{
				cause:
					failures.length === 1 ? failures[0] : new AggregateError(failures),
			},
		);
}

async function filePayment(
	ctx: OneSatContext,
	storage: Storage,
	key: string,
	store: Pick<SweepAuditStore, "put">,
	record: SweepAuditRecord,
	saved: SavedPayment,
) {
	const { filing, ...payment } = saved;
	try {
		if (!filing) throw new Error("The saved transaction is missing.");
		await indexService(ctx).submitFunding(payment.tokenId, filing.tx);
	} catch (cause) {
		throw new Error(
			`The payment was sent, but could not be filed with the token index. Transaction ID ${payment.txid}.`,
			{ cause },
		);
	}
	const sent = { ...payment, status: "sent" as const };
	await saveBroadcastPayment(storage, key, store, record, sent);
	return sent;
}

export async function retryTokenIndexingPayment(
	ctx: OneSatContext,
	tokenId: string,
) {
	const storage = localStorage;
	const key = paymentKey(ctx.chain, tokenId);
	if (readPayment(storage, key)?.status !== "unfiled") return;
	await paymentLocks().request(key, async () => {
		const saved = readPayment(storage, key);
		if (saved?.status !== "unfiled") return;
		const store = sweepAuditStore();
		let record: SweepAuditRecord | null;
		try {
			if (!saved.filing) throw new Error("The saved transaction is missing.");
			record = await store.get(saved.filing.identityKey, saved.filing.auditId);
			if (!record) throw new Error("The payment audit is missing.");
		} catch (cause) {
			throw new Error(
				`The payment was sent, but its saved record could not be read. Transaction ID ${saved.txid}.`,
				{ cause },
			);
		}
		await filePayment(ctx, storage, key, store, record, saved);
	});
}

/** Build a signed noSend action, checkpoint it, then send that exact txid. */
export async function payTokenIndexing(
	ctx: OneSatContext,
	quote: IndexingQuote,
	audit: { kind: SweepAuditKind; identityKey: string },
	{
		storage = localStorage,
		store = sweepAuditStore(),
		currentContext = () => ctx,
	}: {
		storage?: Storage;
		store?: Pick<SweepAuditStore, "put">;
		currentContext?: () => OneSatContext | null;
	} = {},
): Promise<SweepIndexingPayment> {
	const { token, account, chain, satoshis } = quote;
	const key = paymentKey(chain, token.tokenId);
	const checkPayer = async () => {
		if (
			currentContext() !== ctx ||
			ctx.chain !== chain ||
			(await ctx.wallet.getPublicKey({ identityKey: true })).publicKey !==
				account ||
			currentContext() !== ctx
		) {
			throw new Error(changedPayer);
		}
	};
	const pay = async () => {
		const pending = readPayment(storage, key);
		if (pending) return pending;
		if (satoshis <= 0) throw new Error(changedQuote);
		await checkPayer();
		const fresh = await quoteTokenIndexing(ctx, token, storage);
		if (fresh.kind === "pending") return fresh.payment;
		if (
			fresh.kind !== "quote" ||
			fresh.quote.satoshis !== satoshis ||
			paymentOutputs(fresh.quote.outputs).join() !==
				paymentOutputs(quote.outputs).join()
		) {
			throw new Error(changedQuote);
		}
		await checkPayer();
		const now = new Date();
		const record = finishSweepAudit(
			createSweepAuditRecord(
				{
					...audit,
					chain,
					app: buildInfo(),
					sources: [],
					destination: "BSV-21 token index",
					scan: [],
					planLeftBehind: [],
				},
				crypto.randomUUID(),
				now,
			),
			{ result: null },
			now,
		);
		const created = await ctx.wallet
			.createAction({
				description: "Fund BSV-21 token indexing",
				outputs: fresh.quote.outputs,
				options: { noSend: true },
			})
			.catch((cause: unknown) => {
				const insufficient =
					cause instanceof Error &&
					/insufficient|not enough/i.test(cause.message);
				throw new Error(
					insufficient
						? "Not enough BSV to pay for indexing. Nothing was paid."
						: "Couldn't prepare the indexing payment. Nothing was paid.",
					{ cause },
				);
			});
		const { txid, tx } = created;
		const reference = txid ?? created.signableTransaction?.reference;
		if (!txid || !tx) {
			if (reference) await releasePrepared(ctx, reference);
			throw new Error("The wallet could not prepare the indexing payment.");
		}
		const payment: SweepIndexingPayment = {
			tokenId: token.tokenId,
			outpoints: fresh.quote.token.outpoints,
			txid,
			satoshis,
			account,
			payer: account === audit.identityKey ? "identity" : "legacy",
			chain,
			status: "uncertain",
		};
		let checkpointed = false;
		let audited = false;
		try {
			await checkPayer();
			try {
				storage.setItem(key, JSON.stringify(payment));
				checkpointed = true;
				await store.put({ ...record, indexingPayment: payment });
				audited = true;
			} catch (cause) {
				throw new Error(
					"Couldn't save the indexing payment. Nothing was paid.",
					{ cause },
				);
			}
			await checkPayer();
		} catch (error) {
			const cleanup = await Promise.allSettled([
				releasePrepared(ctx, txid),
				Promise.resolve().then(() => {
					if (checkpointed) storage.removeItem(key);
				}),
				Promise.resolve().then(() => {
					if (audited)
						return store.put({
							...record,
							indexingPayment: payment,
							failure: changedPayer,
						});
				}),
			]);
			const [release, ...records] = cleanup;
			const recordFailures = records.flatMap((result) =>
				result.status === "rejected" ? [result.reason] : [],
			);
			if (release.status === "fulfilled" && !recordFailures.length) throw error;
			const releaseError: Error | null =
				release.status === "rejected" ? release.reason : null;
			const recordMessage = recordFailures.length
				? ` The unsent payment record could not be updated. Transaction ID ${txid}.`
				: "";
			throw new AggregateError(
				[error, ...(releaseError ? [releaseError] : []), ...recordFailures],
				(releaseError?.message ?? "The payment was not sent.") + recordMessage,
				{ cause: releaseError ? releaseError.cause : error },
			);
		}

		try {
			const sent = await ctx.wallet.createAction({
				description: "Send BSV-21 indexing payment",
				options: { sendWith: [txid], acceptDelayedBroadcast: false },
			});
			if (
				!sent.sendWithResults?.some(
					(result) => result.txid === txid && result.status === "unproven",
				)
			) {
				return payment;
			}
		} catch (cause) {
			throw new Error(`Payment may have been sent. Transaction ID ${txid}.`, {
				cause,
			});
		}
		const unfiled: SavedPayment = {
			...payment,
			status: "unfiled",
			filing: {
				tx: Array.from(tx),
				auditId: record.id,
				identityKey: record.identityKey,
			},
		};
		await saveBroadcastPayment(storage, key, store, record, unfiled);
		return filePayment(ctx, storage, key, store, record, unfiled);
	};
	if (fundingInProgress.has(key))
		throw new Error("An indexing payment is already in progress.");
	fundingInProgress.add(key);
	try {
		return await paymentLocks().request(key, pay);
	} finally {
		fundingInProgress.delete(key);
	}
}
