import assert from "node:assert/strict";
import { describe, it } from "node:test";
import type { OneSatContext } from "@1sat/actions";
import {
	payTokenIndexing,
	quoteTokenIndexing,
	tokenIndexingFailureMessage,
	tokensNeedingIndex,
} from "@/lib/wallet/token-indexing";

const tokenA = `${"aa".repeat(32)}_0`;
const tokenB = `${"bb".repeat(32)}_1`;
const tokenC = `${"cc".repeat(32)}_0`;

const contextWithTemplate = (satoshis: number[]) =>
	({
		services: {
			bsv21: {
				getFundingTemplate: async (tokenId: string) => ({
					outputs: satoshis.map((s) => ({
						lockingScript: "76a9",
						satoshis: s,
						outputDescription: `Fund ${tokenId.slice(0, 8)} overlay`,
					})),
				}),
			},
		},
	}) as unknown as OneSatContext;

describe("tokensNeedingIndex", () => {
	it("collects inactive, left-behind and pending tokens once each", () => {
		const tokens = tokensNeedingIndex(
			{
				inactiveTokens: [
					{
						key: `inactive:${tokenA}`,
						tokenId: tokenA,
						ticker: "AAA",
						outputCount: 2,
					},
				],
				tokens: [
					{
						key: `bsv21:${tokenB}`,
						kind: "bsv21",
						ticker: "BBB",
						amount: "1",
						outputCount: 1,
					},
				],
			},
			{
				leftBehind: [
					{ outpoint: "x.0", stepId: `token:${tokenB}`, reason: "r" },
					{ outpoint: "x.1", stepId: `token:${tokenA}`, reason: "r" },
					{ outpoint: "x.2", stepId: "ordinals", reason: "r" },
				],
			},
			[tokenC, tokenA],
		);
		assert.deepEqual(tokens, [
			{ tokenId: tokenA, ticker: "AAA" },
			{ tokenId: tokenB, ticker: "BBB" },
			{ tokenId: tokenC, ticker: tokenC.slice(0, 8) },
		]);
	});

	it("is empty when nothing waits on the index", () => {
		assert.deepEqual(
			tokensNeedingIndex({ inactiveTokens: [], tokens: [] }, null),
			[],
		);
	});
});

describe("quoteTokenIndexing", () => {
	it("sums the index's funding outputs", async () => {
		assert.equal(
			await quoteTokenIndexing(
				contextWithTemplate([10_000_000, 10_000]),
				tokenA,
			),
			10_010_000,
		);
	});

	it("is 0 when the index needs no payment", async () => {
		assert.equal(await quoteTokenIndexing(contextWithTemplate([]), tokenA), 0);
	});

	it("fails plainly without a token index service", async () => {
		await assert.rejects(
			quoteTokenIndexing({} as OneSatContext, tokenA),
			/no token index service/,
		);
	});
});

describe("payTokenIndexing", () => {
	const ctx = {} as OneSatContext;

	it("returns the payment txid", async () => {
		const paid = await payTokenIndexing(ctx, tokenA, async (_c, input) => {
			assert.equal(input.tokenId, tokenA);
			return { txid: "f".repeat(64) };
		});
		assert.deepEqual(paid, { txid: "f".repeat(64), filed: true });
	});

	it("counts a payment the index didn't file as paid", async () => {
		const paid = await payTokenIndexing(ctx, tokenA, async () => ({
			txid: "e".repeat(64),
			error: "funding-submit-failed",
		}));
		assert.deepEqual(paid, { txid: "e".repeat(64), filed: false });
	});

	it("throws a short message when nothing was paid", async () => {
		await assert.rejects(
			payTokenIndexing(ctx, tokenA, async () => ({
				error: "Insufficient funds: need 10010000",
			})),
			/Not enough BSV in this wallet/,
		);
		await assert.rejects(
			payTokenIndexing(ctx, tokenA, async () => ({})),
			/didn't go out/,
		);
	});
});

describe("tokenIndexingFailureMessage", () => {
	it("maps known codes and falls back to a plain sentence", () => {
		assert.match(
			tokenIndexingFailureMessage("funding-not-needed"),
			/doesn't need a payment/,
		);
		assert.match(
			tokenIndexingFailureMessage("User denied the action"),
			/declined/,
		);
		assert.equal(
			tokenIndexingFailureMessage("something odd"),
			"The indexing payment failed. Nothing was paid.",
		);
	});
});
