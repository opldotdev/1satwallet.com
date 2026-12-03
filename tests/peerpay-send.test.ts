import assert from "node:assert/strict";
import { afterEach, beforeEach, describe, it } from "node:test";
import { LockingScript, Transaction } from "@bsv/sdk";
import {
	advertisedMessagebox,
	PEERPAY_STORAGE_UNAVAILABLE,
	type PeerPayOutbox,
	PeerPayOutboxReadError,
	type PeerPayPaymentToken,
	peerPayOutbox,
	peerPayOutboxBackupKey,
	peerPayOutboxKey,
	RECIPIENT_MESSAGEBOX_MESSAGE,
	RecipientMessageboxError,
	retryPeerPayDelivery,
	runPeerPaySend,
} from "@/lib/wallet/peerpay-send";

const quiet = { error: console.error };
const logged: unknown[][] = [];
beforeEach(() => {
	logged.length = 0;
	console.error = (...args: unknown[]) => {
		logged.push(args);
	};
});
afterEach(() => {
	console.error = quiet.error;
});
/** This module's own log lines (diagnostics may log beside them). */
const ownLogs = () =>
	logged.filter((args) =>
		/^\[wallet\.|^\[peerpay-send\]/.test(String(args[0])),
	);

function memoryStorage() {
	const map = new Map<string, string>();
	return {
		map,
		getItem: (k: string) => map.get(k) ?? null,
		setItem: (k: string, v: string) => {
			map.set(k, v);
		},
	};
}

/** An input-less transaction as Atomic BEEF, standing in for a built payment. */
function token(satoshis = 1500): { token: PeerPayPaymentToken; txid: string } {
	const tx = new Transaction();
	tx.addOutput({ lockingScript: new LockingScript([]), satoshis });
	return {
		txid: tx.id("hex"),
		token: {
			customInstructions: {
				derivationPrefix: "cA==",
				derivationSuffix: "cw==",
			},
			transaction: tx.toAtomicBEEF(),
			amount: satoshis,
		},
	};
}

const RECIPIENT = `02${"ab".repeat(32)}`;
/** The MessageBox the recipient advertises. */
const THEIR_BOX = "https://box.recipient.example";
const advertised = async () => THEIR_BOX;
const now = () => new Date("2026-11-20T10:00:00Z");

describe("PeerPay outbox", () => {
	it("keeps entries per chain and identity, newest first", () => {
		const storage = memoryStorage();
		const box = peerPayOutbox(storage, "main", "me");
		const a = token(1);
		const b = token(2);
		box.put({
			txid: a.txid,
			recipient: RECIPIENT,
			satoshis: 1,
			token: a.token,
			createdAt: "2026-11-19T00:00:00.000Z",
		});
		box.put({
			txid: b.txid,
			recipient: RECIPIENT,
			satoshis: 2,
			token: b.token,
			createdAt: "2026-11-20T00:00:00.000Z",
		});
		assert.deepEqual(
			box.list().map((e) => e.satoshis),
			[2, 1],
		);
		assert.equal(peerPayOutbox(storage, "test", "me").list().length, 0);
		box.remove(a.txid);
		assert.deepEqual(
			box.list().map((e) => e.txid),
			[b.txid],
		);
	});

	it("reports an unreadable value, and backs it up before overwriting it", () => {
		const storage = memoryStorage();
		const key = peerPayOutboxKey("main", "me");
		storage.setItem(key, "{not json");
		const at = new Date("2026-11-20T09:00:00Z");
		const box = peerPayOutbox(storage, "main", "me", () => at);
		assert.throws(() => box.list(), PeerPayOutboxReadError);
		const a = token(1);
		box.put({
			txid: a.txid,
			recipient: RECIPIENT,
			satoshis: 1,
			token: a.token,
			createdAt: "2026-11-20T00:00:00.000Z",
		});
		assert.equal(
			storage.map.get(peerPayOutboxBackupKey("main", "me", at)),
			"{not json",
		);
		assert.deepEqual(
			box.list().map((e) => e.txid),
			[a.txid],
		);
	});

	it("backs up a list holding entries it doesn't know before dropping them", () => {
		const storage = memoryStorage();
		const raw = JSON.stringify([{ txid: "future", kind: "v2" }]);
		storage.setItem(peerPayOutboxKey("main", "me"), raw);
		const at = new Date("2026-11-20T09:00:00Z");
		const box = peerPayOutbox(storage, "main", "me", () => at);
		assert.deepEqual(box.list(), []);
		box.remove("nothing");
		assert.equal(
			storage.map.get(peerPayOutboxBackupKey("main", "me", at)),
			raw,
		);
	});
});

describe("runPeerPaySend", () => {
	it("builds, keeps the token, delivers it, then forgets it", async () => {
		const storage = memoryStorage();
		const outbox = peerPayOutbox(storage, "main", "me");
		const built = token();
		const seenInOutbox: number[] = [];
		const delivered: [string, PeerPayPaymentToken][] = [];
		const outcome = await runPeerPaySend(
			{ recipient: RECIPIENT, satoshis: 1500 },
			{
				recipientHost: advertised,
				createToken: async (recipient, satoshis, host) => {
					assert.equal(recipient, RECIPIENT);
					assert.equal(satoshis, 1500);
					assert.equal(host, THEIR_BOX);
					return built.token;
				},
				deliver: async (recipient, t, host) => {
					assert.equal(host, THEIR_BOX);
					seenInOutbox.push(outbox.list().length);
					delivered.push([recipient, t]);
				},
				outbox,
				now,
			},
		);
		assert.deepEqual(seenInOutbox, [1]);
		assert.deepEqual(delivered, [[RECIPIENT, built.token]]);
		assert.equal(outcome.kind, "sent");
		assert.equal((outcome as { txid: string }).txid, built.txid);
		assert.deepEqual(outbox.list(), []);
	});

	it("keeps a payment whose delivery failed, and a retry sends the same token", async () => {
		const storage = memoryStorage();
		const outbox: PeerPayOutbox = peerPayOutbox(storage, "main", "me");
		const built = token();
		const outcome = await runPeerPaySend(
			{ recipient: RECIPIENT, satoshis: 1500 },
			{
				recipientHost: advertised,
				createToken: async () => built.token,
				deliver: async () => {
					throw new Error("502 Bad Gateway");
				},
				outbox,
				now,
			},
		);
		assert.equal(outcome.kind, "undelivered");
		assert.match(outcome.message, /Retry delivery/);
		assert.equal(ownLogs().length, 1);
		const [kept] = outbox.list();
		assert.equal(kept.txid, built.txid);
		assert.equal(kept.createdAt, "2026-11-20T10:00:00.000Z");

		const failed = await retryPeerPayDelivery(kept, {
			recipientHost: advertised,
			deliver: async () => {
				throw new Error("still down");
			},
			outbox,
		});
		assert.equal(failed.ok, false);
		assert.equal(outbox.list().length, 1);

		const sent: PeerPayPaymentToken[] = [];
		const retried = await retryPeerPayDelivery(kept, {
			recipientHost: advertised,
			deliver: async (_r, t) => {
				sent.push(t);
			},
			outbox,
		});
		assert.deepEqual(retried, { ok: true });
		assert.deepEqual(sent, [built.token]);
		assert.deepEqual(outbox.list(), []);
	});

	it("reports a build that failed as nothing sent", async () => {
		const outbox = peerPayOutbox(memoryStorage(), "main", "me");
		let delivered = false;
		const outcome = await runPeerPaySend(
			{ recipient: RECIPIENT, satoshis: 1 },
			{
				recipientHost: advertised,
				createToken: async () => {
					throw new Error("WERR_INSUFFICIENT_FUNDS: Insufficient funds");
				},
				deliver: async () => {
					delivered = true;
				},
				outbox,
			},
		);
		assert.deepEqual(outcome, {
			kind: "failed",
			message:
				"The wallet does not have enough spendable BSV for this amount and its fee.",
		});
		assert.equal(delivered, false);
		assert.deepEqual(outbox.list(), []);
	});

	const failingStorage = (failAfter: number) => {
		const storage = memoryStorage();
		let writes = 0;
		return {
			...storage,
			setItem: (k: string, v: string) => {
				writes += 1;
				if (writes > failAfter) throw new Error("QuotaExceededError");
				storage.setItem(k, v);
			},
		};
	};

	it("builds nothing when storage won't take a write", async () => {
		let built = false;
		const outcome = await runPeerPaySend(
			{ recipient: RECIPIENT, satoshis: 1 },
			{
				recipientHost: advertised,
				createToken: async () => {
					built = true;
					return token().token;
				},
				deliver: async () => {},
				outbox: peerPayOutbox(failingStorage(0), "main", "me"),
			},
		);
		assert.deepEqual(outcome, {
			kind: "failed",
			message: PEERPAY_STORAGE_UNAVAILABLE,
		});
		assert.equal(built, false);
	});

	it("retries in the page when the payment couldn't be saved, and says so if it still fails", async () => {
		const built = token();
		let tries = 0;
		const unsaved = await runPeerPaySend(
			{ recipient: RECIPIENT, satoshis: 1500 },
			{
				recipientHost: advertised,
				createToken: async () => built.token,
				deliver: async () => {
					tries += 1;
					throw new Error("502");
				},
				// The probe's write works; the save after the build doesn't.
				outbox: peerPayOutbox(failingStorage(1), "main", "me"),
				sleep: async () => {},
			},
		);
		assert.equal(tries, 3);
		assert.equal(unsaved.kind, "unsaved");
		assert.doesNotMatch(unsaved.message, /Retry delivery/);
		assert.match(unsaved.message, new RegExp(built.txid));
		// Only the txid is logged, never the token.
		assert.ok(
			ownLogs().every((args) => !JSON.stringify(args).includes("cA==")),
		);

		let attempt = 0;
		const sent = await runPeerPaySend(
			{ recipient: RECIPIENT, satoshis: 1500 },
			{
				recipientHost: advertised,
				createToken: async () => built.token,
				deliver: async () => {
					attempt += 1;
					if (attempt < 2) throw new Error("502");
				},
				outbox: peerPayOutbox(failingStorage(1), "main", "me"),
				sleep: async () => {},
			},
		);
		assert.equal(sent.kind, "sent");
	});

	it("takes the server's duplicate-message answer to a resend as delivered", async () => {
		const storage = memoryStorage();
		const outbox = peerPayOutbox(storage, "main", "me");
		const built = token();
		outbox.put({
			txid: built.txid,
			recipient: RECIPIENT,
			satoshis: 1500,
			token: built.token,
			createdAt: "2026-11-20T00:00:00.000Z",
		});
		const [kept] = outbox.list();
		const result = await retryPeerPayDelivery(kept, {
			recipientHost: advertised,
			deliver: async () => {
				throw new Error(
					"Message Box send failed with HTTP 409 (ERR_DUPLICATE_MESSAGE).",
				);
			},
			outbox,
		});
		assert.deepEqual(result, { ok: true });
		assert.deepEqual(outbox.list(), []);
	});
});

describe("PeerPay to an identity key goes only where the recipient advertises", () => {
	it("builds nothing and says so when the recipient advertises no messagebox", async () => {
		const outbox = peerPayOutbox(memoryStorage(), "main", "me");
		let built = false;
		let delivered = false;
		const outcome = await runPeerPaySend(
			{ recipient: RECIPIENT, satoshis: 1500 },
			{
				recipientHost: async () => {
					throw new RecipientMessageboxError("none");
				},
				createToken: async () => {
					built = true;
					return token().token;
				},
				deliver: async () => {
					delivered = true;
				},
				outbox,
			},
		);
		assert.deepEqual(outcome, {
			kind: "failed",
			message: RECIPIENT_MESSAGEBOX_MESSAGE.none,
		});
		assert.equal(
			outcome.message,
			"This recipient hasn't set up a messagebox. Nothing was sent.",
		);
		assert.equal(built, false);
		assert.equal(delivered, false);
		assert.deepEqual(outbox.list(), []);
		// Logged in full, with the reason leading the line.
		assert.equal(ownLogs().length, 1);
		assert.match(String(ownLogs()[0][0]), /recipient-host/);
	});

	it("finds a single canonical advertised box even when listed twice", async () => {
		const host = await advertisedMessagebox(RECIPIENT, async (key) => {
			assert.equal(key, RECIPIENT);
			return [{ host: THEIR_BOX }, { host: `${THEIR_BOX}/` }];
		});
		assert.equal(host, THEIR_BOX);
	});

	it("rejects conflicting advertisements before building, with the old box first", async () => {
		const outbox = peerPayOutbox(memoryStorage(), "test", "me");
		const fail = async () => {
			throw new Error("must not build or deliver an ambiguous payment");
		};
		const result = await runPeerPaySend(
			{ recipient: RECIPIENT, satoshis: 1500 },
			{
				outbox,
				now,
				recipientHost: (recipient) =>
					advertisedMessagebox(recipient, async () => [
						{ host: "https://testnet.messagebox.1sat.app" },
						{ host: THEIR_BOX },
					]),
				createToken: fail,
				deliver: fail,
			},
		);
		assert.deepEqual(result, {
			kind: "failed",
			message: RECIPIENT_MESSAGEBOX_MESSAGE.ambiguous,
		});
		assert.deepEqual(outbox.list(), []);
	});

	it("distinguishes absence from an unverifiable advertisement", async () => {
		await assert.rejects(
			advertisedMessagebox(RECIPIENT, async () => []),
			{ kind: "none" },
		);
		await assert.rejects(
			advertisedMessagebox(RECIPIENT, async () => {
				throw new Error("ECONNRESET");
			}),
			{ kind: "unchecked" },
		);
		await assert.rejects(
			advertisedMessagebox(RECIPIENT, async () => [
				{ host: THEIR_BOX },
				{ host: `${THEIR_BOX}?invalid=1` },
			]),
			{ kind: "unchecked" },
		);
	});

	it("doesn't retry delivery when the recipient's messagebox can't be found", async () => {
		const outbox = peerPayOutbox(memoryStorage(), "main", "me");
		const built = token();
		outbox.put({
			txid: built.txid,
			recipient: RECIPIENT,
			satoshis: 1500,
			token: built.token,
			createdAt: "2026-11-20T00:00:00.000Z",
		});
		const [kept] = outbox.list();
		let delivered = false;
		const result = await retryPeerPayDelivery(kept, {
			recipientHost: async () => {
				throw new RecipientMessageboxError("none");
			},
			deliver: async () => {
				delivered = true;
			},
			outbox,
		});
		assert.equal(result.ok, false);
		assert.equal(delivered, false);
		assert.equal(outbox.list().length, 1);
	});
});
