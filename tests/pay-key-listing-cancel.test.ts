import assert from "node:assert/strict";
import { afterEach, beforeEach, describe, it } from "node:test";
import { cancelTokenListing, type OneSatContext } from "@1sat/actions";
import type { OneSatServices } from "@1sat/client";
import { BSV21 } from "@1sat/templates";
import { ORDLOCK_V2_TAG } from "@1sat/types";
import {
	PrivateKey,
	Transaction,
	UnlockingScript,
	Utils,
	type WalletInterface,
	type WalletOutput,
} from "@bsv/sdk";
import { IDBFactory } from "fake-indexeddb";
import { Window } from "happy-dom";
import {
	beginMigrationRun,
	endMigrationRun,
} from "@/lib/hooks/use-pending-token-returns";
import {
	recoverSweepAuditCancels,
	startSweepAudit,
} from "@/lib/sweep-audit/recorder";
import {
	checkpointedSweepAuditStore,
	indexedDbSweepAuditStore,
	memorySweepAuditStore,
} from "@/lib/sweep-audit/store";
import { listingCancelLookup } from "@/lib/sweep-audit/use-sweep-audit";
import { emptySweepResult } from "@/lib/sweep-migration";
import {
	cancelledListingOutpoints,
	cancelPayKeyListings,
	canonicalPayKeyCancelActions,
	ListingCancelError,
	listingCancelOffer,
	type MigrationTarget,
	mergeListingsByOutpoint,
	offeredCancels,
	offeredListings,
	type PayKeyCancelActions,
	partialRunResult,
	planPayKeyCancels,
	type ReturnedToken,
	runFirstRunMigration,
	tokenGroupsWithoutOffered,
	unconfirmedTokenReturns,
	withoutOffered,
} from "@/lib/wallet/first-run-migration";
import { withLegacyBasketReads } from "@/lib/wallet/legacy-baskets";
import { listedFromWallet } from "@/lib/wallet/migration-listings";
import {
	type PayKeyTransferActions,
	PayKeyTransferIncompleteError,
	readPayKeyListings,
	transferPayKeyWallet,
} from "@/lib/wallet/pay-key-transfer";

// Fixed throwaway test keys on testnet. Nothing here signs or broadcasts:
// every SDK cancel, move and send is a fake.
const identityKey = PrivateKey.fromHex("03".repeat(32));
const identityWif = identityKey.toWif();
const payKey = PrivateKey.fromHex("01".repeat(32));
const tokenId = `${"dd".repeat(32)}_0`;
const IDENTITY = identityKey.toPublicKey().toString();

const op = (n: number) => `${n.toString(16).padStart(64, "0")}.0`;

function output(n: number, extra: Partial<WalletOutput> = {}): WalletOutput {
	return {
		outpoint: op(n),
		satoshis: 1,
		spendable: true,
		tags: [],
		customInstructions: JSON.stringify({
			protocolID: [0, "onesat"],
			keyID: op(n),
			counterparty: "self",
		}),
		...extra,
	};
}

const listedOrdinal = () => output(2, { tags: ["ordlock", "id:ord-2"] });
const listedToken = () =>
	output(3, {
		tags: [ORDLOCK_V2_TAG, `bsv21:${tokenId}`, "amt:5", "id:tok-3"],
	});

/** A pay-key wallet whose baskets the fake actions change as they run. */
function payKeyWallet(baskets: Record<string, WalletOutput[]>) {
	const store = new Map(
		Object.entries(baskets).map(([k, v]): [string, WalletOutput[]] => [
			k,
			[...v],
		]),
	);
	const remove = (outpoints: string[]) => {
		for (const [basket, outputs] of store) {
			store.set(
				basket,
				outputs.filter((o) => !outpoints.includes(o.outpoint)),
			);
		}
	};
	const add = (basket: string, o: WalletOutput) => {
		store.set(basket, [...(store.get(basket) ?? []), o]);
	};
	const wallet = {
		getPublicKey: async () => ({
			publicKey: payKey.toPublicKey().toString(),
		}),
		listOutputs: async ({
			basket,
			offset = 0,
			limit = 10,
		}: {
			basket: string;
			offset?: number;
			limit?: number;
		}) => {
			const all = store.get(basket) ?? [];
			return {
				totalOutputs: all.length,
				outputs: all.slice(offset, offset + limit),
			};
		},
	} as unknown as WalletInterface;
	const ctx = { wallet, chain: "test" } as unknown as OneSatContext;
	const current: MigrationTarget = {
		wallet,
		services: {} as OneSatServices,
		oneSatContext: ctx,
	};
	return { ctx, current, store, remove, add };
}

function identityTarget(): MigrationTarget {
	const wallet = {
		getPublicKey: async () => ({ publicKey: IDENTITY }),
	} as unknown as WalletInterface;
	return {
		wallet,
		services: {} as OneSatServices,
		oneSatContext: { wallet } as unknown as OneSatContext,
	};
}

/** Pay-key wallet with an unlisted ordinal, BSV, a listed ordinal and a listed token. */
function setup(extra: Record<string, WalletOutput[]> = {}) {
	const w = payKeyWallet({
		"1sat": [output(1), listedOrdinal(), listedToken()],
		default: [output(4, { satoshis: 5000 })],
		...extra,
	});
	const events: string[] = [];
	let moves = 0;
	const transferActions: PayKeyTransferActions = {
		move: async (_wallet, request) => {
			const outpoints = request.sources.map((s) => s.output.outpoint);
			events.push(`move ${outpoints.join(",")}`);
			w.remove(outpoints);
			return { txid: `move-${++moves}` };
		},
		sendBsv21: async () => {
			events.push("send bsv21");
			w.store.set("bsv21", []);
			return { txid: `bsv21-${++moves}` };
		},
		sendAllBsv: async () => {
			events.push("send all bsv");
			w.store.set("default", []);
			return { txid: `all-${++moves}` };
		},
	};
	// The SDK cancels return the item to the wallet, unlisted.
	const cancelActions: PayKeyCancelActions = {
		ordinal: async (_ctx, { id }) => {
			events.push(`cancel ordinal ${id}`);
			w.remove([op(2)]);
			w.add("1sat", output(20, { tags: ["id:ord-2"] }));
			return { txid: "cancel-ord" };
		},
		token: async (_ctx, { id }) => {
			events.push(`cancel token ${id}`);
			w.remove([op(3)]);
			w.add("bsv21", output(30, { tags: [`bsv21:${tokenId}`, "amt:5"] }));
			return { txid: "cancel-tok" };
		},
		// The token overlay already reports the returned output valid.
		tokenStatus: async (_ctx, id, outpoints) => {
			events.push(`overlay ${id} ${outpoints.join(",")}`);
			return outpoints.map((outpoint) => ({ outpoint, state: "valid" }));
		},
	};
	const log: string[] = [];
	const deps = {
		current: w.current,
		listings: [],
		identityWif,
		isInitialized: true,
		settleMs: 0,
		destroyWallet: async () => {
			log.push("destroy");
		},
		initializeWallet: async () => {
			log.push("init");
			return identityTarget();
		},
		persistIdentity: async () => {
			log.push("persist");
		},
		transferPayKeyWallet: (ctx: OneSatContext, wif: string) =>
			transferPayKeyWallet(ctx, wif, transferActions),
		sweep: async () => {
			log.push("sweep");
			return null;
		},
	};
	return { ...w, events, cancelActions, log, deps };
}

async function firstAttempt(deps: Parameters<typeof runFirstRunMigration>[0]) {
	try {
		await runFirstRunMigration(deps);
	} catch (error) {
		return error;
	}
	throw new Error("expected the first run to stop on listings");
}

describe("cancel listings and continue (first run)", () => {
	const originalError = console.error;
	const window = new Window();
	let priorStorage: PropertyDescriptor | undefined;
	beforeEach(() => {
		console.error = () => undefined;
		priorStorage = Object.getOwnPropertyDescriptor(globalThis, "localStorage");
		Object.defineProperty(globalThis, "localStorage", {
			configurable: true,
			value: window.localStorage,
		});
	});
	afterEach(() => {
		console.error = originalError;
		if (priorStorage)
			Object.defineProperty(globalThis, "localStorage", priorStorage);
		else Reflect.deleteProperty(globalThis, "localStorage");
	});

	it("uses the installed SDK's cancelTokenListing for token listings", () => {
		assert.equal(
			canonicalPayKeyCancelActions.token,
			cancelTokenListing.execute,
		);
	});

	it("offers to cancel when listed outputs stop the transfer", async () => {
		const { deps, log, events } = setup();
		const error = await firstAttempt(deps);
		assert.ok(error instanceof PayKeyTransferIncompleteError);
		assert.match(error.message, /still listed/);
		assert.match(error.message, /Everything is still in the current wallet/);
		// Nothing moved, so the wallet still has the BSV a cancel's fee needs.
		assert.deepEqual(events, []);
		assert.deepEqual(error.transferTxids, []);
		assert.deepEqual(log, []);

		const offer = listingCancelOffer(error);
		assert.ok(offer);
		assert.deepEqual(
			offer.plan.cancel.map((l) => [l.outpoint, l.id, l.token]),
			[
				[op(2), "ord-2", null],
				[op(3), "tok-3", "bsv21"],
			],
		);
		assert.deepEqual(offer.plan.stay, []);
		assert.match(offer.message, /2 listings stopped the upgrade/);
		assert.ok(offer.message.includes(op(2)) && offer.message.includes(op(3)));
	});

	it("cancels ordinals and tokens, records every cancel txid, retries and continues", async () => {
		const { deps, log, events, cancelActions } = setup();
		const offer = listingCancelOffer(await firstAttempt(deps));
		assert.ok(offer);
		const before = events.length;

		const store = memorySweepAuditStore();
		const trail = startSweepAudit(
			{
				identityKey: IDENTITY,
				kind: "migration",
				chain: "test",
				app: { version: "0.0.1", commit: "test" },
				sources: [],
				destination: "This wallet",
				scan: [],
				planLeftBehind: [],
			},
			{ store, newId: () => "retry" },
		);
		const run = await runFirstRunMigration({
			...deps,
			listings: [],
			payKeyCancels: offer.plan,
			payKeyCancelActions: {
				...cancelActions,
				ordinal: async (ctx, input) => {
					const attemptLabel = trail.record().listingCancels?.[0].attemptLabel;
					assert.ok(attemptLabel);
					assert.deepEqual(trail.record().listingCancels, [
						{ outpoint: op(2), attemptLabel },
					]);
					return cancelActions.ordinal(ctx, input);
				},
				token: async (ctx, input) => {
					const attemptLabel = trail.record().listingCancels?.[1].attemptLabel;
					assert.ok(attemptLabel);
					assert.deepEqual(trail.record().listingCancels, [
						{ outpoint: op(2), txid: "cancel-ord" },
						{
							outpoint: op(3),
							tokenReturn: offer.plan.cancel[1],
							attemptLabel,
						},
					]);
					assert.ok(cancelActions.token);
					return cancelActions.token(ctx, input);
				},
				tokenStatus: async (ctx, id, outpoints) => {
					assert.deepEqual(trail.record().txids.cancel, [
						"cancel-ord",
						"cancel-tok",
					]);
					assert.ok(cancelActions.tokenStatus);
					return cancelActions.tokenStatus(ctx, id, outpoints);
				},
			},
			onStage: (stage) => trail.stage(stage),
			onCancelled: trail.cancelled,
			onCancelStarted: trail.cancelStarted,
		});

		const retry = events.slice(before);
		// Both cancels run before anything else moves in this run.
		assert.deepEqual(retry.slice(0, 3), [
			"cancel ordinal ord-2",
			"cancel token tok-3",
			`overlay ${tokenId} cancel-tok.0`,
		]);
		assert.ok(
			retry.some((e) => e.startsWith("move") && e.includes(op(20))),
			"the returned ordinal moves",
		);
		assert.ok(retry.includes("send bsv21"), "the returned token moves");
		assert.deepEqual(run.cancelTxids, ["cancel-ord", "cancel-tok"]);
		assert.ok(run.transferTxids.length > 0);
		assert.deepEqual(log, ["persist", "destroy", "init", "sweep"]);

		trail.finish({
			...emptySweepResult(),
			cancelTxids: run.cancelTxids,
			transferTxids: run.transferTxids,
		});
		await trail.flushed();
		const record = await store.get(IDENTITY, "retry");
		assert.deepEqual(record?.txids.cancel, ["cancel-ord", "cancel-tok"]);
		assert.deepEqual(record?.txids.transfer, run.transferTxids);
		assert.ok(record?.stages.some((s) => s.stage === "cancel"));
	});

	it("sends only inventory ordinals to the ordinal canceller and offers the listed BSV-21", async () => {
		const bsv20 = output(5, { tags: [ORDLOCK_V2_TAG, "bsv20:PEPE"] });
		const inventory = [listedOrdinal(), listedToken(), bsv20];
		const w = setup({ "1sat": inventory });
		const error = await firstAttempt({
			...w.deps,
			listings: listedFromWallet(inventory),
			cancelListings: async (_ctx, listings) => {
				assert.deepEqual(
					listings.map((l) => l.outpoint),
					[op(2)],
				);
				w.remove([op(2)]);
				return { ok: true, txids: ["cancel-ord"], errors: [] };
			},
		});
		assert.ok(error instanceof PayKeyTransferIncompleteError);
		assert.ok(error.message.includes(op(5)));
		assert.match(error.message, /BSV-20 listing/);
		const offer = listingCancelOffer(error);
		assert.ok(offer);
		assert.deepEqual(
			offer.plan.cancel.map((l) => l.outpoint),
			[op(3)],
		);
		assert.deepEqual(
			offer.plan.stay.map((s) => s.listing.outpoint),
			[op(5)],
		);
		assert.deepEqual(error.cancelTxids, ["cancel-ord"]);
		assert.deepEqual(w.events, []);
		assert.deepEqual(w.log, []);
	});

	it("stops on a failed cancel, names the listing and keeps the earlier txids", async () => {
		const { deps, log, events, cancelActions } = setup();
		const offer = listingCancelOffer(await firstAttempt(deps));
		assert.ok(offer);
		const before = events.length;
		const failing: PayKeyCancelActions = {
			...cancelActions,
			token: async () => ({ error: "token-not-active" }),
		};

		let caught: unknown;
		try {
			await runFirstRunMigration({
				...deps,
				listings: [],
				payKeyCancels: offer.plan,
				payKeyCancelActions: failing,
			});
		} catch (error) {
			caught = error;
		}
		assert.ok(caught instanceof ListingCancelError);
		assert.match(
			caught.message,
			new RegExp(`Listing ${op(3)}: token-not-active`),
		);
		assert.match(caught.message, /1 of 2 not cancelled/);
		assert.match(caught.message, /Cancelled 1: cancel-ord/);
		assert.deepEqual(caught.cancelTxids, ["cancel-ord"]);
		assert.deepEqual(
			events.slice(before),
			["cancel ordinal ord-2"],
			"nothing moved after the failed cancel",
		);
		assert.deepEqual(log, []);

		const store = memorySweepAuditStore();
		const trail = startSweepAudit(
			{
				identityKey: IDENTITY,
				kind: "migration",
				chain: "test",
				app: { version: "0.0.1", commit: "test" },
				sources: [],
				destination: "This wallet",
				scan: [],
				planLeftBehind: [],
			},
			{ store, newId: () => "failed" },
		);
		trail.fail(caught, partialRunResult(caught));
		await trail.flushed();
		const record = await store.get(IDENTITY, "failed");
		assert.deepEqual(record?.txids.cancel, ["cancel-ord"]);
		assert.match(record?.failure ?? "", /token-not-active/);
	});

	it("names every listing it did not try after a cancel throws, with the real cause", async () => {
		const { deps, events, cancelActions } = setup();
		const offer = listingCancelOffer(await firstAttempt(deps));
		assert.ok(offer);
		const before = events.length;
		const throwing: PayKeyCancelActions = {
			...cancelActions,
			ordinal: async () => {
				throw new Error("cancel broadcast failed: missing inputs");
			},
		};
		await assert.rejects(
			runFirstRunMigration({
				...deps,
				listings: [],
				payKeyCancels: offer.plan,
				payKeyCancelActions: throwing,
			}),
			(error: unknown) => {
				assert.ok(error instanceof ListingCancelError);
				assert.doesNotMatch(error.message, /declined/);
				assert.match(error.message, /cancel broadcast failed: missing inputs/);
				assert.match(
					error.message,
					new RegExp(`Listing ${op(3)}: not tried, an earlier cancel failed`),
				);
				assert.match(error.message, /2 of 2 not cancelled/);
				assert.deepEqual(error.cancelTxids, []);
				return true;
			},
		);
		assert.deepEqual(events.slice(before), []);
	});

	it("says the wallet declined when the person said no", async () => {
		const { deps, cancelActions } = setup();
		const offer = listingCancelOffer(await firstAttempt(deps));
		assert.ok(offer);
		await assert.rejects(
			runFirstRunMigration({
				...deps,
				listings: [],
				payKeyCancels: offer.plan,
				payKeyCancelActions: {
					...cancelActions,
					ordinal: async () => {
						throw new Error(
							"1Sat permission module: user rejected the transaction.",
						);
					},
				},
			}),
			/the wallet declined the cancel/,
		);
	});

	it("names token listings and leaves them when the SDK has no cancelTokenListing", async () => {
		const { deps, events, cancelActions } = setup();
		const error = await firstAttempt(deps);
		const noTokenCancel: PayKeyCancelActions = {
			ordinal: cancelActions.ordinal,
		};
		const offer = listingCancelOffer(error, noTokenCancel);
		assert.ok(offer);
		assert.deepEqual(
			offer.plan.cancel.map((l) => l.outpoint),
			[op(2)],
		);
		assert.deepEqual(
			offer.plan.stay.map((s) => s.listing.outpoint),
			[op(3)],
		);
		assert.match(offer.message, /These stay listed/);
		assert.ok(offer.message.includes(op(3)));
		assert.match(offer.message, /can't cancel token listings/);

		const before = events.length;
		await assert.rejects(
			runFirstRunMigration({
				...deps,
				listings: [],
				payKeyCancels: offer.plan,
				payKeyCancelActions: noTokenCancel,
			}),
			(retry: unknown) => {
				assert.ok(retry instanceof PayKeyTransferIncompleteError);
				assert.deepEqual(
					retry.left.map((l) => l.outpoint),
					[op(3)],
				);
				assert.match(
					retry.message,
					/still listed: a token listing, and this version can't cancel token listings/,
				);
				assert.ok(retry.message.includes(op(3)));
				assert.deepEqual(retry.cancelTxids, ["cancel-ord"]);
				return true;
			},
		);
		// The token listing is still open, so nothing moves.
		assert.deepEqual(events.slice(before), ["cancel ordinal ord-2"]);
	});

	it("recovers an interrupted token cancel and waits for its overlay return", async () => {
		const source = new Transaction();
		const tokenScript = BSV21.transfer(tokenId, 5n).lock();
		source.addOutput({ satoshis: 1, lockingScript: tokenScript });
		const sourceId = source.id("hex");
		const listingOutpoint = `${sourceId}.0`;
		const { deps, ctx, cancelActions, events, remove } = setup({
			"1sat": [output(1), { ...listedToken(), outpoint: listingOutpoint }],
		});
		const offer = listingCancelOffer(await firstAttempt(deps));
		assert.ok(offer);
		const store = memorySweepAuditStore();
		const root = payKey.toPublicKey().toString();
		const trail = startSweepAudit(
			{
				identityKey: IDENTITY,
				kind: "migration",
				chain: "test",
				app: { version: "0.0.1", commit: "test" },
				sources: [],
				destination: "This wallet",
				scan: [],
				planLeftBehind: [],
			},
			{ store, cancelWalletKey: root },
		);
		const spend = new Transaction();
		spend.addInput({
			sourceTXID: sourceId,
			sourceOutputIndex: 0,
			unlockingScript: UnlockingScript.fromASM(
				`6f6c323a63616e63656c 30 ${root} OP_1`,
			),
		});
		spend.addOutput({ satoshis: 1, lockingScript: tokenScript });
		const txid = spend.id("hex");
		await trail.cancelStarted(listingOutpoint, offer.plan.cancel[0]);
		remove([listingOutpoint]);
		assert.deepEqual(trail.record().txids.cancel, []);
		assert.equal(
			trail.record().listingCancels?.[0].tokenReturn?.tokenId,
			tokenId,
		);
		const interrupted = trail.record();
		trail.fail(new Error("test page closed"));
		await trail.flushed();
		// Older checkpoints did not include the token listing details.
		await store.put({
			...interrupted,
			listingCancels: [{ outpoint: listingOutpoint, txid: null }],
		});

		let indexed = false;
		const lookup = listingCancelLookup(
			{
				...ctx,
				services: {
					txo: {
						getSpend: async () => (indexed ? txid : null),
						get: async () => ({}),
					},
					beef: {
						getRawTx: async (id: string) =>
							Uint8Array.from((id === sourceId ? source : spend).toBinary()),
					},
				},
			} as unknown as OneSatContext,
			root,
		);
		const pending: ReturnedToken[] = [];
		const recover = () =>
			recoverSweepAuditCancels(store, IDENTITY, "test", lookup, (token) => {
				pending.push(token);
				return true;
			});
		assert.deepEqual(await recover(), [listingOutpoint]);
		indexed = true;
		assert.deepEqual(await recover(), []);
		assert.deepEqual(await recover(), []);
		assert.deepEqual(
			pending.map((token) => token.txid),
			[txid],
		);
		assert.deepEqual((await store.get(IDENTITY, trail.id))?.txids.cancel, []);
		assert.equal(
			(await store.get(IDENTITY, trail.id))?.listingCancels?.[0]
				.outsideCancelTxid,
			txid,
		);

		let checks = 0;
		await runFirstRunMigration({
			...deps,
			awaitTokens: pending,
			tokenIndexWait: { tries: 2, delayMs: 0 },
			payKeyCancelActions: {
				...cancelActions,
				tokenStatus: async (_ctx, id, outpoints) => {
					assert.equal(id, tokenId);
					assert.deepEqual(outpoints, [`${txid}.0`]);
					assert.deepEqual(events, []);
					return [
						{
							outpoint: outpoints[0],
							state: ++checks === 1 ? "queued" : "valid",
						},
					];
				},
			},
		});
		assert.equal(checks, 2);
		assert.ok(events.some((event) => event.startsWith("move ")));
	});

	it("keeps broadcast transfer txids in the audit when the pre-BSV read fails", async () => {
		const { current, deps, events } = setup({ "1sat": [output(1)] });
		const listOutputs = current.wallet.listOutputs;
		current.wallet.listOutputs = async (args) => {
			if (events.some((event) => event.startsWith("move "))) {
				throw new Error("inventory unavailable");
			}
			return listOutputs(args);
		};
		const error = await firstAttempt(deps);
		assert.match(
			error instanceof Error ? error.message : "",
			/inventory unavailable/,
		);
		assert.deepEqual(partialRunResult(error as Error)?.transferTxids, [
			"move-1",
		]);
		assert.deepEqual(events, [`move ${op(1)}`]);
	});

	it("waits for the token overlay to index a returned token before moving", async () => {
		const { deps, events, cancelActions } = setup();
		const offer = listingCancelOffer(await firstAttempt(deps));
		assert.ok(offer);
		assert.equal(offer.plan.cancel[1]?.tokenId, tokenId);
		let checks = 0;
		const run = await runFirstRunMigration({
			...deps,
			listings: [],
			payKeyCancels: offer.plan,
			payKeyCancelActions: {
				...cancelActions,
				tokenStatus: async (_ctx, _id, outpoints) => {
					checks++;
					return outpoints.map((outpoint) => ({
						outpoint,
						state: checks < 3 ? "queued" : "valid",
					}));
				},
			},
			tokenIndexWait: { tries: 5, delayMs: 0 },
		});
		assert.equal(checks, 3);
		assert.deepEqual(run.cancelTxids, ["cancel-ord", "cancel-tok"]);
		assert.ok(events.includes("send bsv21"));
	});

	it("stops before anything moves when the overlay never confirms the returned token", async () => {
		const { deps, events, log, cancelActions } = setup();
		const offer = listingCancelOffer(await firstAttempt(deps));
		assert.ok(offer);
		const before = events.length;
		let caught: unknown;
		try {
			await runFirstRunMigration({
				...deps,
				listings: [],
				payKeyCancels: offer.plan,
				payKeyCancelActions: {
					...cancelActions,
					tokenStatus: async (_ctx, _id, outpoints) =>
						outpoints.map((outpoint) => ({ outpoint, state: "queued" })),
				},
				tokenIndexWait: { tries: 2, delayMs: 0 },
			});
		} catch (error) {
			caught = error;
		}
		assert.ok(caught instanceof Error);
		assert.match(caught.message, /cancel-tok\.0: queued/);
		assert.match(caught.message, /Nothing else was moved/);
		assert.deepEqual(events.slice(before), [
			"cancel ordinal ord-2",
			"cancel token tok-3",
		]);
		assert.deepEqual(log, []);
		assert.deepEqual(partialRunResult(caught)?.cancelTxids, [
			"cancel-ord",
			"cancel-tok",
		]);
	});

	it("waits again on the next run for a returned token the overlay had not confirmed", async () => {
		const { deps, events, log, cancelActions } = setup();
		const offer = listingCancelOffer(await firstAttempt(deps));
		assert.ok(offer);
		let state = "queued";
		const actions: PayKeyCancelActions = {
			...cancelActions,
			tokenStatus: async (_ctx, _id, outpoints) =>
				outpoints.map((outpoint) => ({ outpoint, state })),
		};
		const timedOut = await firstAttempt({
			...deps,
			listings: [],
			payKeyCancels: offer.plan,
			payKeyCancelActions: actions,
			tokenIndexWait: { tries: 1, delayMs: 0 },
		});
		const pending = unconfirmedTokenReturns(timedOut) ?? [];
		assert.deepEqual(
			pending.map((t) => t.txid),
			["cancel-tok"],
		);

		// "Try again" too early: the listings are gone, the token still queued.
		const before = events.length;
		const early = await firstAttempt({
			...deps,
			payKeyCancelActions: actions,
			awaitTokens: pending,
			tokenIndexWait: { tries: 1, delayMs: 0 },
		});
		assert.match(String(early), /hasn't confirmed the returned tokens/);
		assert.ok(
			!events
				.slice(before)
				.some((e) => e.startsWith("move") || e.startsWith("send")),
			"no BSV left the wallet while the token was queued",
		);
		assert.deepEqual(unconfirmedTokenReturns(early), pending);
		// An error from anywhere else says nothing about pending returns.
		assert.equal(unconfirmedTokenReturns(new Error("other")), null);

		// Once indexed, the run continues and moves the token.
		state = "valid";
		const run = await runFirstRunMigration({
			...deps,
			payKeyCancelActions: actions,
			awaitTokens: pending,
		});
		assert.ok(events.includes("send bsv21"));
		assert.ok(run.transferTxids.length > 0);
		assert.deepEqual(log, ["persist", "destroy", "init", "sweep"]);
	});

	it("saves a returned token before waiting, and stops if it can't be saved", async () => {
		const { deps, cancelActions } = setup();
		const offer = listingCancelOffer(await firstAttempt(deps));
		assert.ok(offer);
		const saved: string[][] = [];
		await runFirstRunMigration({
			...deps,
			listings: [],
			payKeyCancels: offer.plan,
			payKeyCancelActions: {
				...cancelActions,
				tokenStatus: async (ctx, id, outpoints) => {
					assert.deepEqual(saved, [["cancel-tok"]], "saved before the wait");
					return cancelActions.tokenStatus?.(ctx, id, outpoints) ?? [];
				},
			},
			savePendingTokens: (pending) => {
				saved.push(pending.map((t) => t.txid));
				return true;
			},
		});

		const w = setup();
		const offer2 = listingCancelOffer(await firstAttempt(w.deps));
		assert.ok(offer2);
		const before = w.events.length;
		await assert.rejects(
			runFirstRunMigration({
				...w.deps,
				listings: [],
				payKeyCancels: offer2.plan,
				payKeyCancelActions: w.cancelActions,
				savePendingTokens: () => false,
			}),
			/couldn't save a note to check the returned tokens \(cancel-tok\) on the next run\. Nothing else was moved/,
		);
		assert.ok(
			!w.events
				.slice(before)
				.some((e) => e.startsWith("move") || e.startsWith("send")),
		);
		assert.deepEqual(w.log, []);
	});

	it("does not wait on a returned token that was already spent", async () => {
		const { deps, cancelActions } = setup();
		const offer = listingCancelOffer(await firstAttempt(deps));
		assert.ok(offer);
		const run = await runFirstRunMigration({
			...deps,
			listings: [],
			payKeyCancels: offer.plan,
			payKeyCancelActions: {
				...cancelActions,
				tokenStatus: async (_ctx, _id, outpoints) =>
					outpoints.map((outpoint) => ({ outpoint, state: "spent" })),
			},
			tokenIndexWait: { tries: 1, delayMs: 0 },
		});
		assert.deepEqual(run.cancelTxids, ["cancel-ord", "cancel-tok"]);
	});

	it("saves a token cancel as soon as it goes through, before the next cancel", async () => {
		const { deps, cancelActions } = setup();
		const offer = listingCancelOffer(await firstAttempt(deps));
		assert.ok(offer);
		const tokenFirst = {
			...offer.plan,
			cancel: [...offer.plan.cancel].reverse(),
		};
		const saved: string[][] = [];
		const error = await firstAttempt({
			...deps,
			listings: [],
			payKeyCancels: tokenFirst,
			savePendingTokens: (pending) => {
				saved.push(pending.map((t) => t.txid));
				return true;
			},
			payKeyCancelActions: {
				...cancelActions,
				ordinal: async () => {
					assert.deepEqual(saved, [["cancel-tok"]], "saved before this cancel");
					return { error: "missing-custom-instructions" };
				},
			},
		});
		assert.ok(error instanceof ListingCancelError);
		assert.deepEqual(
			(unconfirmedTokenReturns(error) ?? []).map((t) => t.txid),
			["cancel-tok"],
		);
		assert.deepEqual(cancelledListingOutpoints(error), [op(3)]);

		// A save that fails stops before the next cancel and names what's left.
		const w = setup();
		const offer2 = listingCancelOffer(await firstAttempt(w.deps));
		assert.ok(offer2);
		const before = w.events.length;
		await assert.rejects(
			runFirstRunMigration({
				...w.deps,
				listings: [],
				payKeyCancels: {
					...offer2.plan,
					cancel: [...offer2.plan.cancel].reverse(),
				},
				payKeyCancelActions: w.cancelActions,
				savePendingTokens: () => false,
			}),
			new RegExp(`1 listing not cancelled yet: ${op(2)}`),
		);
		assert.deepEqual(w.events.slice(before), ["cancel token tok-3"]);
	});

	it("leaves BSV-20 listings in place: the SDK cancel would return them untracked", async () => {
		const bsv20 = output(6, {
			tags: ["ordlock", "type:application/bsv-20", "id:b20-6"],
		});
		const w = setup({ "1sat": [output(1), listedOrdinal(), bsv20] });
		const error = await firstAttempt(w.deps);
		assert.ok(error instanceof PayKeyTransferIncompleteError);
		// The blocker says why, also when no cancel is offered for it.
		assert.match(
			error.left.find((l) => l.outpoint === op(6))?.reason ?? "",
			/still listed: a BSV-20 listing/,
		);
		const offer = listingCancelOffer(error);
		assert.ok(offer);
		assert.deepEqual(
			offer.plan.cancel.map((l) => l.outpoint),
			[op(2)],
		);
		assert.equal(offer.plan.stay[0]?.listing.token, "bsv20");
		assert.match(offer.message, /BSV-20 listing/);
		await assert.rejects(
			runFirstRunMigration({
				...w.deps,
				listings: [],
				payKeyCancels: offer.plan,
				payKeyCancelActions: w.cancelActions,
			}),
			PayKeyTransferIncompleteError,
		);
		assert.ok(!w.events.some((e) => e.startsWith("cancel token")));
		assert.ok(!w.events.some((e) => e.startsWith("move")));
	});

	it("keeps the cancel and move txids when a later stage fails", async () => {
		const { deps, cancelActions } = setup();
		const offer = listingCancelOffer(await firstAttempt(deps));
		assert.ok(offer);
		let caught: unknown;
		try {
			await runFirstRunMigration({
				...deps,
				listings: [],
				payKeyCancels: offer.plan,
				payKeyCancelActions: cancelActions,
				persistIdentity: async () => {
					throw new Error("Failed to re-encrypt wallet.");
				},
			});
		} catch (error) {
			caught = error;
		}
		assert.ok(caught instanceof Error);
		assert.match(caught.message, /Failed to re-encrypt wallet/);
		const partial = partialRunResult(caught);
		assert.deepEqual(partial?.cancelTxids, ["cancel-ord", "cancel-tok"]);
		assert.ok((partial?.transferTxids.length ?? 0) > 0);
	});

	it("shows each listing once when legacy basket names repeat it", () => {
		const twice = new PayKeyTransferIncompleteError(
			[
				{
					basket: "1sat",
					outpoint: op(2),
					reason: "still listed",
					listing: { basket: "1sat", outpoint: op(2), id: "a", token: null },
				},
				{
					basket: "ordinals",
					outpoint: op(2),
					reason: "still listed",
					listing: {
						basket: "ordinals",
						outpoint: op(2),
						id: "a",
						token: null,
					},
				},
			],
			[],
			[],
		);
		const offer = listingCancelOffer(twice);
		assert.ok(offer);
		assert.deepEqual(
			offer.plan.cancel.map((l) => [l.basket, l.outpoint]),
			[["1sat", op(2)]],
		);
		assert.deepEqual(offer.plan.stay, []);
	});

	it("reads a decline the SDK returns as text", async () => {
		const { deps, cancelActions } = setup();
		const offer = listingCancelOffer(await firstAttempt(deps));
		assert.ok(offer);
		await assert.rejects(
			runFirstRunMigration({
				...deps,
				listings: [],
				payKeyCancels: offer.plan,
				payKeyCancelActions: {
					...cancelActions,
					ordinal: async () => ({ error: "Permission denied." }),
				},
			}),
			/the wallet declined the cancel/,
		);
	});

	it("runs unchanged when nothing is listed", async () => {
		const w = setup({
			"p 1sat bsv20": [output(5, { tags: ["bsv20:PEPE", "amt:2"] })],
		});
		w.remove([op(2), op(3)]);
		w.ctx.wallet = withLegacyBasketReads(w.ctx.wallet);
		const run = await runFirstRunMigration(w.deps);
		assert.deepEqual(run.cancelTxids, []);
		assert.deepEqual(w.events, [
			`move ${op(1)}`,
			`move ${op(5)}`,
			"send all bsv",
		]);
		assert.deepEqual(w.log, ["persist", "destroy", "init", "sweep"]);
	});

	it("names every BSV-20 listing in the error and any cancel offer", async () => {
		const blockers = [10, 11, 12, 13].map((n) =>
			output(n, { tags: ["ordlock", "bsv20:PEPE", "amt:2"] }),
		);
		const { deps, add } = setup({ "1sat": blockers });
		const error = await firstAttempt(deps);
		assert.ok(error instanceof PayKeyTransferIncompleteError);
		assert.equal(listingCancelOffer(error), null);
		for (const blocker of blockers)
			assert.ok(error.message.includes(blocker.outpoint));

		add("1sat", listedOrdinal());
		const mixed = await firstAttempt(deps);
		const offer = listingCancelOffer(mixed);
		assert.ok(offer);
		for (const blocker of blockers)
			assert.ok(offer.message.includes(blocker.outpoint));
	});

	for (const indexedDbWorks of [true, false]) {
		it(`requires a committed checkpoint before cancel (IndexedDB works: ${indexedDbWorks})`, async () => {
			const { ctx } = setup();
			let labels: string[] | undefined;
			ctx.wallet.createAction = async (args) => {
				labels = args.labels;
				return { txid: "cancelled" };
			};
			const listing = (await readPayKeyListings(ctx.wallet))[0];
			const indexedDb = indexedDbSweepAuditStore(new IDBFactory());
			const started = Promise.withResolvers<void>();
			const commit = Promise.withResolvers<void>();
			const store = checkpointedSweepAuditStore(
				{
					...indexedDb,
					async put(record) {
						if (record.listingCancels?.length) {
							started.resolve();
							await commit.promise;
							if (!indexedDbWorks) throw new Error("IndexedDB unavailable");
						}
						await indexedDb.put(record);
					},
				},
				() => {
					throw new Error("localStorage unavailable");
				},
			);
			const trail = startSweepAudit(
				{
					identityKey: IDENTITY,
					kind: "migration",
					chain: "test",
					app: { version: "0.0.1", commit: "test" },
					sources: [],
					destination: "This wallet",
					scan: [],
					planLeftBehind: [],
				},
				{ store },
			);
			let sent = false;
			const cancelling = cancelPayKeyListings(
				ctx,
				[listing],
				{
					ordinal: async (cancelCtx) => {
						sent = true;
						const saved = await indexedDb.get(IDENTITY, trail.id);
						assert.equal(saved?.listingCancels?.[0].outpoint, listing.outpoint);
						const label = saved?.listingCancels?.[0].attemptLabel;
						assert.ok(label);
						await cancelCtx.wallet.createAction({
							description: "Cancel listing",
							labels: ["existing"],
						});
						assert.deepEqual(labels, ["existing", label]);
						return { txid: "cancelled" };
					},
				},
				undefined,
				trail.cancelStarted,
				trail.cancelFailed,
			);
			await started.promise;
			assert.equal(sent, false);
			commit.resolve();
			const result = await cancelling;
			assert.equal(sent, indexedDbWorks);
			if (indexedDbWorks) assert.deepEqual(result.txids, ["cancelled"]);
			else
				assert.match(
					result.errors.join(" "),
					/Couldn't save the listing cancel checkpoint/,
				);
			trail.finish(null);
			await trail.flushed();
		});
	}

	it("offers nothing when something other than a listing is left", async () => {
		const { deps, remove } = setup({ lock: [output(5, { satoshis: 1000 })] });
		remove([op(2), op(3)]);
		const error = await firstAttempt(deps);
		assert.ok(error instanceof PayKeyTransferIncompleteError);
		assert.equal(listingCancelOffer(error), null);
		assert.equal(listingCancelOffer(new Error("other")), null);
	});

	it("leaves listings outside the ordinals basket in place, named", () => {
		const plan = planPayKeyCancels([
			{ basket: "bsv21", outpoint: op(7), id: "x", token: "bsv21" },
			{ basket: "1sat", outpoint: op(8), id: "y", token: null },
		]);
		assert.deepEqual(
			plan.cancel.map((l) => l.outpoint),
			[op(8)],
		);
		assert.match(plan.stay[0]?.reason ?? "", /"bsv21" basket/);
		assert.deepEqual(offeredCancels(plan), [
			{ outpoint: op(8), id: "y", source: "wallet" },
		]);
		assert.deepEqual(
			offeredListings(plan).map((l) => l.outpoint),
			[op(8), op(7)],
		);
		// The legacy sweep skips what the offer cancels, in either outpoint form.
		const [txid] = op(8).split(".");
		assert.deepEqual(
			withoutOffered(
				[{ outpoint: `${txid}_0` }, { outpoint: op(9) }],
				plan,
			).map((o) => o.outpoint),
			[op(9)],
		);
		// Token groups too, and listings an earlier attempt cancelled.
		const groups = tokenGroupsWithoutOffered(
			[
				{ tick: "A", outputs: [{ outpoint: op(8) }, { outpoint: op(10) }] },
				{ tick: "B", outputs: [{ outpoint: `${op(11).split(".")[0]}_0` }] },
			],
			plan,
			[op(11)],
		);
		assert.deepEqual(groups, [{ tick: "A", outputs: [{ outpoint: op(10) }] }]);
		// The audit counts a listing once, whatever its outpoint spelling.
		assert.equal(
			mergeListingsByOutpoint(
				[{ outpoint: `${txid}_0`, id: null, source: "legacy" }],
				offeredCancels(plan),
			).length,
			1,
		);
	});

	it("reads a BSV-21 token id kept only in encrypted metadata", async () => {
		const plain = JSON.stringify({ id: tokenId, amt: "5" });
		const sealed = Utils.toBase64(Utils.toArray("sealed", "utf8"));
		const wallet = {
			listOutputs: async ({ basket }: { basket: string }) =>
				basket === "1sat"
					? {
							totalOutputs: 1,
							outputs: [
								output(3, {
									tags: ["ordlock", "type:application/bsv-20", "id:tok-3"],
									customInstructions: sealed,
								}),
							],
						}
					: { totalOutputs: 0, outputs: [] },
			decrypt: async () => ({ plaintext: Utils.toArray(plain, "utf8") }),
		} as unknown as WalletInterface;
		const [listing] = await readPayKeyListings(wallet);
		assert.equal(listing?.token, "bsv21");
		assert.equal(listing?.tokenId, tokenId);
	});

	it("lets one run at a time go for a wallet in this tab", () => {
		assert.equal(beginMigrationRun("k1"), true);
		assert.equal(beginMigrationRun("k1"), false);
		endMigrationRun("k1");
		assert.equal(beginMigrationRun("k1"), true);
		endMigrationRun("k1");
	});

	it("remembers the step-1 listings it cancelled, also when one fails", async () => {
		const a = { outpoint: op(40), id: "a", source: "wallet" as const };
		const b = { outpoint: op(41), id: "b", source: "wallet" as const };
		const items = [
			output(40, { tags: ["ordlock"] }),
			output(41, { tags: ["ordlock"] }),
		];
		const { deps } = setup({ "1sat": items });
		// Step 1 succeeds, then the open pay-key listings stop the run.
		const stopped = await firstAttempt({
			...deps,
			listings: [a],
			cancelListings: async () => ({ ok: true, txids: ["c-a"], errors: [] }),
		});
		assert.ok(stopped instanceof PayKeyTransferIncompleteError);
		assert.deepEqual(cancelledListingOutpoints(stopped), [a.outpoint]);
		assert.deepEqual(stopped.cancelTxids, ["c-a"]);

		const failed = await firstAttempt({
			...deps,
			listings: [a, b],
			cancelListings: async () => ({
				ok: false,
				txids: ["c-a"],
				errors: [`Listing ${b.outpoint}: declined`],
				cancelled: [a.outpoint],
			}),
		});
		assert.ok(failed instanceof ListingCancelError);
		assert.deepEqual(cancelledListingOutpoints(failed), [a.outpoint]);
	});

	it("retries a cached wallet plan without cancelling already-spent outpoints", async () => {
		const first = listedOrdinal();
		const second = output(5, { tags: ["ordlock"] });
		const inventory = [first, second];
		const w = setup({ "1sat": inventory });
		const listings = listedFromWallet(inventory);
		const failed = await firstAttempt({
			...w.deps,
			listings,
			cancelListings: async (_ctx, selected) => {
				assert.deepEqual(selected, listings);
				w.remove([first.outpoint]);
				return {
					ok: false,
					txids: ["first-cancel"],
					errors: ["declined"],
					cancelled: [first.outpoint],
				};
			},
		});
		assert.ok(failed instanceof ListingCancelError);

		const run = await runFirstRunMigration({
			...w.deps,
			listings,
			cancelListings: async (_ctx, selected) => {
				assert.deepEqual(selected, [listings[1]]);
				w.remove([second.outpoint]);
				return { ok: true, txids: ["second-cancel"], errors: [] };
			},
		});
		assert.deepEqual(run.cancelTxids, ["second-cancel"]);
		assert.deepEqual(w.log, ["persist", "destroy", "init", "sweep"]);
	});

	it("waits for a return another tab saved before the move", async () => {
		const w = setup();
		w.remove([op(2), op(3)]);
		const late = {
			txid: "late-tx",
			listing: {
				basket: "1sat",
				outpoint: op(50),
				id: "late",
				token: "bsv21" as const,
				tokenId,
			},
		};
		const checked: string[] = [];
		await assert.rejects(
			runFirstRunMigration({
				...w.deps,
				readPendingTokens: () => [late],
				payKeyCancelActions: {
					...w.cancelActions,
					tokenStatus: async (_ctx, _id, outpoints) => {
						checked.push(...outpoints);
						return outpoints.map((outpoint) => ({ outpoint, state: "queued" }));
					},
				},
				tokenIndexWait: { tries: 1, delayMs: 0 },
			}),
			/late-tx\.0: queued/,
		);
		assert.deepEqual(checked, ["late-tx.0"]);
		assert.ok(
			!w.events.some((e) => e.startsWith("move") || e.startsWith("send")),
		);
	});

	it("reads pending returns again after each wait", async () => {
		const w = setup();
		w.remove([op(2), op(3)]);
		const ret = (txid: string) => ({
			txid,
			listing: {
				basket: "1sat",
				outpoint: op(60),
				id: txid,
				token: "bsv21" as const,
				tokenId,
			},
		});
		let reads = 0;
		const checked: string[] = [];
		await runFirstRunMigration({
			...w.deps,
			// A second return shows up while the first is being waited for.
			readPendingTokens: () =>
				++reads === 1 ? [ret("t1")] : [ret("t1"), ret("t2")],
			payKeyCancelActions: {
				...w.cancelActions,
				tokenStatus: async (_ctx, _id, outpoints) => {
					checked.push(...outpoints);
					return outpoints.map((outpoint) => ({ outpoint, state: "valid" }));
				},
			},
		});
		assert.deepEqual(checked, ["t1.0", "t2.0"]);
	});
});
