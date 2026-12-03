import assert from "node:assert/strict";
import { after, afterEach, before, beforeEach, describe, it } from "node:test";
import type { OneSatContext } from "@1sat/actions";
import type { Bsv21OutputState } from "@1sat/types";
import { PrivateKey } from "@bsv/sdk";
import { GlobalRegistrator } from "@happy-dom/global-registrator";
import { IDBFactory } from "fake-indexeddb";
import { act, createElement, useState } from "react";
import type { Root } from "react-dom/client";
import type { SweepTokenIndexingProps } from "@/components/wallet/sweep/sweep-token-indexing";
import type { SweepIndexingPayment } from "@/lib/sweep-audit/record";
import { sweepAuditStore } from "@/lib/sweep-audit/store";
import type { ReturnedToken } from "@/lib/wallet/first-run-migration";
import {
	payTokenIndexing,
	quoteTokenIndexing,
	tokensNeedingIndex,
} from "@/lib/wallet/token-indexing";

const tokenId = `${"aa".repeat(32)}_0`;
const source = `${"bb".repeat(32)}.0`;
const cancelTxid = "cc".repeat(32);
const returnOutpoint = `${cancelTxid}.0`;
const txid = "dd".repeat(32);
const signedTx = [1, 2, 3];
const legacy = PrivateKey.fromHex("01").toPublicKey();
const identity = PrivateKey.fromHex("02").toPublicKey();
const key = `1sat-indexing-payment:main:${tokenId}`;
const audit = { kind: "migration", identityKey: identity.toString() } as const;

const output = (satoshis = 100_000, hash = "11") => ({
	satoshis,
	lockingScript: `76a914${hash.repeat(20)}88ac`,
	outputDescription: "Pay token index",
});
const balance = {
	tokenId,
	symbol: "TOK",
	isActive: true,
	outputs: [{ outpoint: source }],
};
const returned: ReturnedToken = {
	txid: cancelTxid,
	listing: {
		id: source,
		outpoint: source,
		basket: "ordinals",
		token: "bsv21",
		tokenId,
	},
};
const paymentInStorage = () =>
	JSON.parse(
		localStorage.getItem(key) ?? "null",
	) as SweepIndexingPayment | null;

function fixture(chain: OneSatContext["chain"] = "main", paymentTxid = txid) {
	const calls: Parameters<OneSatContext["wallet"]["createAction"]>[0][] = [];
	const checks: string[][] = [];
	const aborts: string[] = [];
	const filings: { token: string; tx: number[] }[] = [];
	const spends = new Map<string, string>();
	const states = new Map<string, Bsv21OutputState>([
		[source, "queued"],
		[returnOutpoint, "queued"],
	]);
	const f = {
		account: legacy.toString(),
		outputs: [output()],
		refused: false,
		filingFails: false,
		abortFailure: null as Error | null,
		broadcast: async () => ({
			sendWithResults: [{ txid: paymentTxid, status: "unproven" }],
		}),
		calls,
		checks,
		aborts,
		spends,
		states,
		quotes: 0,
		filings,
	};
	const context = {
		chain,
		wallet: {
			getPublicKey: async () => ({ publicKey: f.account }),
			createAction: async (args: (typeof calls)[number]) => {
				calls.push(args);
				if (args.options?.sendWith) return f.broadcast();
				return { txid: paymentTxid, tx: Uint8Array.from(signedTx) };
			},
			abortAction: async ({ reference }: { reference: string }) => {
				aborts.push(reference);
				if (f.abortFailure) throw f.abortFailure;
				return { aborted: true };
			},
		},
		services: {
			bsv21: {
				getOutputStatus: async (_token: string, outpoints: string[]) => {
					checks.push(outpoints);
					return outpoints.map((outpoint) => ({
						outpoint,
						state: states.get(outpoint) ?? "unknown",
					}));
				},
				getFundingTemplate: async () => {
					f.quotes++;
					if (f.refused) throw new Error("Token is blacklisted");
					return { outputs: f.outputs };
				},
				submitFunding: async (token: string, tx: number[]) => {
					f.filings.push({ token, tx });
					if (f.filingFails) throw new Error("Index unavailable");
				},
			},
			txo: {
				getSpends: async (outpoints: string[]) =>
					outpoints.map((o) => spends.get(o) ?? null),
			},
		},
	} as unknown as OneSatContext;
	return { context, f };
}

let Panel: typeof import("@/components/wallet/sweep/sweep-token-indexing").SweepTokenIndexing;

function Host(props: Omit<SweepTokenIndexingProps, "onCheckAgain">) {
	const [scan, setScan] = useState(0);
	return createElement(Panel, {
		...props,
		key: scan,
		onCheckAgain: () => setScan((n) => n + 1),
	});
}

describe("sweep indexing payment decisions at createAction", () => {
	let createRoot: typeof import("react-dom/client").createRoot;
	let root: Root;
	let container: HTMLDivElement;
	let priorIndexedDB: PropertyDescriptor | undefined;
	let priorLocks: PropertyDescriptor | undefined;
	const locks = {
		request: (_name: string, callback: () => unknown) =>
			Promise.resolve().then(callback),
	};
	const reactGlobal = globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean };

	before(async () => {
		GlobalRegistrator.register({ url: "https://wallet.example" });
		priorIndexedDB = Object.getOwnPropertyDescriptor(globalThis, "indexedDB");
		priorLocks = Object.getOwnPropertyDescriptor(navigator, "locks");
		reactGlobal.IS_REACT_ACT_ENVIRONMENT = true;
		({ createRoot } = await import("react-dom/client"));
		({ SweepTokenIndexing: Panel } = await import(
			"@/components/wallet/sweep/sweep-token-indexing"
		));
	});

	beforeEach(() => {
		Object.defineProperty(globalThis, "indexedDB", {
			configurable: true,
			value: new IDBFactory(),
		});
		localStorage.clear();
		Object.defineProperty(navigator, "locks", {
			configurable: true,
			value: locks,
		});
		container = document.createElement("div");
		document.body.appendChild(container);
		root = createRoot(container);
	});

	afterEach(async () => {
		await act(async () => root.unmount());
		container.remove();
	});

	after(async () => {
		delete reactGlobal.IS_REACT_ACT_ENVIRONMENT;
		if (priorIndexedDB)
			Object.defineProperty(globalThis, "indexedDB", priorIndexedDB);
		else Reflect.deleteProperty(globalThis, "indexedDB");
		if (priorLocks) Object.defineProperty(navigator, "locks", priorLocks);
		else Reflect.deleteProperty(navigator, "locks");
		await GlobalRegistrator.unregister();
	});

	const mount = (
		context: OneSatContext,
		tokens = tokensNeedingIndex([balance]),
		identityKey = audit.identityKey,
	) =>
		act(async () =>
			root.render(
				createElement(Host, { context, tokens, ...audit, identityKey }),
			),
		);

	const buttons = (label: string) =>
		[...container.querySelectorAll("button")].filter(
			(b) => b.textContent === label,
		);
	const click = async (label: string) => {
		const [button] = buttons(label);
		assert.ok(button, `Expected ${label}: ${container.textContent}`);
		assert.equal(button.disabled, false, label);
		await act(async () => button.click());
	};
	const until = async (ready: () => boolean) => {
		for (let i = 0; i < 100 && !ready(); i++) {
			await act(async () => {
				await new Promise((resolve) => setTimeout(resolve, 5));
			});
		}
		assert.ok(ready(), container.textContent ?? "");
	};
	const text = () => container.textContent ?? "";
	const confirm = () => click("Fund");

	it("names the legacy payer, total and recipients; Cancel never creates a payment", async () => {
		const { context, f } = fixture();
		f.outputs = [output(), output(200_000, "22")];
		await mount(context);
		await confirm();
		assert.match(text(), /Pay 0\.003 BSV from the legacy pay-key wallet/);
		assert.ok(text().includes(legacy.toAddress("main")));
		assert.match(text(), /0\.001 BSV to 1\w+/);
		assert.match(text(), /0\.002 BSV to 1\w+/);
		assert.equal(f.calls.length, 0);
		await click("Cancel");
		assert.equal(buttons("Pay").length, 0);
		assert.equal(f.calls.length, 0);
	});

	it("only prepares on explicit Pay and checkpoints account, chain, amount and txid before sending", async () => {
		const { context, f } = fixture();
		f.account = identity.toString();
		let release: (() => void) | undefined;
		f.broadcast = async () => {
			const [record] = await sweepAuditStore().list(audit.identityKey);
			assert.deepEqual(record.indexingPayment, paymentInStorage());
			assert.deepEqual(record.indexingPayment, {
				account: f.account,
				chain: "main",
				outpoints: [source],
				payer: "identity",
				satoshis: 100_000,
				status: "uncertain",
				tokenId,
				txid,
			});
			await new Promise<void>((resolve) => {
				release = resolve;
			});
			return { sendWithResults: [{ txid, status: "unproven" }] };
		};
		await mount(context);
		await confirm();
		assert.match(text(), /from the identity-key wallet/);
		assert.equal(f.calls.length, 0);
		await click("Pay");
		await until(() => release !== undefined);
		assert.equal(buttons("Check again")[0]?.disabled, true);
		assert.deepEqual(f.calls[0].outputs, f.outputs);
		assert.equal(f.calls[0].options?.noSend, true);
		assert.deepEqual(f.calls[1].options, {
			sendWith: [txid],
			acceptDelayedBroadcast: false,
		});
		release?.();
		await until(() => text().includes("Payment sent. Waiting for the index."));
		assert.match(text(), /Payment account was the identity-key wallet/);
		assert.equal(buttons("Check again")[0]?.disabled, false);
		f.account = legacy.toString();
		await mount(context, undefined, f.account);
		assert.match(text(), /Payment account was the identity-key wallet/);
		assert.ok(text().includes(identity.toAddress("main")));
	});

	for (const [name, fresh] of [
		["total", [output(110_000)]],
		["recipient with the same total", [output(100_000, "22")]],
		[
			"distribution with the same total",
			[output(90_000), output(10_000, "22")],
		],
		["now-zero amount", []],
	] as const) {
		it(`sends nothing when the fresh quote changes the ${name}`, async () => {
			const { context, f } = fixture();
			await mount(context);
			await confirm();
			f.outputs = [...fresh];
			await click("Pay");
			assert.match(text(), /The indexing quote changed\. Nothing was paid\./);
			assert.equal(f.calls.length, 0);
		});
	}

	it("sends nothing if the wallet now reports a different payer", async () => {
		const { context, f } = fixture();
		await mount(context);
		await confirm();
		f.account = identity.toString();
		await click("Pay");
		assert.match(text(), /The paying account changed\. Nothing was paid\./);
		assert.equal(f.calls.length, 0);
	});

	it("never offers Pay for an empty or refused quote", async () => {
		const { context, f } = fixture();
		f.outputs = [];
		await mount(context);
		assert.match(text(), /Indexing is underway/);
		assert.equal(buttons("Fund").length, 0);
		f.refused = true;
		await click("Check again");
		assert.match(text(), /Couldn't check the indexing cost\./);
		assert.equal(buttons("Fund").length, 0);
		assert.equal(f.calls.length, 0);
	});

	it("Check again re-files the saved transaction after a filing failure", async () => {
		const { context, f } = fixture();
		f.filingFails = true;
		const tokens = tokensNeedingIndex(
			[
				balance,
				{
					...balance,
					tokenId: tokenId.toUpperCase(),
					outputs: [{ outpoint: returnOutpoint }],
				},
			],
			[],
			[returned],
		);
		assert.deepEqual(tokens, [
			{ tokenId, ticker: "TOK", outpoints: [source, returnOutpoint] },
		]);
		await mount(context, tokens);
		assert.equal(buttons("Fund").length, 1);
		const quoted = await quoteTokenIndexing(context, tokens[0]);
		assert.equal(quoted.kind, "quote");
		await confirm();
		await click("Pay");
		await until(() =>
			text().includes("could not be filed with the token index"),
		);
		assert.ok(text().includes(txid));
		assert.equal(paymentInStorage()?.status, "unfiled");
		assert.equal(f.filings.length, 1);
		f.states.set(source, "valid");
		f.states.set(returnOutpoint, "valid");
		assert.equal(
			(await quoteTokenIndexing(context, tokens[0])).kind,
			"pending",
		);
		assert.equal(buttons("Fund").length, 0);
		assert.equal(
			(await payTokenIndexing(context, quoted.quote, audit)).txid,
			txid,
		);
		await click("Check again");
		await until(() => !!container.querySelector('[role="alert"]'));
		assert.match(
			container.querySelector('[role="alert"]')?.textContent ?? "",
			/could not be filed/,
		);
		assert.equal(paymentInStorage()?.status, "unfiled");
		f.states.set(returnOutpoint, "queued");
		f.filingFails = false;
		await click("Check again");
		await until(() => text().includes("Payment sent. Waiting for the index."));
		assert.equal(paymentInStorage()?.status, "sent");
		const [record] = await sweepAuditStore().list(audit.identityKey);
		assert.deepEqual(record.indexingPayment, paymentInStorage());
		assert.equal(f.calls.length, 2);
		assert.deepEqual(
			f.filings,
			Array.from({ length: 3 }, () => ({ token: tokenId, tx: signedTx })),
		);
	});

	for (const [name, broadcast] of [
		[
			"an exception",
			async () => {
				throw new Error("Broadcast service errored");
			},
		],
		[
			"an unconfirmed result",
			async () => ({ sendWithResults: [{ txid, status: "failed" }] }),
		],
	] as const) {
		it(`shows the uncertain payment and txid after ${name} and after rescan`, async () => {
			const { context, f } = fixture();
			f.broadcast = broadcast;
			await mount(context);
			await confirm();
			await click("Pay");
			await until(() => text().includes("Payment may have been sent"));
			assert.ok(text().includes(txid));
			await click("Check again");
			assert.ok(text().includes(txid));
			assert.match(text(), /Payment may have been sent/);
			assert.equal(buttons("Fund").length, 0);
			assert.equal(f.calls.length, 2);
			assert.equal(f.aborts.length, 0);
		});
	}

	it("keeps a sent payment pending when the quote drops to zero before indexing", async () => {
		const { context, f } = fixture();
		await mount(context);
		await confirm();
		await click("Pay");
		await until(() => text().includes("Payment sent. Waiting for the index."));
		f.outputs = [];
		await click("Check again");
		assert.match(text(), /Payment sent\. Waiting for the index\./);

		f.states.set(source, "valid");
		await click("Check again");
		assert.doesNotMatch(text(), /Payment sent/);
		assert.equal(paymentInStorage(), null);
		assert.equal(f.calls.length, 2);
	});

	it("rechecks a returned output before creating an action if it was indexed during confirmation", async () => {
		const { context, f } = fixture();
		await mount(context, tokensNeedingIndex([], [], [returned]));
		await confirm();
		f.states.set(returnOutpoint, "valid");
		await click("Pay");
		assert.match(text(), /The indexing quote changed\. Nothing was paid\./);
		assert.equal(f.calls.length, 0);
	});

	it("aborts the staged transaction if writing its audit fails", async () => {
		const { context, f } = fixture();
		const decision = await quoteTokenIndexing(
			context,
			tokensNeedingIndex([balance])[0],
		);
		assert.equal(decision.kind, "quote");
		await assert.rejects(
			payTokenIndexing(context, decision.quote, audit, {
				store: {
					put: async () => {
						throw new Error("Disk full");
					},
				},
			}),
			/Couldn't save the indexing payment\. Nothing was paid\./,
		);
		assert.equal(f.calls.length, 1);
		assert.equal(f.calls[0].options?.noSend, true);
		assert.deepEqual(f.aborts, [txid]);
		assert.equal(paymentInStorage(), null);
	});

	it("surfaces a failed abort with the txid and original cause", async () => {
		const { context, f } = fixture();
		const decision = await quoteTokenIndexing(
			context,
			tokensNeedingIndex([balance])[0],
		);
		assert.equal(decision.kind, "quote");
		const abortFailure = new Error("Inputs are still held");
		f.abortFailure = abortFailure;
		await assert.rejects(
			payTokenIndexing(context, decision.quote, audit, {
				store: {
					put: async () => {
						throw new Error("Disk full");
					},
				},
			}),
			(error: Error) => {
				assert.match(
					error.message,
					/payment was not sent.*Releasing the prepared transaction failed/,
				);
				assert.ok(error.message.includes(txid));
				assert.equal(error.cause, abortFailure);
				return true;
			},
		);
		assert.deepEqual(f.aborts, [txid]);
		assert.equal(f.calls.length, 1);
	});

	it("reports a post-broadcast audit write failure as a sent payment", async () => {
		const { context, f } = fixture();
		const decision = await quoteTokenIndexing(
			context,
			tokensNeedingIndex([balance])[0],
		);
		assert.equal(decision.kind, "quote");
		const cause = new Error("Audit storage is full");
		await assert.rejects(
			payTokenIndexing(context, decision.quote, audit, {
				store: {
					put: async (record) => {
						if (record.indexingPayment?.status === "sent") throw cause;
					},
				},
			}),
			(error: Error) => {
				assert.match(
					error.message,
					/payment was sent.*record could not be saved/,
				);
				assert.ok(error.message.includes(txid));
				assert.equal(error.cause, cause);
				return true;
			},
		);
		assert.equal(paymentInStorage()?.status, "sent");
		assert.equal(f.calls.length, 2);
		assert.deepEqual(f.filings, [{ token: tokenId, tx: signedTx }]);
	});

	it("refuses a concurrent payment attempt in the same tab", async () => {
		const { context, f } = fixture();
		const started = Promise.withResolvers<void>();
		const broadcast = Promise.withResolvers<void>();
		const send = f.broadcast;
		f.broadcast = async () => {
			started.resolve();
			await broadcast.promise;
			return send();
		};
		const decision = await quoteTokenIndexing(
			context,
			tokensNeedingIndex([balance])[0],
		);
		assert.equal(decision.kind, "quote");
		const first = payTokenIndexing(context, decision.quote, audit);
		await Promise.race([started.promise, first]);
		try {
			await assert.rejects(
				payTokenIndexing(context, decision.quote, audit),
				/An indexing payment is already in progress/,
			);
		} finally {
			broadcast.resolve();
			await first;
		}
		assert.equal(f.calls.length, 2);
	});

	it("refuses to pay without a browser lock", async () => {
		const { context, f } = fixture();
		Object.defineProperty(navigator, "locks", { value: undefined });
		await mount(context);
		await confirm();
		await click("Pay");
		assert.match(text(), /cross-tab lock required for indexing payments/);
		assert.equal(f.calls.length, 0);
	});

	it("keeps payments for the same token ID separate on mainnet and testnet", async () => {
		const main = fixture();
		const testTxid = "ee".repeat(32);
		const test = fixture("test", testTxid);
		const [token] = tokensNeedingIndex([balance]);
		const mainQuote = await quoteTokenIndexing(main.context, token);
		const testQuote = await quoteTokenIndexing(test.context, token);
		assert.equal(mainQuote.kind, "quote");
		assert.equal(testQuote.kind, "quote");
		await Promise.all([
			payTokenIndexing(main.context, mainQuote.quote, audit),
			payTokenIndexing(test.context, testQuote.quote, audit),
		]);
		const mainPending = await quoteTokenIndexing(main.context, token);
		const testPending = await quoteTokenIndexing(test.context, token);
		assert.equal(mainPending.kind, "pending");
		assert.equal(testPending.kind, "pending");
		assert.equal(mainPending.payment.txid, txid);
		assert.equal(testPending.payment.txid, testTxid);
		assert.equal(main.f.calls.length, 2);
		assert.equal(test.f.calls.length, 2);
	});

	it("does not quote or show funding for unknown outputs", async () => {
		const { context, f } = fixture();
		f.states.set(source, "unknown");
		await mount(context);
		assert.equal(buttons("Fund").length, 0);
		assert.doesNotMatch(text(), /Indexing is underway|Checking the cost/);
		assert.equal(f.quotes, 0);
		assert.equal(f.calls.length, 0);
	});

	it("waits for every covered output and excludes outputs the index never queued", async () => {
		const { context, f } = fixture();
		const newOutpoint = `${"ee".repeat(32)}.0`;
		const token = {
			tokenId,
			ticker: "TOK",
			outpoints: [source, returnOutpoint, newOutpoint],
		};
		const decision = await quoteTokenIndexing(context, token);
		assert.equal(decision.kind, "quote");
		await payTokenIndexing(context, decision.quote, audit);
		assert.deepEqual(paymentInStorage()?.outpoints, [source, returnOutpoint]);

		f.states.set(source, "valid");
		f.states.set(newOutpoint, "queued");
		const refreshed = { ...token, outpoints: [newOutpoint] };
		assert.equal(
			(await quoteTokenIndexing(context, refreshed)).kind,
			"pending",
		);
		f.states.set(returnOutpoint, "spent");
		const next = await quoteTokenIndexing(context, refreshed);
		assert.equal(next.kind, "quote");
		assert.deepEqual(next.quote.token.outpoints, [newOutpoint]);
		assert.equal(paymentInStorage(), null);
	});

	it("requires actual queued outpoints, including returns and active tokens", async () => {
		const { context, f } = fixture();
		const tokens = tokensNeedingIndex(
			[],
			[
				{
					outpoint: source,
					stepId: `token:${tokenId}`,
					reason: "Missing source proof",
				},
			],
			[returned],
		);
		f.states.set(source, "valid");
		f.states.set(returnOutpoint, "spent");
		await mount(context, tokens);
		assert.equal(buttons("Fund").length, 0);
		assert.equal(f.quotes, 0);
		assert.deepEqual(f.checks.at(-1), [source, returnOutpoint]);

		f.states.set(returnOutpoint, "queued");
		f.spends.set(returnOutpoint, "ee".repeat(32));
		const spent = await quoteTokenIndexing(context, tokens[0]);
		assert.equal(spent.kind, "ineligible");
		assert.equal(f.quotes, 0);

		f.states.set(source, "queued");
		await mount(context, tokensNeedingIndex([balance]));
		assert.equal(buttons("Fund").length, 1);
		assert.equal(f.calls.length, 0);
	});

	it("Check again rechecks the cancel's returned output even without a legacy scan row", async () => {
		const { context, f } = fixture();
		await mount(context, tokensNeedingIndex([], [], [returned]));
		assert.equal(buttons("Fund").length, 1);
		f.states.set(returnOutpoint, "valid");
		await click("Check again");
		assert.deepEqual(f.checks, [[returnOutpoint], [returnOutpoint]]);
		assert.equal(buttons("Fund").length, 0);
		assert.equal(f.calls.length, 0);
	});
});
