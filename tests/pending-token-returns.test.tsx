import assert from "node:assert/strict";
import { afterEach, beforeEach, describe, it } from "node:test";
import { renderToStaticMarkup } from "react-dom/server";
import {
	loadPendingTokenReturns,
	pendingTokenReturnsKey,
	savePendingTokenReturns,
	usePendingTokenReturns,
} from "@/lib/hooks/use-pending-token-returns";
import type { ReturnedToken } from "@/lib/wallet/first-run-migration";

function memoryStorage() {
	const map = new Map<string, string>();
	return {
		map,
		get length() {
			return map.size;
		},
		key: (i: number) => [...map.keys()][i] ?? null,
		getItem: (key: string) => map.get(key) ?? null,
		setItem: (key: string, value: string) => {
			map.set(key, value);
		},
		removeItem: (key: string) => {
			map.delete(key);
		},
	};
}

const returned: ReturnedToken = {
	txid: "aa".repeat(32),
	listing: {
		basket: "1sat",
		outpoint: `${"bb".repeat(32)}.0`,
		id: "tok-1",
		token: "bsv21",
		tokenId: `${"cc".repeat(32)}_0`,
	},
};

let probed: ReturnType<typeof usePendingTokenReturns> | null = null;
function Probe() {
	probed = usePendingTokenReturns("k");
	return null;
}

describe("pending token returns", () => {
	const originalError = console.error;
	beforeEach(() => {
		console.error = () => undefined;
	});
	afterEach(() => {
		console.error = originalError;
	});

	it("are kept per chain and old pay address", () => {
		assert.equal(pendingTokenReturnsKey("test", null), null);
		assert.notEqual(
			pendingTokenReturnsKey("test", "addr"),
			pendingTokenReturnsKey("main", "addr"),
		);
	});

	it("survive a save and load, one entry each, and a run drops only its own", () => {
		const storage = memoryStorage();
		const key = pendingTokenReturnsKey("test", "addr") as string;
		const other: ReturnedToken = { ...returned, txid: "dd".repeat(32) };
		savePendingTokenReturns(storage, key, [], [returned]);
		// Another tab adds its own without reading this one's.
		savePendingTokenReturns(storage, key, [], [other]);
		assert.deepEqual(
			loadPendingTokenReturns(storage, key)
				.map((t) => t.txid)
				.sort(),
			[returned.txid, other.txid].sort(),
		);
		savePendingTokenReturns(storage, key, [returned.txid], []);
		assert.deepEqual(loadPendingTokenReturns(storage, key), [other]);
		savePendingTokenReturns(storage, key, [other.txid], []);
		assert.equal(storage.map.size, 0);
	});

	it("drop anything unreadable", () => {
		const storage = memoryStorage();
		storage.setItem("k:a", "not json");
		storage.setItem("k:b", JSON.stringify({ txid: 1 }));
		storage.setItem(`k:${returned.txid}`, JSON.stringify(returned));
		storage.setItem("other:c", JSON.stringify(returned));
		assert.deepEqual(loadPendingTokenReturns(storage, "k"), [returned]);
	});

	it("keep a copy in the tab when the browser can't save them", () => {
		renderToStaticMarkup(<Probe />);
		assert.ok(probed);
		const pending = probed as ReturnType<typeof usePendingTokenReturns>;
		// No browser storage here, so the write fails.
		assert.equal(pending.update([returned.txid], [returned]), false);
		assert.deepEqual(pending.read(), [returned]);
		// A screen opened again in the same tab still sees it.
		renderToStaticMarkup(<Probe />);
		assert.notEqual(probed, pending);
		assert.deepEqual(
			(probed as ReturnType<typeof usePendingTokenReturns>).read(),
			[returned],
		);
		// A run changes only its own entries: another run's stay.
		const other: ReturnedToken = { ...returned, txid: "dd".repeat(32) };
		pending.update([], [other]);
		pending.update([returned.txid], []);
		assert.deepEqual(
			pending.read().map((t) => t.txid),
			[other.txid],
		);
		pending.update([other.txid], []);
		assert.deepEqual(pending.read(), []);
	});
});
