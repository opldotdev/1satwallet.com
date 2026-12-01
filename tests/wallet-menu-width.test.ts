import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { describe, it } from "node:test";

describe("wallet menu", () => {
	it("sizes to its rows so no wallet name or status wraps", () => {
		const nav = readFileSync("components/nav-user.tsx", "utf8");
		assert.match(
			nav,
			/<DropdownMenuContent\s+className="w-max min-w-\(--radix-dropdown-menu-trigger-width\)/,
		);
		assert.doesNotMatch(
			nav,
			/className="w-\(--radix-dropdown-menu-trigger-width\)/,
		);
	});
});
