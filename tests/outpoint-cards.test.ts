import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { join } from "node:path";
import { describe, test } from "node:test";
import { parseTokenInscription } from "../lib/util/token-inscription";

const DEPLOY =
	"8edc8b4f4e2c9f5ca25d8047d2e5b23ee21b84fd472341c7e0d7b77e9ed0a004.0";

describe("token inscriptions in plain words", () => {
	test("a BSV-21 deploy is its own token, with its full supply", () => {
		const token = parseTokenInscription(
			'{"p":"bsv-20","op":"deploy+mint","icon":"_1","sym":"CAALCOIN","amt":"42000000"}',
			DEPLOY,
		);
		assert.deepEqual(token, {
			symbol: "CAALCOIN",
			action: "Created",
			amount: "42,000,000",
			tokenId:
				"8edc8b4f4e2c9f5ca25d8047d2e5b23ee21b84fd472341c7e0d7b77e9ed0a004_0",
			icon: "_1",
		});
	});

	test("a transfer says what it holds, at the indexed token's decimals", () => {
		const text = `{"p":"bsv-20","op":"transfer","amt":"4200000012","id":"${DEPLOY.replace(".", "_")}"}`;
		const bare = parseTokenInscription(text, `${"aa".repeat(32)}.0`);
		assert.equal(bare?.action, "Holds");
		assert.equal(bare?.symbol, "8edc8b4f");
		const known = parseTokenInscription(text, `${"aa".repeat(32)}.0`, {
			sym: "CAAL",
			dec: 2,
		});
		assert.equal(known?.symbol, "CAAL");
		assert.equal(known?.amount, "42,000,000.12");
	});

	test("BSV-20 by ticker: deploy shows the supply cap, mint the amount", () => {
		assert.deepEqual(
			parseTokenInscription(
				'{"p":"bsv-20","op":"deploy","tick":"ZOID","max":"21000000","lim":"1000"}',
				DEPLOY,
			),
			{
				symbol: "ZOID",
				action: "Supply up to",
				amount: "21,000,000",
				icon: undefined,
			},
		);
		assert.deepEqual(
			parseTokenInscription(
				'{\n "p": "bsv-20",\n "op": "mint",\n "tick": "ZOID",\n "amt": "10000"\n}',
				DEPLOY,
			),
			{ symbol: "ZOID", action: "Minted", amount: "10,000" },
		);
	});

	test("anything else is not a token", () => {
		assert.equal(parseTokenInscription("hello", DEPLOY), null);
		assert.equal(parseTokenInscription('{"p":"lrc-20"}', DEPLOY), null);
		assert.equal(parseTokenInscription("[1,2]", DEPLOY), null);
		assert.equal(
			parseTokenInscription('{"p":"bsv-20","op":"burn"}', DEPLOY),
			null,
		);
		// A malformed amount is left out rather than shown.
		assert.equal(
			parseTokenInscription(
				'{"p":"bsv-20","op":"mint","tick":"X","amt":"1e9"}',
				DEPLOY,
			)?.amount,
			undefined,
		);
	});
});

describe("token cards trust the token index, not the inscription", () => {
	const card = readFileSync(
		join(process.cwd(), "lib/outpoint-card.ts"),
		"utf8",
	);

	test("amounts show only for outputs the index lists as valid or spent", () => {
		assert.match(
			card,
			/getOutputStatus\(tokenId, \[toUrlOutpoint\(outpoint\)\]\)/,
		);
		assert.match(card, /state === "valid" \|\| state === "spent"/);
	});

	test("an unconfirmed card drops the amount, icon and token link", () => {
		assert.match(
			card,
			/if \(!confirmed\) \{[\s\S]*amount: undefined,[\s\S]*icon: undefined,[\s\S]*tokenId: undefined,[\s\S]*confirmed: false/,
		);
	});
});
