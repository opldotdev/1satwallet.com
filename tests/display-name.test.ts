import assert from "node:assert/strict";
import { describe, it } from "node:test";
import {
	handleName,
	resolveDisplayName,
	shortIdentityKey,
} from "@/lib/display-name";

const KEY = `02${"ab".repeat(32)}`;

describe("resolveDisplayName", () => {
	it("prefers the BAP name, then the handle, then the short key", () => {
		assert.equal(
			resolveDisplayName({
				identityKey: KEY,
				bapName: "Luke",
				handle: "luke@1sat.app",
			}),
			"Luke",
		);
		assert.equal(
			resolveDisplayName({ identityKey: KEY, handle: "@Luke@1sat.app" }),
			"luke@1sat.app",
		);
		assert.equal(
			resolveDisplayName({ identityKey: KEY, bapName: "  " }),
			shortIdentityKey(KEY),
		);
		assert.equal(shortIdentityKey(KEY), "02abab…abab");
	});

	it("ignores anything that is not a handle", () => {
		assert.equal(handleName("not a handle"), undefined);
		assert.equal(handleName("luke@"), undefined);
		assert.equal(handleName(null), undefined);
		assert.equal(handleName("@luke@1sat.app"), "luke@1sat.app");
	});
});
