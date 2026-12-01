import assert from "node:assert/strict";
import { describe, it } from "node:test";
import {
	isActiveListing,
	itemPageMetadata,
	listingPriceText,
} from "@/lib/listing-share";
import { shortName } from "@/lib/og/item-card";

const listing = {
	outpoint: `${"b".repeat(64)}.0`,
	score: 1,
	name: "Christmas Snow Greeting",
	price: 10_000_000,
};

describe("listing share preview", () => {
	it("an unspent, priced listing is active", () => {
		assert.equal(isActiveListing(listing), true);
		assert.equal(
			isActiveListing({ ...listing, spend_txid: "a".repeat(64) }),
			false,
		);
		assert.equal(isActiveListing({ ...listing, price: undefined }), false);
		assert.equal(isActiveListing(null), false);
	});

	it("prices read in BSV", () => {
		assert.equal(listingPriceText(10_000_000), "0.1 BSV");
		assert.equal(listingPriceText(1), "0.00000001 BSV");
		assert.equal(listingPriceText(250_000_000), "2.5 BSV");
		assert.equal(listingPriceText(100_000_000), "1 BSV");
	});

	it("a listed item's preview names it and its price", () => {
		assert.deepEqual(itemPageMetadata("Christmas Snow Greeting", listing), {
			title: "Christmas Snow Greeting · 0.1 BSV",
			description: "For sale for 0.1 BSV. Buy it with a 1Sat wallet.",
		});
	});

	it("an unlisted item's preview is the plain item page", () => {
		assert.deepEqual(itemPageMetadata("Snow", null), {
			title: "Snow - 1Sat",
			description: "Explore item details for Snow on 1Sat.",
		});
	});

	it("long names are cut for the card", () => {
		assert.equal(shortName("Snow"), "Snow");
		const cut = shortName("x".repeat(80));
		assert.equal(cut.length, 60);
		assert.equal(cut.endsWith("…"), true);
	});
});
