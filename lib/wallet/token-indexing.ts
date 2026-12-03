import type { OneSatContext } from "@1sat/actions";
import {
	type Bsv21FundingTemplate,
	formatOrdinalOutpoint,
	isValidOutpoint,
	normalizeOutpoint,
} from "@1sat/types";
import { Transaction, Utils } from "@bsv/sdk";
import { parseBrc153ReferenceLabel, sdk } from "@bsv/wallet-toolbox-client";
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
import { actionsNewestFirst } from "@/lib/wallet/one-color";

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
	queuedOutpoints: string[];
	chain: OneSatContext["chain"];
	account: string;
	satoshis: number;
	outputs: FundingOutput[];
}

export interface PreparedIndexingQuote extends IndexingQuote {
	fee: number;
	totalDebit: number;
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
	| { kind: "pending"; payment: IndexingCheckpoint }
	| { kind: "quote"; quote: IndexingQuote };

const quoteFailed = "Couldn't check the indexing cost.";
const changedQuote = "The indexing quote changed. Nothing was paid.";
const changedPayer = "The paying account changed. Nothing was paid.";
const paymentPrefix = (chain: OneSatContext["chain"]) =>
	`1sat-indexing-payment:${chain}:`;
const paymentKey = (chain: OneSatContext["chain"], tokenId: string) =>
	`${paymentPrefix(chain)}${tokenId}`;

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
	filing?: {
		tx: number[];
		auditId: string;
		identityKey: string;
		approved?: boolean;
		outputs?: FundingOutput[];
	};
};

type PaymentIntent = Omit<SweepIndexingPayment, "txid" | "status"> & {
	status: "preparing";
	label: string;
};
type StoredCheckpoint = SavedPayment | PaymentIntent;
type IndexingCheckpoint =
	| SweepIndexingPayment
	| PaymentIntent
	| (Omit<SweepIndexingPayment, "status"> & { status: "prepared" });

function displayCheckpoint(saved: StoredCheckpoint): IndexingCheckpoint {
	if (saved.status === "preparing") return saved;
	const { filing, ...payment } = saved;
	return saved.status === "uncertain" && filing?.approved === false
		? { ...payment, status: "prepared" }
		: payment;
}

function readPayments(
	storage: Pick<Storage, "getItem">,
	key: string,
): StoredCheckpoint[] {
	const entry = storage.getItem(key);
	if (entry === null) return [];
	// Older entries held a single checkpoint under the same storage key.
	const saved: StoredCheckpoint | StoredCheckpoint[] = JSON.parse(entry);
	return Array.isArray(saved) ? saved : [saved];
}

function paymentForAccount(payments: StoredCheckpoint[], account: string) {
	const own = payments.find((payment) => payment.account === account);
	if (own && own.status !== "sent") return own;
	// The identity wallet can file a legacy payment once broadcast is confirmed.
	return (
		payments.find(
			(payment) =>
				payment.status === "unfiled" && payment.filing?.identityKey === account,
		) ?? own
	);
}

function writePayment(
	storage: Storage,
	key: string,
	account: string,
	payment?: StoredCheckpoint,
) {
	const payments = readPayments(storage, key).filter(
		(entry) => entry.account !== account,
	);
	if (payment) payments.push(payment);
	if (payments.length) storage.setItem(key, JSON.stringify(payments));
	else storage.removeItem(key);
}

export async function unresolvedIndexingPayments(
	ctx: OneSatContext,
	storage: Storage = localStorage,
): Promise<IndexingCheckpoint[]> {
	const { publicKey } = await ctx.wallet.getPublicKey({ identityKey: true });
	const prefix = paymentPrefix(ctx.chain);
	const payments: IndexingCheckpoint[] = [];
	for (let i = 0; i < storage.length; i++) {
		const key = storage.key(i);
		if (!key?.startsWith(prefix)) continue;
		const payment = paymentForAccount(readPayments(storage, key), publicKey);
		if (payment && payment.status !== "sent") {
			payments.push(displayCheckpoint(payment));
		}
	}
	return payments;
}

async function readIndexingCost(
	ctx: OneSatContext,
	{ tokenId, outpoints }: Pick<IndexingToken, "tokenId" | "outpoints">,
) {
	const states = await outputStates(ctx, tokenId, outpoints);
	if (outpoints.some((outpoint) => !states.has(outpoint))) {
		throw new Error(quoteFailed);
	}
	const eligible = outpoints.filter(
		(outpoint) => states.get(outpoint) === "queued",
	);
	if (!eligible.length) return null;
	return {
		...(await readTemplate(ctx, tokenId)),
		queuedOutpoints: eligible,
	};
}

export async function quoteTokenIndexing(
	ctx: OneSatContext,
	token: IndexingToken,
	storage: Storage = localStorage,
): Promise<IndexingDecision> {
	const key = paymentKey(ctx.chain, token.tokenId);
	const { publicKey } = await ctx.wallet.getPublicKey({ identityKey: true });
	const payment = paymentForAccount(readPayments(storage, key), publicKey);
	if (payment && payment.status !== "sent")
		return { kind: "pending", payment: displayCheckpoint(payment) };
	const template = await readIndexingCost(ctx, token);
	if (payment) {
		if (template?.satoshis === 0) return { kind: "pending", payment };
		// submitFunding succeeds only after the overlay ingests this exact tx.
		const latest = await paymentLocks().request(key, () => {
			const current = paymentForAccount(readPayments(storage, key), publicKey);
			if (current?.status !== "sent" || current.txid !== payment.txid)
				return current;
			writePayment(storage, key, publicKey);
			return null;
		});
		if (latest) return { kind: "pending", payment: displayCheckpoint(latest) };
	}
	if (!template) return { kind: "ineligible" };
	return {
		kind: "quote",
		quote: {
			...template,
			token,
			chain: ctx.chain,
			account: publicKey,
		},
	};
}

const paymentOutputs = (outputs: FundingOutput[]) =>
	outputs
		.map(({ satoshis, lockingScript }) => `${satoshis}:${lockingScript}`)
		.sort();

function matchesQuote(
	expected: Pick<IndexingQuote, "satoshis" | "queuedOutpoints" | "outputs">,
	current: Awaited<ReturnType<typeof readIndexingCost>>,
) {
	return (
		current &&
		current.satoshis === expected.satoshis &&
		current.queuedOutpoints.join() === expected.queuedOutpoints.join() &&
		paymentOutputs(current.outputs).join() ===
			paymentOutputs(expected.outputs).join()
	);
}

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

function saveBroadcastCheckpoint(
	storage: Storage,
	key: string,
	payment: SavedPayment,
) {
	try {
		writePayment(storage, key, payment.account, payment);
	} catch (cause) {
		throw new Error(
			`The payment was sent, but its checkpoint could not be saved. Transaction ID ${payment.txid}.`,
			{ cause },
		);
	}
}

async function broadcastPrepared(ctx: OneSatContext, txid: string) {
	try {
		const sent = await ctx.wallet.createAction({
			description: "Send BSV-21 indexing payment",
			options: { sendWith: [txid], acceptDelayedBroadcast: false },
		});
		const result = sent.sendWithResults?.find((entry) => entry.txid === txid);
		if (result?.status !== "unproven") {
			throw new Error(`Wallet send status: ${result?.status ?? "missing"}.`);
		}
	} catch (cause) {
		throw new Error(`Payment may have been sent. Transaction ID ${txid}.`, {
			cause,
		});
	}
}

async function filePayment(
	ctx: OneSatContext,
	storage: Storage,
	key: string,
	saved: SavedPayment,
	writeAudit: (payment: SweepIndexingPayment) => Promise<void>,
) {
	const { filing, ...payment } = saved;
	if (!filing) throw new Error("The saved transaction is missing.");
	let filingError: Error | undefined;
	try {
		await indexService(ctx).submitFunding(payment.tokenId, filing.tx);
	} catch (cause) {
		filingError = new Error(
			`The payment was sent, but could not be filed with the token index. Transaction ID ${payment.txid}.`,
			{ cause },
		);
	}
	const current = filingError
		? payment
		: { ...payment, status: "sent" as const };
	if (!filingError) saveBroadcastCheckpoint(storage, key, current);
	try {
		await writeAudit(current);
	} catch (cause) {
		const auditError = new Error(
			`The payment was sent, but its audit record could not be saved. Transaction ID ${payment.txid}.`,
			{ cause },
		);
		if (filingError)
			throw new AggregateError(
				[filingError, auditError],
				`${filingError.message} ${auditError.message}`,
			);
		throw auditError;
	}
	if (filingError) throw filingError;
	return current;
}

const abortedBeforeBroadcast = "The payment was aborted before broadcast.";
const failedInWallet =
	"The wallet marked the payment failed and released its inputs.";

async function finishFailedPayment(
	store: Pick<SweepAuditStore, "put">,
	record: SweepAuditRecord,
	payment: SweepIndexingPayment,
	failure: string,
) {
	await store.put({
		...record,
		indexingPayment: payment,
		failure: record.failure ?? failure,
	});
}

async function findPaymentAction(
	ctx: OneSatContext,
	labels: string[],
	txid: string,
) {
	for await (const action of actionsNewestFirst(
		ctx.wallet,
		{ labels },
		{ cut: false, maxActions: Infinity },
	)) {
		if (action.txid === txid) return action;
	}
}

export function retryTokenIndexingPayment(ctx: OneSatContext, tokenId: string) {
	return recoverPayment(ctx, tokenId, true);
}

export async function reconcileIndexingPayments(ctx: OneSatContext) {
	for (const payment of await unresolvedIndexingPayments(ctx)) {
		if (payment.status === "unfiled") continue;
		const outcome = await recoverPayment(ctx, payment.tokenId, false);
		if (outcome?.kind === "failed") throw new Error(outcome.message);
	}
}

async function recoverPayment(
	ctx: OneSatContext,
	tokenId: string,
	file: boolean,
) {
	const storage = localStorage;
	const key = paymentKey(ctx.chain, tokenId);
	const { publicKey } = await ctx.wallet.getPublicKey({ identityKey: true });
	const pending = paymentForAccount(readPayments(storage, key), publicKey);
	if (!pending || pending.status === "sent") return;
	return paymentLocks().request(key, async () => {
		const { publicKey: currentAccount } = await ctx.wallet.getPublicKey({
			identityKey: true,
		});
		if (currentAccount !== publicKey) throw new Error(changedPayer);
		const saved = paymentForAccount(readPayments(storage, key), publicKey);
		if (!saved || saved.status === "sent") return;

		if (saved.status === "preparing") {
			const {
				actions: [action],
			} = await ctx.wallet.listActions({
				labels: [saved.label],
				includeLabels: true,
				limit: 1,
			});
			if (action) {
				if (action.status === "nosend" && action.txid) {
					await releasePrepared(ctx, action.txid);
				} else if (action.status === "unsigned") {
					const reference = action.labels
						?.map(parseBrc153ReferenceLabel)
						.find(Boolean);
					if (!reference)
						throw new Error(
							"The prepared action is missing its wallet reference.",
						);
					await releasePrepared(ctx, reference);
				} else {
					throw new Error(
						`Unexpected wallet status for the unapproved indexing action (${action.status}).`,
					);
				}
			}
			writePayment(storage, key, saved.account);
			return;
		}

		const { txid, filing } = saved;
		const store = sweepAuditStore();
		const unfiled = { ...saved, status: "unfiled" as const };
		if (saved.status === "uncertain") {
			const active = await findPaymentAction(ctx, [], txid);
			const status =
				active?.status ??
				(await findPaymentAction(ctx, [sdk.specOpFailedActions], txid))?.status;
			const staleQuote =
				status === "nosend" &&
				filing?.approved === true &&
				(!filing.outputs ||
					!matchesQuote(
						{
							satoshis: saved.satoshis,
							queuedOutpoints: saved.outpoints,
							outputs: filing.outputs,
						},
						await readIndexingCost(ctx, {
							tokenId,
							outpoints: saved.outpoints,
						}),
					));
			if (
				status === "failed" ||
				(status === "nosend" && filing?.approved === false) ||
				staleQuote
			) {
				if (!filing) throw new Error("The saved transaction is missing.");
				if (status === "nosend") await releasePrepared(ctx, txid);
				const record = await store.get(filing.identityKey, filing.auditId);
				if (!record && filing.approved)
					throw new Error("The payment audit is missing.");
				const { filing: _, ...payment } = saved;
				const failure = staleQuote
					? changedQuote
					: filing.approved
						? failedInWallet
						: abortedBeforeBroadcast;
				if (record) {
					await finishFailedPayment(store, record, payment, failure);
				}
				writePayment(storage, key, saved.account);
				if (filing.approved)
					return { kind: "failed" as const, message: failure };
				return;
			}
			if (filing?.approved !== true) {
				throw new Error(
					`The approved indexing transaction ${txid} is missing from storage.`,
				);
			}
			switch (status) {
				case "nosend":
				case "unprocessed":
				case "sending":
					await broadcastPrepared(ctx, txid);
					break;
				case "unproven":
				case "completed":
					break;
				default:
					throw new Error(
						`Could not confirm wallet status for payment ${txid} (${status ?? "missing"}).`,
					);
			}
			saveBroadcastCheckpoint(storage, key, unfiled);
		}
		if (file) {
			await filePayment(ctx, storage, key, unfiled, async (indexingPayment) => {
				const record = await readPaymentAudit(store, unfiled);
				await store.put({ ...record, indexingPayment });
			});
		}
	});
}

async function readPaymentAudit(
	store: SweepAuditStore,
	{ filing, txid }: SavedPayment,
) {
	try {
		if (!filing) throw new Error("The saved transaction is missing.");
		const record = await store.get(filing.identityKey, filing.auditId);
		if (!record) throw new Error("The payment audit is missing.");
		return record;
	} catch (cause) {
		throw new Error(`Could not read the saved record for payment ${txid}.`, {
			cause,
		});
	}
}

/** Checkpoint the preparation before staging a signed noSend action. */
export async function payTokenIndexing(
	ctx: OneSatContext,
	quote: IndexingQuote,
	audit: { kind: SweepAuditKind; identityKey: string },
	approve: (prepared: PreparedIndexingQuote) => Promise<boolean>,
	{
		storage = localStorage,
		store = sweepAuditStore(),
		currentContext = () => ctx,
	}: {
		storage?: Storage;
		store?: Pick<SweepAuditStore, "put">;
		currentContext?: () => OneSatContext | null;
	} = {},
): Promise<IndexingCheckpoint | null> {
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
		const pending = paymentForAccount(readPayments(storage, key), account);
		if (pending) return displayCheckpoint(pending);
		if (satoshis <= 0) throw new Error(changedQuote);
		await checkPayer();
		const fresh = await quoteTokenIndexing(ctx, token, storage);
		if (fresh.kind === "pending") return fresh.payment;
		if (fresh.kind !== "quote") throw new Error(changedQuote);
		if (!matchesQuote(quote, fresh.quote)) throw new Error(changedQuote);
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
		const intent: PaymentIntent = {
			tokenId: token.tokenId,
			outpoints: fresh.quote.queuedOutpoints,
			satoshis,
			account,
			payer: account === audit.identityKey ? "identity" : "legacy",
			chain,
			status: "preparing",
			label: `1sat-indexing-${record.id}`,
		};
		writePayment(storage, key, account, intent);
		const created = await ctx.wallet
			.createAction({
				description: "Fund BSV-21 token indexing",
				outputs: fresh.quote.outputs,
				labels: [intent.label],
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
			if (reference) {
				await releasePrepared(ctx, reference);
				writePayment(storage, key, account);
			}
			throw new Error("The wallet could not prepare the indexing payment.");
		}
		const { label: _, ...details } = intent;
		const payment: SweepIndexingPayment = {
			...details,
			txid,
			status: "uncertain",
		};
		const filing = {
			tx: Array.from(tx),
			auditId: record.id,
			identityKey: record.identityKey,
			approved: false,
		};
		let audited = false;
		let approved: boolean;
		try {
			const transaction = Transaction.fromAtomicBEEF(filing.tx);
			if (transaction.id("hex") !== txid)
				throw new Error("The prepared transaction ID does not match.");
			const change = new Set(created.noSendChange);
			const outputs = transaction.outputs.flatMap((output, index) => {
				if (change.has(`${txid}.${index}`)) return [];
				if (output.satoshis === undefined)
					throw new Error("A prepared output is missing its amount.");
				return [
					{
						lockingScript: output.lockingScript.toHex(),
						satoshis: output.satoshis,
						outputDescription: "Pay token index",
					},
				];
			});
			if (
				paymentOutputs(outputs).join() !==
				paymentOutputs(fresh.quote.outputs).join()
			) {
				throw new Error(
					"The prepared transaction outputs do not match the indexing quote.",
				);
			}
			const fee = transaction.getFee();
			const totalDebit = outputs.reduce(
				(total, output) => total + output.satoshis,
				fee,
			);
			if (fee < 0 || !Number.isSafeInteger(totalDebit)) {
				throw new Error("The prepared indexing payment has an invalid fee.");
			}
			writePayment(storage, key, account, { ...payment, filing });
			await checkPayer();
			approved = await approve({ ...fresh.quote, outputs, fee, totalDebit });
			if (approved) {
				try {
					await store.put({ ...record, indexingPayment: payment });
					audited = true;
				} catch (cause) {
					throw new Error(
						"Couldn't save the indexing payment. Nothing was paid.",
						{ cause },
					);
				}
				await checkPayer();
				if (!matchesQuote(fresh.quote, await readIndexingCost(ctx, token)))
					throw new Error(changedQuote);
				await checkPayer();
				writePayment(storage, key, account, {
					...payment,
					filing: { ...filing, approved: true, outputs },
				});
			}
		} catch (cause) {
			try {
				await releasePrepared(ctx, txid);
				if (audited) {
					await finishFailedPayment(
						store,
						record,
						payment,
						abortedBeforeBroadcast,
					);
				}
				writePayment(storage, key, account);
			} catch (cleanup) {
				throw new AggregateError(
					[cause, cleanup],
					cleanup instanceof Error ? cleanup.message : String(cleanup),
					{
						cause: cleanup instanceof Error ? cleanup.cause : cleanup,
					},
				);
			}
			throw cause;
		}
		if (!approved) {
			await releasePrepared(ctx, txid);
			writePayment(storage, key, account);
			return null;
		}

		await broadcastPrepared(ctx, txid);
		const unfiled: SavedPayment = {
			...payment,
			status: "unfiled",
			filing: { ...filing, approved: true },
		};
		saveBroadcastCheckpoint(storage, key, unfiled);
		return filePayment(ctx, storage, key, unfiled, (indexingPayment) =>
			store.put({ ...record, indexingPayment }),
		);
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
