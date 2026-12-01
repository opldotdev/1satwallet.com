import assert from "node:assert/strict";
import { describe, it } from "node:test";
import type { OneSatContext } from "@1sat/actions";
import { recordReceipt, SwapError, walletHolds } from "../lib/p2p-swap/wallet";

const TXID = "f7".repeat(32);

/** A wallet whose action list holds `actions`, newest last. */
function walletWith(
	actions: { txid: string; outputs: number[] }[],
	order: "asc" | "desc" = "asc",
): OneSatContext {
	const listed = order === "asc" ? actions : [...actions].reverse();
	return {
		chain: "main",
		wallet: {
			listActions: async ({
				limit,
				offset = 0,
			}: {
				limit: number;
				offset?: number;
			}) => ({
				totalActions: listed.length,
				actions: listed.slice(offset, offset + limit).map((action) => ({
					txid: action.txid,
					outputs: action.outputs.map((outputIndex) => ({ outputIndex })),
				})),
			}),
		},
	} as unknown as OneSatContext;
}

const filler = Array.from({ length: 250 }, (_, i) => ({
	txid: i.toString(16).padStart(64, "0"),
	outputs: [0],
}));

describe("swap receipts", () => {
	it("finds a receipt at either end of the wallet's action list", async () => {
		const actions = [...filler, { txid: TXID, outputs: [1, 2] }];
		assert.equal(await walletHolds(walletWith(actions), TXID, [1]), true);
		assert.equal(
			await walletHolds(walletWith(actions, "desc"), TXID, [2]),
			true,
		);
		assert.equal(await walletHolds(walletWith(actions), TXID, [0]), false);
		assert.equal(await walletHolds(walletWith(filler), TXID, [1]), false);
	});

	it("counts a receipt the wallet stored before it reported an error", async () => {
		const ctx = walletWith([{ txid: TXID, outputs: [1] }]);
		let calls = 0;
		await recordReceipt(ctx, "payment", TXID, [1], async () => {
			calls++;
			throw new Error("An internal error has occurred.");
		});
		assert.equal(calls, 1);
	});

	it("tries once more, then names what the wallet didn't record", async () => {
		const ctx = walletWith([]);
		let calls = 0;
		await recordReceipt(
			ctx,
			"payment",
			TXID,
			[1],
			async () => {
				calls++;
				if (calls === 1) throw new Error("busy");
			},
			0,
		);
		assert.equal(calls, 2);

		await assert.rejects(
			recordReceipt(
				ctx,
				"payment",
				TXID,
				[1],
				async () => {
					throw new Error("An internal error has occurred.");
				},
				0,
			),
			(error: unknown) =>
				error instanceof SwapError &&
				error.code === "receive-payment:Error" &&
				/didn't record the BSV you received/.test(error.message),
		);
	});
});
