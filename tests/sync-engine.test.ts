import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { join } from "node:path";
import { describe, it, mock } from "node:test";
import type { OneSatContext } from "@1sat/actions";
import type { PeerMessage } from "@bsv/message-box-client";
import {
	LockingScript,
	Transaction,
	Utils,
	type WalletInterface,
} from "@bsv/sdk";
import type { InboxReceipt } from "@/lib/wallet/arrival-alerts";
import { syncDeliveryInbox } from "@/lib/wallet/sync-delivery-inbox";
import {
	createSyncCoordinator,
	type SyncTaskName,
	type SyncTasksState,
	shouldRunOwnedSync,
	startPaymentInboxPolling,
} from "@/providers/hooks/use-sync-engine";

const resolvedJobs = (run: (name: SyncTaskName) => Promise<void>) => ({
	addresses: async () => {
		await run("addresses");
		return { processed: 1, failed: 0 };
	},
	payments: async () => {
		await run("payments");
		return { processed: 2, failed: 0 };
	},
	cosignDeliveries: async () => {
		await run("cosignDeliveries");
		return { processed: 3, failed: 0 };
	},
	handleInbox: async () => {
		await run("handleInbox");
		return { processed: 4, failed: 0 };
	},
});

describe("wallet sync coordinator", () => {
	it("keeps automatic and manual runs single-flight", async () => {
		let release = () => {};
		const blocked = new Promise<void>((resolve) => {
			release = resolve;
		});
		let calls = 0;
		const coordinator = createSyncCoordinator(() => {});
		const jobs = resolvedJobs(async () => {
			calls += 1;
			await blocked;
		});

		const first = coordinator.run(jobs);
		const duplicate = coordinator.run(jobs);
		assert.equal(first.started, true);
		assert.equal(duplicate.started, false);
		assert.equal(first.promise, duplicate.promise);
		release();
		await first.promise;
		assert.equal(calls, 4);
	});

	it("runs the handle inbox alone on its timer, in the task list", async () => {
		let state: SyncTasksState | undefined;
		const ran: SyncTaskName[] = [];
		const coordinator = createSyncCoordinator(
			(next) => {
				state = next;
			},
			() => 7,
		);
		await coordinator.run(
			resolvedJobs(async (name) => {
				ran.push(name);
			}),
			["handleInbox"],
		).promise;
		assert.deepEqual(ran, ["handleInbox"]);
		assert.equal(state?.handleInbox.status, "succeeded");
		assert.equal(state?.handleInbox.processed, 4);
		assert.equal(state?.addresses.status, "idle");

		ran.length = 0;
		await coordinator.run(
			resolvedJobs(async (name) => {
				ran.push(name);
			}),
		).promise;
		assert.deepEqual(ran, [
			"addresses",
			"payments",
			"cosignDeliveries",
			"handleInbox",
		]);
	});

	it("joins a full run with the inbox timer; a full run waits for an inbox run", async () => {
		let release = () => {};
		const blocked = new Promise<void>((resolve) => {
			release = resolve;
		});
		const ran: SyncTaskName[] = [];
		const coordinator = createSyncCoordinator(() => {});
		const jobs = resolvedJobs(async (name) => {
			ran.push(name);
			await blocked;
		});

		const full = coordinator.run(jobs);
		const tick = coordinator.run(jobs, ["handleInbox"]);
		assert.equal(tick.started, false);
		assert.equal(tick.promise, full.promise);
		release();
		await full.promise;
		assert.equal(ran.length, 4);

		let releaseTick = () => {};
		const tickBlocked = new Promise<void>((resolve) => {
			releaseTick = resolve;
		});
		ran.length = 0;
		const tickJobs = resolvedJobs(async (name) => {
			ran.push(name);
			await tickBlocked;
		});
		const inboxOnly = coordinator.run(tickJobs, ["handleInbox"]);
		const wider = coordinator.run(
			resolvedJobs(async (name) => {
				ran.push(name);
			}),
		);
		const again = coordinator.run(jobs);
		assert.equal(wider.started, true);
		assert.equal(again.started, false);
		assert.equal(again.promise, wider.promise);
		assert.deepEqual(ran, ["handleInbox"]);
		releaseTick();
		await inboxOnly.promise;
		assert.equal(await wider.promise, true);
		assert.deepEqual(ran, [
			"handleInbox",
			"addresses",
			"payments",
			"cosignDeliveries",
			"handleInbox",
		]);
	});

	it("keeps the timer's inbox run silent unless its outcome changes", async () => {
		const states: SyncTasksState[] = [];
		let clock = 1;
		const coordinator = createSyncCoordinator(
			(next) => {
				states.push(next);
			},
			() => clock,
		);
		let outcome = { processed: 0, failed: 0 };
		const jobs = {
			...resolvedJobs(async () => {}),
			handleInbox: async () => outcome,
		};
		await coordinator.run(jobs, ["handleInbox"], { silent: true }).promise;
		// Idle to succeeded is a change: published once, never as running.
		assert.equal(states.length, 1);
		assert.equal(states[0].handleInbox.status, "succeeded");
		assert.equal(states[0].handleInbox.lastRunAt, 1);

		clock = 2;
		await coordinator.run(jobs, ["handleInbox"], { silent: true }).promise;
		assert.equal(states.length, 1);

		outcome = { processed: 1, failed: 0 };
		clock = 3;
		await coordinator.run(jobs, ["handleInbox"], { silent: true }).promise;
		assert.equal(states.length, 2);
		assert.equal(states[1].handleInbox.processed, 1);
		assert.ok(
			states.every((state) =>
				Object.values(state).every((task) => task.status !== "running"),
			),
		);
	});

	it("drops a waiting full run when the identity resets", async () => {
		let release = () => {};
		const blocked = new Promise<void>((resolve) => {
			release = resolve;
		});
		const ran: SyncTaskName[] = [];
		const coordinator = createSyncCoordinator(() => {});
		coordinator.run(
			resolvedJobs(() => blocked),
			["handleInbox"],
		);
		const wider = coordinator.run(
			resolvedJobs(async (name) => {
				ran.push(name);
			}),
		);
		coordinator.reset();
		release();
		assert.equal(await wider.promise, false);
		assert.deepEqual(ran, []);
	});

	it("records exact results and keeps failed work retryable", async () => {
		let state: SyncTasksState | undefined;
		const coordinator = createSyncCoordinator(
			(next) => {
				state = next;
			},
			() => 42,
		);

		await coordinator.run({
			...resolvedJobs(async () => {}),
			payments: async () => ({ processed: 4, failed: 1 }),
		}).promise;
		assert.deepEqual(state?.payments, {
			status: "failed",
			lastRunAt: 42,
			processed: 4,
			failed: 1,
			error: "1 item failed",
		});

		await Promise.resolve();
		await coordinator.run(resolvedJobs(async () => {})).promise;
		assert.equal(state?.payments.status, "succeeded");
		assert.equal(state?.payments.processed, 2);
		assert.equal(state?.payments.failed, 0);
	});

	it("does not publish stale results after an identity reset", async () => {
		let release = () => {};
		const blocked = new Promise<void>((resolve) => {
			release = resolve;
		});
		let state: SyncTasksState | undefined;
		let calls = 0;
		const coordinator = createSyncCoordinator((next) => {
			state = next;
		});
		const run = coordinator.run(
			resolvedJobs(async () => {
				calls += 1;
				await blocked;
			}),
		);

		coordinator.reset();
		release();
		assert.equal(await run.promise, false);
		assert.equal(state?.addresses.status, "idle");
		assert.equal(state?.payments.lastRunAt, null);
		assert.equal(calls, 1);
	});

	it("waits for in-flight work before teardown completes", async () => {
		let release = () => {};
		const blocked = new Promise<void>((resolve) => {
			release = resolve;
		});
		const coordinator = createSyncCoordinator(() => {});
		coordinator.run(resolvedJobs(() => blocked));
		let stopped = false;
		const stop = coordinator.stop().then(() => {
			stopped = true;
		});
		await Promise.resolve();
		assert.equal(stopped, false);
		release();
		await stop;
		assert.equal(stopped, true);
	});

	it("never joins a fresh run to one in flight; it runs once that ends", async () => {
		let release = () => {};
		const blocked = new Promise<void>((resolve) => {
			release = resolve;
		});
		const ran: SyncTaskName[] = [];
		const coordinator = createSyncCoordinator(() => {});
		const full = coordinator.run(
			resolvedJobs(async (name) => {
				ran.push(name);
				await blocked;
			}),
		);
		const live = coordinator.run(
			resolvedJobs(async (name) => {
				ran.push(name);
			}),
			["payments"],
			{ fresh: true },
		);
		assert.equal(live.started, true);
		assert.notEqual(live.promise, full.promise);
		release();
		assert.equal(await live.promise, true);
		assert.deepEqual(ran, [
			"addresses",
			"payments",
			"cosignDeliveries",
			"handleInbox",
			"payments",
		]);
	});

	it("merges payment and cosign pushes queued behind an address sync", async () => {
		const blocked = Promise.withResolvers<void>();
		const ran: SyncTaskName[] = [];
		const coordinator = createSyncCoordinator(() => {});
		const jobs = resolvedJobs(async (name) => {
			ran.push(name);
			if (name === "addresses") await blocked.promise;
		});
		coordinator.run(jobs, ["addresses"]);
		const payment = coordinator.run(jobs, ["payments"], { fresh: true });
		const cosign = coordinator.run(jobs, ["cosignDeliveries"], { fresh: true });
		assert.equal(payment.promise, cosign.promise);
		assert.deepEqual(ran, ["addresses"]);
		blocked.resolve();
		assert.equal(await payment.promise, true);
		assert.deepEqual(ran, ["addresses", "payments", "cosignDeliveries"]);
	});

	it("runs only for a visible website-owned built-in wallet", () => {
		const ready = {
			isInitialized: true,
			ownedByWebsite: true,
			isVisible: true,
			hasWallet: true,
			hasServices: true,
			hasIdentity: true,
			hasAddressManager: true,
		};
		assert.equal(shouldRunOwnedSync(ready), true);
		assert.equal(shouldRunOwnedSync({ ...ready, isVisible: false }), false);
		assert.equal(
			shouldRunOwnedSync({ ...ready, ownedByWebsite: false }),
			false,
		);
	});

	it("polls payment and cosign boxes every minute without requiring a push, and clears its timer", () => {
		const schedule = mock.method(globalThis, "setInterval");
		const clear = mock.method(globalThis, "clearInterval");
		const runs: (readonly SyncTaskName[])[] = [];
		const stop = startPaymentInboxPolling((tasks) => runs.push(tasks));
		try {
			const [tick, delay] = schedule.mock.calls[0]?.arguments ?? [];
			assert.equal(delay, 60_000);
			assert.equal(typeof tick, "function");
			tick();
			tick();
			assert.deepEqual(runs, [
				["payments", "cosignDeliveries"],
				["payments", "cosignDeliveries"],
			]);
			stop();
			assert.deepEqual(
				clear.mock.calls.map((call) => call.arguments),
				[[schedule.mock.calls[0]?.result]],
			);
		} finally {
			stop();
			schedule.mock.restore();
			clear.mock.restore();
		}
	});
});

describe("delivery inbox settlement", () => {
	const host = "https://messagebox.1sat.app";
	const tx = new Transaction();
	tx.addOutput({ satoshis: 4, lockingScript: LockingScript.fromHex("51") });
	tx.addOutput({ satoshis: 6, lockingScript: LockingScript.fromHex("51") });
	const base: Omit<PeerMessage, "body"> = {
		messageId: "paid-envelope",
		sender: "sender",
		created_at: "",
		updated_at: "",
	};

	it("holds both paymail and cosign envelopes until the attached payment succeeds", async () => {
		for (const kind of ["paymail", "tokens"] as const) {
			const body =
				kind === "paymail"
					? {
							beef: Utils.toHex(tx.toBEEF()),
							outputIndex: 0,
							derivationPrefix: "YQ==",
							derivationSuffix: "Yg==",
							senderIdentityKey: "sender",
							alias: "alice",
						}
					: {
							tokenId: "token",
							vout: 0,
							beef: tx.toAtomicBEEF(),
							customInstructions: "cosign",
						};
			let outcome: PeerMessage["paymentOutcome"] = "failed";
			const receipt: InboxReceipt = { peerPay: [], paymail: [], tokens: [] };
			const acked: string[] = [];
			const wallet = {
				async internalizeAction() {
					return { accepted: true };
				},
			} as unknown as WalletInterface;
			const run = () =>
				syncDeliveryInbox(
					{ wallet } as OneSatContext,
					host,
					kind,
					receipt,
					() => ({
						async listMessages() {
							return [{ ...base, body, paymentOutcome: outcome }];
						},
						async acknowledgeMessage({ messageIds }) {
							acked.push(...messageIds);
							return "success";
						},
					}),
				);
			assert.deepEqual(await run(), { processed: 0, failed: 1 });
			assert.equal(receipt[kind].length, 1);
			assert.deepEqual(acked, []);
			outcome = "internalized";
			assert.deepEqual(await run(), { processed: 1, failed: 0 });
			assert.deepEqual(acked, [base.messageId]);
		}
	});

	it("classifies a recipient payment separately when cosign body settlement fails", async () => {
		const receipt: InboxReceipt = { peerPay: [], paymail: [], tokens: [] };
		const wallet = {
			async internalizeAction({ outputs }) {
				return { accepted: outputs[0]?.protocol === "wallet payment" };
			},
		} as WalletInterface;
		const acked: string[] = [];
		const result = await syncDeliveryInbox(
			{ wallet } as OneSatContext,
			host,
			"tokens",
			receipt,
			(listingWallet) => ({
				async listMessages({ messageBox }) {
					assert.equal(messageBox, "cosign_token_inbox");
					await listingWallet.internalizeAction({
						tx: tx.toAtomicBEEF(),
						outputs: [{ outputIndex: 1, protocol: "wallet payment" }],
						description: "recipient payment",
					});
					return [
						{
							...base,
							paymentOutcome: "internalized",
							body: {
								tokenId: "token",
								vout: 0,
								beef: tx.toAtomicBEEF(),
								customInstructions: "cosign",
							},
						},
					];
				},
				async acknowledgeMessage({ messageIds }) {
					acked.push(...messageIds);
					return "success";
				},
			}),
		);
		assert.deepEqual(result, { processed: 0, failed: 1 });
		assert.deepEqual(receipt.paymail, [`${tx.id("hex")}.1`]);
		assert.deepEqual(receipt.tokens, []);
		assert.deepEqual(acked, []);
	});
});

describe("handle inbox wiring", () => {
	const engine = readFileSync(
		join(process.cwd(), "providers/hooks/use-sync-engine.ts"),
		"utf8",
	);

	it("runs on the color context with the overlay resolver where 1Color is offered", () => {
		assert.match(
			engine,
			/if \(oneColorChain\) \{\s*if \(!colorContext \|\| !colorOverlay\) return null;\s*return createHandleInboxSync\(colorContext, \{\s*overlayFor: \(assetId\) => colorOverlay\.resolveOrigin\(assetId\),/,
		);
	});

	it("still collects handle payments on the raw wallet elsewhere, with no overlay", () => {
		assert.match(
			engine,
			/return createHandleInboxSync\(\s*createActionContext\(wallet, \{ chain, services \}\),\s*\);/,
		);
	});

	it("collects on a timer while the owned sync may run, and refreshes 1Color holdings", () => {
		assert.match(engine, /HANDLE_INBOX_SYNC_INTERVAL_MS = 60_000/);
		assert.match(
			engine,
			/if \(!canRun\) return;\s*const timer = setInterval\(\s*\(\) => runSync\(HANDLE_INBOX_ONLY\),/,
		);
		assert.match(engine, /if \(oneColorReceived\) onOneColorReceived\(\);/);
		assert.match(
			engine,
			/silent: options\?\.silent \|\| names === HANDLE_INBOX_ONLY/,
		);
		assert.match(
			engine,
			/if \(!handleInboxSync\) return \{ processed: 0, failed: 0 \};/,
		);
		const provider = readFileSync(
			join(process.cwd(), "providers/wallet-toolbox-provider.tsx"),
			"utf8",
		);
		assert.match(
			provider,
			/invalidateQueries\(\{ queryKey: \["one-color"\] \}\)/,
		);
	});
});
