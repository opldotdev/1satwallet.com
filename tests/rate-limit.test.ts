import assert from "node:assert/strict";
import { describe, it } from "node:test";
import { isRateLimited } from "@/lib/wallet/rate-limit";

const tooMany = () =>
	Object.assign(new Error("Received HTTP 429 from https://x"), {
		details: { status: 429 },
	});

describe("isRateLimited", () => {
	it("reads the status or the message", () => {
		assert.equal(isRateLimited(tooMany()), true);
		assert.equal(isRateLimited(new Error("Received HTTP 429 Too Many")), true);
		assert.equal(isRateLimited(new Error("HTTP 4290")), false);
		assert.equal(isRateLimited(new Error("HTTP 500")), false);
		assert.equal(isRateLimited("429"), false);
	});
});
