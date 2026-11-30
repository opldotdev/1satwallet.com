import assert from "node:assert/strict";
import { describe, it } from "node:test";
import {
	sortTokenRows,
	type TokenListRow,
} from "@/components/wallet/wallet-token-list";

const row = (
	protocol: TokenListRow["protocol"],
	ticker: string,
	id: string,
): TokenListRow => ({
	protocol,
	id,
	ticker,
	amount: "1",
	caption: id,
	href: `/wallet/${protocol}/${id}`,
	icon: undefined,
	authorities: 0,
});

describe("sortTokenRows", () => {
	it("orders by ticker ignoring case, then standard, then id", () => {
		const sorted = sortTokenRows([
			row("1color", "zeta", "z1"),
			row("bsv21", "Alpha", "a2"),
			row("1color", "alpha", "a1"),
			row("bsv21", "alpha", "a1"),
			row("bsv21", "Mid", "m1"),
		]);
		assert.deepEqual(
			sorted.map((r) => `${r.ticker}:${r.protocol}:${r.id}`),
			[
				"alpha:1color:a1",
				"alpha:bsv21:a1",
				"Alpha:bsv21:a2",
				"Mid:bsv21:m1",
				"zeta:1color:z1",
			],
		);
	});
});
