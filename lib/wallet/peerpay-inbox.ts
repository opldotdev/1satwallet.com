import {
	MessageBoxClient,
	type PeerMessage,
	STANDARD_PAYMENT_MESSAGEBOX,
} from "@bsv/message-box-client";
import {
	Beef,
	P2PKH,
	PublicKey,
	Transaction,
	toBRC100PortableByteArray,
	Validation,
	type WalletInterface,
} from "@bsv/sdk";
import type { Chain } from "@/lib/chain-endpoints";
import { reportDiagnostic } from "@/lib/runtime-diagnostics";
import {
	type InboxSyncOutcome,
	type IncomingPaymentUpdate,
	saveInboxSync,
} from "@/lib/wallet/incoming-payments";

/**
 * PeerPay receiving. A PeerPay sender (`PeerPayClient.sendPayment`, the iOS
 * app's Send) leaves a BRC-29 payment token in the recipient's
 * `payment_inbox`. The same box also carries paymail messages, which
 * `@1sat/actions` `syncMessages` takes on each box; this takes only the
 * PeerPay tokens, on every messagebox the account's handles resolve to
 * (`accountMessageboxes`), own box first, as iOS `IncomingPaymentsService`
 * lists them. An account with no handle has no box to read.
 */

/**
 * One listing window: TS `PeerPayClient` bounds (pages of 100, at most 1000
 * messages). A box is read window after window by offset, so messages that
 * are never acknowledged (paymail, unreadable tokens) can't hide later
 * payments. `maxPages` only guards one window against a server that never
 * ends: in message-box-client the limit stops the read at the top of the next
 * page, so `maxPages` must exceed the pages the limit needs (11) or a full
 * window throws instead. 1000 is also message-box-client's cap on the IDs one
 * acknowledgement may carry.
 */
const WINDOW = 1000;
export const PEERPAY_LISTING = {
	limit: WINDOW,
	pageSize: 100,
	maxPages: 100,
} as const;
/** Windows read from one box per sync at most, against a box that never ends. */
export const MAX_WINDOWS = 10;

/** `Brc29RemittanceModule` `boundedDerivation`: a key ID must fit the wallet. */
const MAX_DERIVATION_LENGTH = 399;

/** What `PeerPayClient` derives the payment key under. */
const PEERPAY_PROTOCOL: [2, string] = [2, "3241645161d8"];

/** Short reasons the list shows. Full detail goes to the logs. */
export const UNREADABLE_REASON = {
	instructions: "The payment's key instructions are malformed.",
	transaction: "The payment's transaction can't be read.",
	amount: "The amount doesn't match the transaction.",
	recipient: "The payment isn't addressed to this wallet.",
	refused: "The wallet refused this payment's transaction.",
	remittance: "The wallet found the payment isn't locked to its key.",
} as const;
export const RETRY_REASON = {
	key: "The wallet couldn't derive this payment's key. It will be retried.",
	wallet: "The wallet couldn't take this payment. It will be retried.",
} as const;

export interface PeerPayToken {
	derivationPrefix: string;
	derivationSuffix: string;
	transaction: number[];
	amount: number;
	outputIndex: number;
}

export interface InboxPayment {
	messageId: string;
	host: string;
	sender: string;
	/** Null when the server gave no time: the record keeps its first-seen time. */
	createdAt: string | null;
	/** The delivery fee the message carried failed to internalize. */
	deliveryFeeFailed: boolean;
	token: PeerPayToken;
}

export interface InboxClient {
	listMessages(args: {
		messageBox: string;
		host: string;
		offset: number;
		limit: number;
		pageSize: number;
		maxPages: number;
	}): Promise<PeerMessage[]>;
	acknowledgeMessage(args: {
		messageIds: string[];
		host: string;
	}): Promise<unknown>;
}

export type InboxWallet = Pick<
	WalletInterface,
	"getPublicKey" | "internalizeAction"
>;

export interface PeerPayInboxDeps {
	/** The account's messageboxes, own box first. */
	hosts: string[];
	clientFor: (host: string) => InboxClient;
	wallet: InboxWallet;
	record: (outcome: InboxSyncOutcome) => ReadonlySet<string>;
	/** The account synced; it scopes what is logged only once. */
	account: { chain: Chain; identityKey: string };
	now?: () => number;
}

export interface PeerPayInboxResult {
	processed: number;
	/** Payments the wallet could not take, boxes not read, acknowledgements refused. */
	failed: number;
	/** Unacknowledged PeerPay messages, which paymail also counts as failures. */
	leftByHost: ReadonlyMap<string, number>;
	/** Boxes that could not be read this time. */
	unreachableHosts: string[];
	/** The payments this run took into the wallet. */
	received: { key: string; sender: string; satoshis: number }[];
}

const isRecord = (value: unknown): value is Record<string, unknown> =>
	value !== null && typeof value === "object" && !Array.isArray(value);

const isIdentityKey = (value: unknown): value is string => {
	if (typeof value !== "string" || !/^0[23][0-9a-f]{64}$/.test(value)) {
		return false;
	}
	try {
		return PublicKey.fromString(value).toString() === value;
	} catch {
		return false;
	}
};

/**
 * Reads a listed message as a PeerPay token, as TS `paymentFromMessage` does.
 * Anything else (a paymail message, a malformed body) is null and is left in
 * the box untouched.
 */
export function peerPayPaymentOf(
	message: PeerMessage,
	host: string,
): InboxPayment | null {
	let body: unknown = message.body;
	if (typeof body === "string") {
		try {
			body = JSON.parse(body);
		} catch {
			return null;
		}
	}
	if (!isRecord(body)) return null;
	if (body.sender != null && body.sender !== message.sender) return null;
	const instructions = body.customInstructions;
	if (
		!isRecord(instructions) ||
		typeof instructions.derivationPrefix !== "string" ||
		typeof instructions.derivationSuffix !== "string"
	) {
		return null;
	}
	const transaction = toBRC100PortableByteArray(body.transaction as number[]);
	const amount = body.amount;
	const outputIndex = body.outputIndex ?? 0;
	if (
		!transaction?.length ||
		typeof amount !== "number" ||
		!Number.isSafeInteger(amount) ||
		amount <= 0 ||
		typeof outputIndex !== "number" ||
		!Number.isSafeInteger(outputIndex) ||
		outputIndex < 0 ||
		typeof message.messageId !== "string" ||
		message.messageId.length === 0 ||
		!isIdentityKey(message.sender)
	) {
		return null;
	}
	return {
		messageId: message.messageId,
		host,
		sender: message.sender,
		createdAt:
			typeof message.created_at === "string" && message.created_at
				? message.created_at
				: null,
		deliveryFeeFailed: message.paymentOutcome === "failed",
		token: {
			derivationPrefix: instructions.derivationPrefix,
			derivationSuffix: instructions.derivationSuffix,
			transaction,
			amount,
			outputIndex,
		},
	};
}

/** The token's transaction: the Atomic BEEF subject, else the last BEEF transaction. */
function subjectTxid(bytes: number[]): string | null {
	try {
		const beef = Beef.fromBinary(bytes);
		if (beef.atomicTxid) return beef.atomicTxid;
		const last = beef.txs.at(-1);
		return last?.tx ? last.tx.id("hex") : (last?.txid ?? null);
	} catch {
		return null;
	}
}

/**
 * What makes two listed messages the same payment (iOS `paymentKey`): the paid
 * output from the same sender, else the message itself. Another sender's
 * message naming the same output never hides it.
 */
export function paymentKeyOf(payment: InboxPayment): string {
	const txid = subjectTxid(payment.token.transaction);
	return txid
		? `tx:${txid}:${payment.token.outputIndex}:${payment.sender}`
		: `msg:${payment.messageId}:${payment.host}:${payment.sender}`;
}

function logFailure(
	operation: string,
	detail: Record<string, unknown>,
	error: unknown,
): void {
	reportDiagnostic({
		category: "action",
		code: "action.failed",
		operation: `wallet.peerpay.${operation}`,
		recoverable: true,
	});
	console.error(`[peerpay] ${operation} failed`, { ...detail, error });
}

const paymentDetail = (payment: InboxPayment) => ({
	host: payment.host,
	messageId: payment.messageId,
	sender: payment.sender,
	satoshis: payment.token.amount,
});

type Inspection =
	| { ok: true; prefix: string; suffix: string; script: string }
	| { ok: false; reason: string; error: unknown };

/**
 * The checks that need no wallet, as `Brc29RemittanceModule` makes them:
 * base64 derivation fields (`validateBase64String`), an Atomic BEEF that
 * parses, and an output at the index paying the claimed amount.
 */
function inspectToken(payment: InboxPayment): Inspection {
	const { token } = payment;
	let prefix: string;
	let suffix: string;
	try {
		prefix = Validation.validateBase64String(
			token.derivationPrefix,
			"derivationPrefix",
		);
		suffix = Validation.validateBase64String(
			token.derivationSuffix,
			"derivationSuffix",
		);
	} catch (error) {
		return { ok: false, reason: UNREADABLE_REASON.instructions, error };
	}
	for (const value of [prefix, suffix]) {
		if (value.length > MAX_DERIVATION_LENGTH || /\s/.test(value)) {
			return {
				ok: false,
				reason: UNREADABLE_REASON.instructions,
				error: new Error(
					`Derivation value of ${value.length} characters is over ${MAX_DERIVATION_LENGTH} or has whitespace`,
				),
			};
		}
	}
	let tx: Transaction;
	try {
		tx = Transaction.fromAtomicBEEF(token.transaction);
	} catch (error) {
		return { ok: false, reason: UNREADABLE_REASON.transaction, error };
	}
	const output = tx.outputs[token.outputIndex];
	if (!output) {
		return {
			ok: false,
			reason: UNREADABLE_REASON.transaction,
			error: new Error(`No output ${token.outputIndex} in ${tx.id("hex")}`),
		};
	}
	if (output.satoshis !== token.amount) {
		return {
			ok: false,
			reason: UNREADABLE_REASON.amount,
			error: new Error(
				`Output pays ${output.satoshis}, token claims ${token.amount}`,
			),
		};
	}
	return { ok: true, prefix, suffix, script: output.lockingScript.toHex() };
}

type Settlement =
	| { status: "received"; payment: InboxPayment }
	| {
			status: "failed" | "unreadable";
			payment: InboxPayment;
			reason: string;
	  };

/**
 * Things already logged for an account, so a message that waits in its box is
 * logged once, not every sync. Capped: past the cap the oldest is forgotten.
 */
const loggedOnce = new Set<string>();
const LOGGED_ONCE_CAP = 500;

/** Whether `key` is new; remembers it either way. */
function firstTime(key: string): boolean {
	if (loggedOnce.has(key)) return false;
	if (loggedOnce.size >= LOGGED_ONCE_CAP) {
		const oldest = loggedOnce.values().next();
		if (!oldest.done) loggedOnce.delete(oldest.value);
	}
	loggedOnce.add(key);
	return true;
}

function logUnreadableOnce(key: string, detail: Record<string, unknown>) {
	if (!firstTime(`unreadable:${key}`)) return;
	console.warn("[peerpay] payment can't be accepted; left in the box", {
		key,
		...detail,
	});
}

/**
 * The short reason when `internalizeAction` refused the payment for good,
 * else null (retryable). Judged by the error's shape so the SDK's and
 * wallet-toolbox's classes (local or rehydrated from remote storage) both
 * match:
 * - `WERR_INVALID_PARAMETER` on `paymentRemittance`: the output is not the
 *   wallet's BRC-29 script.
 * - `WERR_INVALID_PARAMETER` on `tx` only when the wallet already holds the
 *   transaction in a status such as failed ("has invalid status"). "valid
 *   AtomicBEEF" is also what the toolbox throws when `Beef.verify` against
 *   the chain tracker returns false, which a tracker that is down or behind
 *   does too, so it stays retryable, as does "undergoing active changes".
 * - `WERR_REVIEW_ACTIONS` whose results include `doubleSpend` or `invalidTx`.
 */
export function permanentRefusalOf(error: unknown): string | null {
	if (error === null || typeof error !== "object") return null;
	const e = error as {
		name?: unknown;
		code?: unknown;
		parameter?: unknown;
		message?: unknown;
		reviewActionResults?: unknown;
	};
	if (e.name === "WERR_INVALID_PARAMETER" || e.code === 6) {
		if (e.parameter === "paymentRemittance") {
			return UNREADABLE_REASON.remittance;
		}
		if (
			e.parameter === "tx" &&
			typeof e.message === "string" &&
			/has invalid status/.test(e.message)
		) {
			return UNREADABLE_REASON.refused;
		}
		return null;
	}
	if (
		(e.name === "WERR_REVIEW_ACTIONS" || e.code === 5) &&
		Array.isArray(e.reviewActionResults) &&
		e.reviewActionResults.some(
			(r: { status?: unknown } | null) =>
				r?.status === "doubleSpend" || r?.status === "invalidTx",
		)
	) {
		return UNREADABLE_REASON.refused;
	}
	return null;
}

/**
 * Takes one payment from the copies of it that were listed: the first copy
 * that passes the local checks and pays this wallet's derived key is
 * internalized. Only the key lookup or `internalizeAction` failing is a
 * retryable failure; a payment no copy of which passes is unreadable.
 */
async function settle(
	key: string,
	copies: InboxPayment[],
	wallet: InboxWallet,
): Promise<Settlement> {
	let unreadable: { payment: InboxPayment; reason: string } | null = null;
	const problems: { messageId: string; host: string; error: unknown }[] = [];
	for (const payment of copies) {
		const inspected = inspectToken(payment);
		if (!inspected.ok) {
			unreadable ??= { payment, reason: inspected.reason };
			problems.push({ ...paymentDetail(payment), error: inspected.error });
			continue;
		}
		let expected: string;
		try {
			const { publicKey } = await wallet.getPublicKey({
				protocolID: PEERPAY_PROTOCOL,
				keyID: `${inspected.prefix} ${inspected.suffix}`,
				counterparty: payment.sender,
				forSelf: true,
			});
			expected = new P2PKH()
				.lock(PublicKey.fromString(publicKey).toHash())
				.toHex();
		} catch (error) {
			logFailure("derive-key", paymentDetail(payment), error);
			return { status: "failed", payment, reason: RETRY_REASON.key };
		}
		if (expected !== inspected.script) {
			unreadable ??= { payment, reason: UNREADABLE_REASON.recipient };
			problems.push({
				...paymentDetail(payment),
				error: new Error("Output script is not this wallet's derived P2PKH"),
			});
			continue;
		}
		try {
			// The request `PeerPayClient.acceptPayment` sends through its
			// BRC-29 settlement module.
			const result = await wallet.internalizeAction({
				tx: payment.token.transaction,
				outputs: [
					{
						outputIndex: payment.token.outputIndex,
						protocol: "wallet payment",
						paymentRemittance: {
							derivationPrefix: inspected.prefix,
							derivationSuffix: inspected.suffix,
							senderIdentityKey: payment.sender,
						},
					},
				],
				labels: ["peerpay"],
				description: "BRC-29 payment received",
			});
			if (result?.accepted !== true) {
				throw new Error("internalizeAction did not accept the payment");
			}
		} catch (error) {
			const refusal = permanentRefusalOf(error);
			if (refusal) {
				logUnreadableOnce(key, { ...paymentDetail(payment), error });
				return { status: "unreadable", payment, reason: refusal };
			}
			logFailure("internalize", paymentDetail(payment), error);
			return { status: "failed", payment, reason: RETRY_REASON.wallet };
		}
		return { status: "received", payment };
	}
	const first = unreadable ?? { payment: copies[0], reason: "" };
	logUnreadableOnce(key, { reason: first.reason, copies: problems });
	return { status: "unreadable", ...first };
}

/**
 * Reads a whole box, window after window, up to `MAX_WINDOWS`. The box ends at
 * an empty window or one that adds nothing new: a short window is not the end,
 * since the client drops a message repeated when the box shifts mid-read, and a
 * server that ignores `offset` repeats the same window. A message listed twice
 * is kept once; one shifted past a window is read next sync.
 */
async function listBox(client: InboxClient, host: string) {
	const messages = new Map<string, PeerMessage>();
	for (let index = 0; index < MAX_WINDOWS; index += 1) {
		const page = await client.listMessages({
			messageBox: STANDARD_PAYMENT_MESSAGEBOX,
			host,
			offset: index * WINDOW,
			...PEERPAY_LISTING,
		});
		let added = 0;
		for (const m of page) {
			if (messages.has(m.messageId)) continue;
			messages.set(m.messageId, m);
			added += 1;
		}
		if (page.length === 0 || added === 0) return [...messages.values()];
	}
	reportDiagnostic({
		category: "action",
		code: "action.failed",
		operation: "wallet.peerpay.list-bound",
		recoverable: true,
	});
	console.error(
		`[peerpay] ${host} still has messages after ${MAX_WINDOWS} windows; the rest are not read this sync`,
		{
			host,
			windows: MAX_WINDOWS,
			windowSize: WINDOW,
			messagesRead: messages.size,
		},
	);
	return [...messages.values()];
}

/**
 * Lists every box, takes each PeerPay payment into the wallet, and
 * acknowledges it on the box it came from, with its copies on the other boxes.
 * A payment not taken is acknowledged nowhere: a failed one is retried next
 * sync, an unreadable one stays in the box. Wallet storage is the source of
 * truth, so every listed payment is internalized; one the wallet already
 * holds merges. Never throws: every failure is logged and counted.
 */
export async function syncPeerPayInbox(
	deps: PeerPayInboxDeps,
): Promise<PeerPayInboxResult> {
	const now = deps.now ?? Date.now;
	const account = `${deps.account.chain}:${deps.account.identityKey}`;
	const clients = new Map<string, InboxClient>();
	let processed = 0;
	let failed = 0;

	const listings = await Promise.allSettled(
		deps.hosts.map(async (host) => {
			// Inside the try: a client that can't be built is an unreadable box.
			const client = deps.clientFor(host);
			clients.set(host, client);
			const messages = await listBox(client, host);
			return messages.flatMap((m) => peerPayPaymentOf(m, host) ?? []);
		}),
	);

	// Group copies of one payment in host order, own box first.
	const groups = new Map<string, InboxPayment[]>();
	const listedHosts: string[] = [];
	const unreachableHosts: string[] = [];
	const leftByHost = new Map<string, number>();
	listings.forEach((listing, index) => {
		const host = deps.hosts[index];
		if (listing.status === "rejected") {
			logFailure("list", { host }, listing.reason);
			unreachableHosts.push(host);
			failed += 1;
			return;
		}
		listedHosts.push(host);
		if (listing.value.length) leftByHost.set(host, listing.value.length);
		for (const payment of listing.value) {
			const key = paymentKeyOf(payment);
			groups.set(key, [...(groups.get(key) ?? []), payment]);
		}
	});

	const acks = new Map<string, string[]>();
	const updates: IncomingPaymentUpdate[] = [];
	const accepted: PeerPayInboxResult["received"] = [];
	for (const [key, copies] of groups) {
		const settled = await settle(`${account}:${key}`, copies, deps.wallet);
		const { payment } = settled;
		updates.push({
			key,
			messageId: payment.messageId,
			host: payment.host,
			sender: payment.sender,
			satoshis: payment.token.amount,
			createdAt: payment.createdAt,
			status: settled.status,
			reason: settled.status === "received" ? null : settled.reason,
			updatedAt: now(),
		});
		if (settled.status === "failed") failed += 1;
		if (settled.status !== "received") continue;
		processed += 1;
		accepted.push({
			key,
			sender: payment.sender,
			satoshis: payment.token.amount,
		});
		for (const copy of copies) {
			if (copy.deliveryFeeFailed) {
				// The fee attached to the message is still owed: listing it again
				// retries the fee; the payment itself merges. Logged once a message.
				if (
					firstTime(`${account}:delivery-fee:${copy.host}:${copy.messageId}`)
				) {
					logFailure(
						"delivery-fee",
						paymentDetail(copy),
						new Error(
							"The message's delivery fee failed to internalize; left unacknowledged so it is retried",
						),
					);
				}
				continue;
			}
			acks.set(copy.host, [...(acks.get(copy.host) ?? []), copy.messageId]);
		}
	}

	// Persist received transitions before network acknowledgment can stall.
	let received: PeerPayInboxResult["received"] = [];
	try {
		const newKeys = deps.record({
			updates,
			listedHosts,
			listedKeys: new Set(groups.keys()),
			unreachableHosts,
		});
		received = accepted.filter(({ key }) => newKeys.has(key));
	} catch (error) {
		logFailure("record", { count: updates.length }, error);
		// Keep the server copies until the receipt and its pending alert are saved.
		acks.clear();
		failed += 1;
	}

	for (const [host, ids] of acks) {
		// message-box-client takes at most `WINDOW` IDs per acknowledgement.
		for (let start = 0; start < ids.length; start += WINDOW) {
			const messageIds = ids.slice(start, start + WINDOW);
			try {
				const client = clients.get(host);
				if (!client) throw new Error(`no message box client for ${host}`);
				await client.acknowledgeMessage({ messageIds, host });
				const remaining = (leftByHost.get(host) ?? 0) - messageIds.length;
				if (remaining > 0) leftByHost.set(host, remaining);
				else leftByHost.delete(host);
			} catch (error) {
				// In the wallet already: the next sync merges it and acknowledges again.
				logFailure("acknowledge", { host, messageIds }, error);
				failed += 1;
			}
		}
	}

	return {
		processed,
		failed,
		leftByHost,
		unreachableHosts,
		received,
	};
}

export const networkPresetOf = (chain: Chain) =>
	chain === "test" ? ("testnet" as const) : ("mainnet" as const);

export function messageBoxClientFor(
	wallet: WalletInterface,
	chain: Chain,
	host: string,
): MessageBoxClient {
	return new MessageBoxClient({
		walletClient: wallet,
		host,
		networkPreset: networkPresetOf(chain),
	});
}

/**
 * The PeerPay inbox sync for one account, on its messageboxes (own first).
 * With none (no handle) there is nothing to read and nothing is recorded.
 */
export async function syncAccountPeerPayInbox(
	wallet: WalletInterface,
	chain: Chain,
	identityKey: string,
	hosts: readonly string[],
): Promise<PeerPayInboxResult> {
	if (hosts.length === 0) {
		return {
			processed: 0,
			failed: 0,
			leftByHost: new Map(),
			unreachableHosts: [],
			received: [],
		};
	}
	return syncPeerPayInbox({
		hosts: [...hosts],
		clientFor: (host) => messageBoxClientFor(wallet, chain, host),
		wallet,
		record: (outcome) => saveInboxSync({ chain, identityKey }, outcome),
		account: { chain, identityKey },
	});
}

/** A MessageBox URL's host name, as settings show it. */
export function messageboxHostName(url: string): string {
	try {
		return new URL(url).host;
	} catch {
		return url;
	}
}
