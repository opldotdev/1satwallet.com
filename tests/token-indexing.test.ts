import assert from "node:assert/strict";
import {
	after,
	afterEach,
	before,
	beforeEach,
	describe,
	it,
	mock,
} from "node:test";
import type { OneSatContext } from "@1sat/actions";
import type { Bsv21OutputState } from "@1sat/types";
import {
	type ActionStatus,
	LockingScript,
	PrivateKey,
	Transaction,
	UnlockingScript,
} from "@bsv/sdk";
import { sdk } from "@bsv/wallet-toolbox-client";
import { GlobalRegistrator } from "@happy-dom/global-registrator";
import { IDBDatabase, IDBFactory } from "fake-indexeddb";
import { act, createElement, useState } from "react";
import type { Root } from "react-dom/client";
import { toast } from "sonner";
import type { SweepTokenIndexingProps } from "@/components/wallet/sweep/sweep-token-indexing";
import type { SweepIndexingPayment } from "@/lib/sweep-audit/record";
import { sweepAuditStore } from "@/lib/sweep-audit/store";
import {
	type ReturnedToken,
	runFirstRunMigration,
} from "@/lib/wallet/first-run-migration";
import {
	payTokenIndexing,
	quoteTokenIndexing,
	retryTokenIndexingPayment,
	tokensNeedingIndex,
} from "@/lib/wallet/token-indexing";

const tokenId = `${"aa".repeat(32)}_0`;
const source = `${"bb".repeat(32)}.0`;
const cancelTxid = "cc".repeat(32);
const returnOutpoint = `${cancelTxid}.0`;
const legacy = PrivateKey.fromHex("01").toPublicKey();
const identity = PrivateKey.fromHex("02").toPublicKey();
const key = `1sat-indexing-payment:main:${tokenId}`;
const audit = { kind: "migration", identityKey: identity.toString() } as const;

const output = (satoshis = 100_000, hash = "11") => ({
	satoshis,
	lockingScript: `76a914${hash.repeat(20)}88ac`,
	outputDescription: "Pay token index",
});
const networkFee = 75;
function prepare(outputs = [output()], lockTime = 0) {
	const tx = new Transaction();
	const parent = new Transaction();
	parent.addOutput({
		satoshis: 500_000,
		lockingScript: LockingScript.fromHex(output().lockingScript),
	});
	tx.addInput({
		sourceTransaction: parent,
		sourceOutputIndex: 0,
		unlockingScript: new UnlockingScript(),
	});
	tx.lockTime = lockTime;
	for (const { satoshis, lockingScript } of outputs) {
		tx.addOutput({
			satoshis,
			lockingScript: LockingScript.fromHex(lockingScript),
		});
	}
	const debit = outputs.reduce(
		(sum, entry) => sum + entry.satoshis,
		networkFee,
	);
	tx.addOutput({
		satoshis: 500_000 - debit,
		lockingScript: LockingScript.fromHex(output(1, "33").lockingScript),
	});
	const txid = tx.id("hex");
	return {
		txid,
		tx: tx.toAtomicBEEF(),
		noSendChange: [`${txid}.${outputs.length}`],
	};
}
const { txid, tx: signedTx } = prepare();
const approve = async () => true;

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
type TestPayment = SweepIndexingPayment & {
	filing?: { tx: number[]; approved: boolean };
};
const paymentInStorage = (account?: string) => {
	const payments: TestPayment[] = JSON.parse(localStorage.getItem(key) ?? "[]");
	return (
		(account
			? payments.find((payment) => payment.account === account)
			: payments[0]) ?? null
	);
};

function fixture(chain: OneSatContext["chain"] = "main") {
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
		abortResponseLost: false,
		onPrepare: () => {},
		actionLabels: [] as string[],
		prepared: prepare([output()], chain === "main" ? 0 : 1),
		walletStatus: "nosend" as ActionStatus,
		newerActions: 0,
		broadcast: async () => ({
			sendWithResults: [{ txid: f.prepared.txid, status: "unproven" }],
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
				if (args.options?.sendWith) {
					const result = await f.broadcast();
					if (result.sendWithResults[0]?.status === "unproven")
						f.walletStatus = "unproven";
					return result;
				}
				f.prepared = prepare(f.outputs, chain === "main" ? 0 : 1);
				f.walletStatus = "nosend";
				f.actionLabels = args.labels ?? [];
				f.onPrepare();
				return f.prepared;
			},
			listActions: async ({
				labels,
				offset = 0,
				limit = 10,
			}: Parameters<OneSatContext["wallet"]["listActions"]>[0]) => {
				const failed = labels.includes(sdk.specOpFailedActions);
				const matching = labels.filter(
					(label) => label !== sdk.specOpFailedActions,
				);
				const actions = [];
				if (
					failed === (f.walletStatus === "failed") &&
					matching.every((label) => f.actionLabels.includes(label))
				) {
					actions.push({ txid: f.prepared.txid, status: f.walletStatus });
				}
				if (!labels.length) {
					for (let i = 1; i <= f.newerActions; i++) {
						actions.push({
							txid: String(i).padStart(64, "0"),
							status: "completed",
						});
					}
				}
				return {
					totalActions: actions.length,
					actions: actions.slice(offset, offset + limit),
				};
			},
			abortAction: async ({ reference }: { reference: string }) => {
				aborts.push(reference);
				if (f.abortFailure) throw f.abortFailure;
				f.walletStatus = "failed";
				if (f.abortResponseLost) throw new Error("Abort response lost");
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

function Host({
	onScan,
	...props
}: Omit<SweepTokenIndexingProps, "onCheckAgain"> & { onScan?: () => void }) {
	const [scan, setScan] = useState(0);
	return createElement(Panel, {
		...props,
		key: scan,
		onCheckAgain: () => {
			onScan?.();
			setScan((n) => n + 1);
		},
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
		onScan?: () => void,
	) =>
		act(async () =>
			root.render(
				createElement(Host, { context, tokens, ...audit, identityKey, onScan }),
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
	const confirm = async () => {
		await click("Fund");
		await until(() => buttons("Pay").length === 1);
	};

	it("shows the overlay outputs, nonzero fee and full wallet debit, and aborts on Cancel", async () => {
		const { context, f } = fixture();
		f.outputs = [output(), output(200_000, "22")];
		await mount(context);
		await confirm();
		assert.match(text(), /Pay from the legacy pay-key wallet/);
		assert.ok(text().includes(legacy.toAddress("main")));
		assert.match(text(), /0\.001 BSV to 1\w+/);
		assert.match(text(), /0\.002 BSV to 1\w+/);
		assert.match(text(), /Network fee 0\.00000075 BSV/);
		assert.match(text(), /Total wallet debit 0\.00300075 BSV/);
		assert.equal(f.calls.length, 1);
		await click("Cancel");
		assert.equal(buttons("Pay").length, 0);
		assert.equal(f.calls.length, 1);
		assert.deepEqual(f.aborts, [f.prepared.txid]);
		assert.equal(paymentInStorage(), null);
	});

	it("broadcasts the exact approved transaction after saving its signed bytes and audit", async () => {
		const { context, f } = fixture();
		f.account = identity.toString();
		let release: (() => void) | undefined;
		f.broadcast = async () => {
			const [record] = await sweepAuditStore().list(audit.identityKey);
			const saved = paymentInStorage();
			assert.ok(saved);
			const { filing, ...payment } = saved;
			assert.deepEqual(filing, {
				tx: signedTx,
				auditId: record.id,
				identityKey: record.identityKey,
				approved: true,
				outputs: f.outputs,
			});
			assert.deepEqual(record.indexingPayment, payment);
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
		assert.equal(f.calls.length, 1);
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
		f.outputs = [];
		await mount(context, undefined, f.account);
		assert.match(text(), /Indexing is underway/);
		assert.doesNotMatch(text(), /Payment account was/);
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
			f.outputs = [...fresh];
			await click("Fund");
			assert.match(text(), /The indexing quote changed\. Nothing was paid\./);
			assert.equal(f.calls.length, 0);
		});

		it(`releases the staged payment when the ${name} changes while Pay is open`, async () => {
			const { context, f } = fixture();
			await mount(context);
			await confirm();
			f.outputs = [...fresh];
			await click("Pay");
			await until(() => text().includes("The indexing quote changed."));
			assert.deepEqual(f.aborts, [txid]);
			assert.equal(f.calls.length, 1);
			assert.equal(paymentInStorage(), null);
			await click("Retry quote");
			assert.equal(buttons("Pay").length, 0);
			assert.equal(buttons("Fund").length, fresh.length ? 1 : 0);
		});
	}

	it("releases the staged payment when one of the queued outputs is spent while Pay is open", async () => {
		const { context, f } = fixture();
		await mount(context, tokensNeedingIndex([balance], [], [returned]));
		await confirm();
		f.spends.set(returnOutpoint, "ee".repeat(32));
		await click("Pay");
		await until(() => text().includes("The indexing quote changed."));
		assert.deepEqual(f.aborts, [txid]);
		assert.equal(f.calls.length, 1);
		assert.equal(paymentInStorage(), null);
	});

	it("requires a new confirmation when another scanned output becomes queued", async () => {
		const { context, f } = fixture();
		f.states.set(returnOutpoint, "unknown");
		await mount(context, tokensNeedingIndex([balance], [], [returned]));
		await confirm();
		f.states.set(returnOutpoint, "queued");
		await click("Pay");
		await until(() => text().includes("The indexing quote changed."));
		assert.deepEqual(f.aborts, [txid]);
		assert.equal(f.calls.length, 1);
	});

	it("sends nothing if the wallet now reports a different payer", async () => {
		const { context, f } = fixture();
		await mount(context);
		f.account = identity.toString();
		await click("Fund");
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
		const pending = await payTokenIndexing(
			context,
			quoted.quote,
			audit,
			approve,
		);
		assert.equal(pending?.status, "unfiled");
		assert.equal(pending.txid, txid);
		await click("Check again");
		await until(
			() => f.filings.length === 2 && !buttons("Check again")[0]?.disabled,
		);
		assert.equal(paymentInStorage()?.status, "unfiled");
		f.states.set(returnOutpoint, "queued");
		f.outputs = [];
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

	it("Check again rescans and reports filing failure when outputs have become sweepable", async () => {
		const { context, f } = fixture();
		f.filingFails = true;
		let sweepable = false;
		await mount(context, undefined, audit.identityKey, () => {
			sweepable = f.states.get(source) === "valid";
		});
		await confirm();
		await click("Pay");
		await until(
			() =>
				paymentInStorage()?.status === "unfiled" &&
				!buttons("Check again")[0]?.disabled,
		);
		f.states.set(source, "valid");
		await click("Check again");
		await until(() => sweepable);
		assert.equal(f.filings.length, 2);
		assert.ok(
			toast
				.getToasts()
				.some(
					(entry) =>
						"title" in entry &&
						String(entry.title).includes(
							`could not be filed with the token index. Transaction ID ${txid}`,
						),
				),
		);
	});

	it("shows Check again with no scan rows and hides payments for unrelated accounts and chains", async () => {
		const { context, f } = fixture();
		f.filingFails = true;
		await mount(context);
		await confirm();
		await click("Pay");
		await until(() => paymentInStorage()?.status === "unfiled");
		await act(async () => root.render(null));
		f.states.set(source, "spent");
		f.filingFails = false;

		await mount(fixture("test").context, []);
		assert.equal(buttons("Check again").length, 0);
		const other = fixture();
		other.f.account = PrivateKey.fromHex("03").toPublicKey().toString();
		await mount(other.context, []);
		assert.equal(buttons("Check again").length, 0);

		await mount(context, []);
		assert.match(text(), /could not be filed with the token index/);
		await click("Check again");
		await until(
			() =>
				paymentInStorage()?.status === "sent" &&
				buttons("Check again").length === 0,
		);
		assert.equal(f.calls.length, 2);
		assert.deepEqual(
			f.filings,
			Array.from({ length: 2 }, () => ({
				token: tokenId,
				tx: signedTx,
			})),
		);
	});

	for (const accepted of [false, true]) {
		it(
			accepted
				? "reconciles a lost response after acceptance without resending"
				: "resends the same prepared txid after a pre-broadcast failure",
			async () => {
				const { context, f } = fixture();
				const send = f.broadcast;
				f.broadcast = async () => {
					if (accepted) f.walletStatus = "unproven";
					throw new Error("Broadcast response lost");
				};
				await mount(context);
				await confirm();
				await click("Pay");
				await until(() => text().includes("Payment may have been sent"));
				assert.equal(paymentInStorage()?.status, "uncertain");
				assert.equal(f.filings.length, 0);
				if (accepted) f.outputs = [];
				if (!accepted) f.newerActions = 2_001;
				f.broadcast = send;
				await click("Check again");
				await until(() => paymentInStorage()?.status === "sent");
				assert.deepEqual(
					f.calls.slice(1).map((call) => call.options?.sendWith),
					accepted ? [[txid]] : [[txid], [txid]],
				);
				assert.deepEqual(f.filings, [{ token: tokenId, tx: signedTx }]);
				assert.equal(f.aborts.length, 0);
			},
		);
	}

	it("Check again aborts an approved staged payment when the index no longer needs funding", async () => {
		const { context, f } = fixture();
		f.broadcast = async () => {
			throw new Error("Broadcast failed before submission");
		};
		await mount(context);
		await confirm();
		await click("Pay");
		await until(() => text().includes("Payment may have been sent"));
		assert.equal(paymentInStorage()?.status, "uncertain");

		f.outputs = [];
		await click("Check again");
		await until(() => paymentInStorage() === null);
		assert.deepEqual(f.aborts, [txid]);
		assert.equal(f.calls.length, 2);
		assert.deepEqual(f.filings, []);
		const [record] = await sweepAuditStore().list(audit.identityKey);
		assert.equal(
			record.failure,
			"The indexing quote changed. Nothing was paid.",
		);
	});

	it("releases legacy inputs before transfer and files a legacy payment after migration", async () => {
		const { context, f } = fixture();
		const [token] = tokensNeedingIndex([balance]);
		const decision = await quoteTokenIndexing(context, token);
		assert.equal(decision.kind, "quote");
		f.filingFails = true;
		await assert.rejects(
			payTokenIndexing(context, decision.quote, audit, approve),
			/could not be filed with the token index/,
		);
		assert.equal(paymentInStorage()?.status, "unfiled");

		const otherToken = { ...token, tokenId: `${"dd".repeat(32)}_0` };
		f.outputs = [output(50_000)];
		const other = await quoteTokenIndexing(context, otherToken);
		assert.equal(other.kind, "quote");
		f.onPrepare = () => {
			throw new Error("Preparation response lost");
		};
		await assert.rejects(
			payTokenIndexing(context, other.quote, audit, approve),
			/Couldn't prepare the indexing payment/,
		);
		const stagedTxid = f.prepared.txid;
		assert.notEqual(stagedTxid, txid);
		const identityWallet = fixture();
		identityWallet.f.account = identity.toString();
		const target = (ctx: OneSatContext) => ({
			wallet: ctx.wallet,
			services: ctx.services ?? assert.fail("Expected wallet services"),
			oneSatContext: ctx,
		});
		const identityTarget = target(identityWallet.context);
		let destroyed = false;
		const migration: Parameters<typeof runFirstRunMigration>[0] = {
			current: target(context),
			identityWif: PrivateKey.fromHex("02").toWif(),
			listings: [],
			isInitialized: true,
			settleMs: 0,
			readPayKeyListings: async () => [],
			transferPayKeyWallet: async () => {
				assert.deepEqual(f.aborts, [stagedTxid, stagedTxid]);
				return { address: "identity-deposit", txids: [] };
			},
			persistIdentity: async () => {},
			destroyWallet: async () => {
				destroyed = true;
			},
			initializeWallet: async () => identityTarget,
			sweep: async () => null,
		};
		f.abortFailure = new Error("Wallet did not release inputs");
		await assert.rejects(
			runFirstRunMigration(migration),
			/Releasing the prepared transaction failed/,
		);
		assert.equal(destroyed, false);
		f.abortFailure = null;
		await runFirstRunMigration(migration);
		assert.ok(destroyed);
		await mount(identityWallet.context, []);
		assert.match(text(), /could not be filed with the token index/);
		await click("Check again");
		await until(() => paymentInStorage()?.status === "sent");
		assert.deepEqual(identityWallet.f.filings, [
			{ token: tokenId, tx: signedTx },
		]);
		assert.equal(identityWallet.f.calls.length, 0);
		assert.equal(f.calls.filter((call) => call.options?.sendWith).length, 1);
	});

	it("keeps the signed checkpoint when the first post-broadcast storage write fails", async () => {
		const { context, f } = fixture();
		const decision = await quoteTokenIndexing(
			context,
			tokensNeedingIndex([balance])[0],
		);
		assert.equal(decision.kind, "quote");
		const full = new Error("Storage is full");
		await assert.rejects(
			payTokenIndexing(context, decision.quote, audit, approve, {
				storage: {
					getItem: (key) => localStorage.getItem(key),
					removeItem: (key) => localStorage.removeItem(key),
					setItem: (key, value) => {
						if (f.walletStatus === "unproven") throw full;
						localStorage.setItem(key, value);
					},
				} as Storage,
			}),
			{ cause: full },
		);
		assert.equal(paymentInStorage()?.status, "uncertain");
		assert.deepEqual(paymentInStorage()?.filing?.tx, signedTx);
		assert.equal(f.filings.length, 0);
		await retryTokenIndexingPayment(context, tokenId);
		assert.equal(paymentInStorage()?.status, "sent");
		assert.equal(f.calls.length, 2);
		assert.deepEqual(f.filings, [{ token: tokenId, tx: signedTx }]);
	});

	it("shows a reloaded confirmation as unapproved and releases inputs without broadcasting", async () => {
		const { context, f } = fixture();
		await mount(context);
		await confirm();
		const checkpoint = localStorage.getItem(key);
		assert.ok(checkpoint);
		assert.equal(paymentInStorage()?.filing?.approved, false);
		await act(async () => root.render(null));

		// Restore the checkpoint and wallet action that survive a hard tab close.
		localStorage.setItem(key, checkpoint);
		const reloaded = fixture();
		await mount(reloaded.context);
		assert.match(text(), /Payment was never approved/);
		assert.doesNotMatch(text(), /Payment may have been sent/);
		await click("Release inputs");
		await until(
			() => paymentInStorage() === null && buttons("Fund").length === 1,
		);
		assert.deepEqual(reloaded.f.aborts, [txid]);
		assert.equal(reloaded.f.filings.length, 0);
		assert.equal(
			[...f.calls, ...reloaded.f.calls].filter((call) => call.options?.sendWith)
				.length,
			0,
		);
	});

	it("reports a failed Cancel and releases the unapproved action on Check again", async () => {
		const { context, f } = fixture();
		await mount(context);
		await confirm();
		f.abortFailure = new Error("Wallet did not release inputs");
		await click("Cancel");
		await until(() =>
			text().includes("Releasing the prepared transaction failed"),
		);
		assert.equal(paymentInStorage()?.filing?.approved, false);
		f.abortFailure = null;
		await click("Check again");
		await until(() => paymentInStorage() === null);
		assert.deepEqual(f.aborts, [txid, txid]);
		assert.equal(f.calls.length, 1);
	});

	it("releases an unapproved action by its saved label after the preparation response is lost", async () => {
		const { context, f } = fixture();
		let savedIntent: string | null = null;
		f.onPrepare = () => {
			savedIntent = localStorage.getItem(key);
			throw new Error("Preparation response lost");
		};
		await mount(context);
		await click("Fund");
		assert.match(text(), /Couldn't prepare the indexing payment/);
		assert.ok(savedIntent);
		const [intent] = JSON.parse(savedIntent);
		assert.equal(intent.status, "preparing");
		assert.equal(intent.txid, undefined);
		assert.deepEqual(f.actionLabels, [intent.label]);
		assert.equal(buttons("Pay").length, 0);
		await act(async () => root.render(null));
		await mount(context);
		assert.match(text(), /Payment preparation was interrupted/);
		await click("Check again");
		await until(() => paymentInStorage() === null);
		assert.deepEqual(f.aborts, [txid]);
		assert.equal(f.calls.length, 1);
		assert.equal(buttons("Fund").length, 1);
	});

	it("clears a definitively rejected broadcast and records it in the audit", async () => {
		const { context, f } = fixture();
		f.broadcast = async () => {
			f.walletStatus = "failed";
			return { sendWithResults: [{ txid, status: "failed" }] };
		};
		let rejectionShownBeforeScan = false;
		await mount(context, undefined, audit.identityKey, () => {
			rejectionShownBeforeScan = toast
				.getToasts()
				.some(
					(entry) =>
						"title" in entry &&
						String(entry.title).includes(
							"marked the payment failed and released its inputs",
						),
				);
		});
		await confirm();
		await click("Pay");
		await until(() => text().includes("Payment may have been sent"));
		await click("Check again");
		await until(() => paymentInStorage() === null);
		const [record] = await sweepAuditStore().list(audit.identityKey);
		assert.match(
			record.failure ?? "",
			/marked the payment failed and released its inputs/,
		);
		assert.ok(rejectionShownBeforeScan);
		assert.equal(buttons("Fund").length, 1);
		assert.equal(f.calls.length, 2);
		assert.equal(f.filings.length, 0);
		assert.equal(f.aborts.length, 0);
	});

	it("clears an unapproved checkpoint when the wallet aborts but loses the response", async () => {
		const { context, f } = fixture();
		await mount(context);
		await confirm();
		f.abortResponseLost = true;
		await click("Cancel");
		await until(() =>
			text().includes("Releasing the prepared transaction failed"),
		);
		assert.equal(paymentInStorage()?.filing?.approved, false);
		await click("Check again");
		await until(() => paymentInStorage() === null);
		assert.deepEqual(f.aborts, [txid]);
		assert.equal(f.calls.length, 1);
		assert.equal(f.filings.length, 0);
		assert.equal(buttons("Fund").length, 1);
	});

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
		f.states.set(returnOutpoint, "valid");
		await click("Fund");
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
			payTokenIndexing(context, decision.quote, audit, approve, {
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

	it("records an abort before broadcast when the payer context disappears during the audit write", async () => {
		const { context, f } = fixture();
		const decision = await quoteTokenIndexing(
			context,
			tokensNeedingIndex([balance])[0],
		);
		assert.equal(decision.kind, "quote");
		const store = sweepAuditStore();
		let current: OneSatContext | null = context;
		await assert.rejects(
			payTokenIndexing(context, decision.quote, audit, approve, {
				currentContext: () => current,
				store: {
					put: async (record) => {
						await store.put(record);
						current = null;
					},
				},
			}),
			/The paying account changed/,
		);
		const [record] = await store.list(audit.identityKey);
		assert.equal(record.failure, "The payment was aborted before broadcast.");
		assert.equal(record.indexingPayment?.txid, txid);
		assert.deepEqual(f.aborts, [txid]);
		assert.equal(paymentInStorage(), null);
		assert.equal(f.calls.length, 1);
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
			payTokenIndexing(context, decision.quote, audit, approve, {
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

	it("files the saved transaction while the first post-broadcast audit write and retries fail", async () => {
		const { context, f } = fixture();
		const [token] = tokensNeedingIndex([balance]);
		const decision = await quoteTokenIndexing(context, token);
		assert.equal(decision.kind, "quote");
		const cause = new Error("Audit storage is full");
		const transaction = IDBDatabase.prototype.transaction;
		let failedWrites = 0;
		const auditWrites = mock.method(
			IDBDatabase.prototype,
			"transaction",
			function (this: IDBDatabase, ...args: Parameters<typeof transaction>) {
				if (args[1] === "readwrite" && f.walletStatus === "unproven") {
					failedWrites++;
					throw cause;
				}
				return transaction.apply(this, args);
			},
		);
		try {
			f.filingFails = true;
			const assertBothFailures = (error: AggregateError) => {
				assert.ok(error instanceof AggregateError);
				assert.match(error.message, /could not be filed with the token index/);
				assert.equal(error.errors[1].cause, cause);
				return true;
			};
			await assert.rejects(
				payTokenIndexing(context, decision.quote, audit, approve),
				assertBothFailures,
			);
			assert.equal(paymentInStorage()?.status, "unfiled");
			await assert.rejects(
				retryTokenIndexingPayment(context, tokenId),
				assertBothFailures,
			);
			f.filingFails = false;
			await assert.rejects(retryTokenIndexingPayment(context, tokenId), {
				message: new RegExp(`audit record could not be saved.*${txid}`),
				cause,
			});
			assert.equal(paymentInStorage()?.status, "sent");
			assert.equal(failedWrites, 3);
			assert.equal(f.calls.length, 2);
			assert.deepEqual(
				f.filings,
				Array.from({ length: 3 }, () => ({ token: tokenId, tx: signedTx })),
			);
		} finally {
			auditWrites.mock.restore();
		}
	});

	it("keeps a successfully filed payment sent when its first post-broadcast audit write fails", async () => {
		const { context, f } = fixture();
		const decision = await quoteTokenIndexing(
			context,
			tokensNeedingIndex([balance])[0],
		);
		assert.equal(decision.kind, "quote");
		const cause = new Error("Audit storage is full");
		await assert.rejects(
			payTokenIndexing(context, decision.quote, audit, approve, {
				store: {
					put: async (record) => {
						if (record.indexingPayment?.status === "sent") throw cause;
					},
				},
			}),
			{ message: /audit record could not be saved/, cause },
		);
		assert.equal(paymentInStorage()?.status, "sent");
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
		const first = payTokenIndexing(context, decision.quote, audit, approve);
		await Promise.race([started.promise, first]);
		try {
			await assert.rejects(
				payTokenIndexing(context, decision.quote, audit, approve),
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
		await click("Fund");
		assert.match(text(), /cross-tab lock required for indexing payments/);
		assert.equal(f.calls.length, 0);
	});

	it("keeps payments for the same token ID separate on mainnet and testnet", async () => {
		const main = fixture();
		const test = fixture("test");
		const testTxid = test.f.prepared.txid;
		const [token] = tokensNeedingIndex([balance]);
		const mainQuote = await quoteTokenIndexing(main.context, token);
		const testQuote = await quoteTokenIndexing(test.context, token);
		assert.equal(mainQuote.kind, "quote");
		assert.equal(testQuote.kind, "quote");
		await Promise.all([
			payTokenIndexing(main.context, mainQuote.quote, audit, approve),
			payTokenIndexing(test.context, testQuote.quote, audit, approve),
		]);
		main.f.outputs = [];
		test.f.outputs = [];
		const mainPending = await quoteTokenIndexing(main.context, token);
		const testPending = await quoteTokenIndexing(test.context, token);
		assert.equal(mainPending.kind, "pending");
		assert.equal(testPending.kind, "pending");
		assert.equal(mainPending.payment.status, "sent");
		assert.equal(testPending.payment.status, "sent");
		assert.equal(mainPending.payment.txid, txid);
		assert.equal(testPending.payment.txid, testTxid);
		assert.equal(main.f.calls.length, 2);
		assert.equal(test.f.calls.length, 2);
	});

	it("lets another wallet fund the same token without replacing the first wallet's checkpoint", async () => {
		const first = fixture();
		const second = fixture();
		second.f.account = PrivateKey.fromHex("03").toPublicKey().toString();
		const [token] = tokensNeedingIndex([balance]);
		const firstQuote = await quoteTokenIndexing(first.context, token);
		assert.equal(firstQuote.kind, "quote");
		first.f.filingFails = true;
		await assert.rejects(
			payTokenIndexing(first.context, firstQuote.quote, audit, approve),
			/could not be filed with the token index/,
		);
		const firstPayment = paymentInStorage();
		assert.equal(firstPayment?.status, "unfiled");
		// Simulate a checkpoint saved before multiple wallets were supported.
		localStorage.setItem(key, JSON.stringify(firstPayment));

		const secondQuote = await quoteTokenIndexing(second.context, token);
		assert.equal(secondQuote.kind, "quote");
		await payTokenIndexing(
			second.context,
			secondQuote.quote,
			{ ...audit, identityKey: second.f.account },
			approve,
		);
		assert.deepEqual(paymentInStorage(first.f.account), firstPayment);
		assert.equal(paymentInStorage(second.f.account)?.status, "sent");
		first.f.filingFails = false;
		await retryTokenIndexingPayment(first.context, tokenId);
		assert.equal(paymentInStorage(first.f.account)?.status, "sent");
		assert.deepEqual(
			first.f.filings,
			Array.from({ length: 2 }, () => ({ token: tokenId, tx: signedTx })),
		);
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

	it("offers a refreshed positive quote after the overlay credits a payment whose outputs stay queued", async () => {
		const { context, f } = fixture();
		await mount(context);
		await confirm();
		await click("Pay");
		await until(() => paymentInStorage()?.status === "sent");
		assert.deepEqual(f.filings, [{ token: tokenId, tx: signedTx }]);
		assert.equal(f.states.get(source), "queued");
		f.outputs = [output(20_000)];
		await click("Check again");
		await until(() => buttons("Fund").length === 1);
		assert.match(text(), /Indexing costs 0\.0002 BSV/);
		assert.equal(f.calls.length, 2);
		await confirm();
		assert.match(text(), /Total wallet debit 0\.00020075 BSV/);
		await click("Cancel");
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
