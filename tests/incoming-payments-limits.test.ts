import assert from "node:assert/strict";
import { afterEach, beforeEach, describe, it } from "node:test";
import {
	loadIncomingPayments,
	PENDING_ALERT_LIMIT,
	RECEIVED_KEY_LIMIT,
	saveInboxSync,
} from "@/lib/wallet/incoming-payments";
import { MAX_WINDOWS } from "@/lib/wallet/peerpay-inbox";

const scope = { chain: "test" as const, identityKey: "02limits" };
const NEW_SCOPE = { chain: "test" as const, identityKey: "02limits-b" };

const received = (key: string) => ({
	key,
	messageId: key,
	host: "https://box.example",
	sender: "02sender",
	satoshis: 1000,
	createdAt: "2026-11-16T10:00:00.000Z",
	status: "received" as const,
	reason: null,
	updatedAt: 1,
});

const outcome = (keys: string[]) => ({
	updates: keys.map(received),
	listedHosts: ["https://box.example"],
	listedKeys: new Set(keys),
	unreachableHosts: [],
});

describe("incoming payments storage limits", () => {
	let store: Map<string, string>;
	let quota: (value: string) => boolean;

	beforeEach(() => {
		store = new Map();
		quota = () => false;
		Object.defineProperty(globalThis, "window", {
			configurable: true,
			writable: true,
			value: {
				localStorage: {
					getItem: (k: string) => store.get(k) ?? null,
					setItem: (k: string, v: string) => {
						if (quota(v)) throw new DOMException("full", "QuotaExceededError");
						store.set(k, v);
					},
				},
				addEventListener: () => undefined,
				removeEventListener: () => undefined,
			},
		});
	});
	afterEach(() => {
		Reflect.deleteProperty(globalThis, "window");
	});

	it("keeps more received keys than a sync can list", () => {
		assert.ok(RECEIVED_KEY_LIMIT > MAX_WINDOWS * 1000);
	});

	it("caps received keys and pending alerts, dropping the oldest", () => {
		const keys = Array.from(
			{ length: RECEIVED_KEY_LIMIT + 50 },
			(_, i) => `k${i}`,
		);
		saveInboxSync(scope, outcome(keys));
		const state = loadIncomingPayments(scope);
		assert.equal(state.receivedKeys.size, RECEIVED_KEY_LIMIT);
		assert.equal(state.receivedKeys.has(`k${keys.length - 1}`), true);
		assert.equal(state.pendingAlerts.length, PENDING_ALERT_LIMIT);
		assert.equal(state.pendingAlerts.at(-1)?.key, `k${keys.length - 1}`);
	});

	it("does not alert again for a payment whose alert was dropped", () => {
		const keys = Array.from(
			{ length: PENDING_ALERT_LIMIT + 5 },
			(_, i) => `a${i}`,
		);
		saveInboxSync(scope, outcome(keys));
		const again = saveInboxSync(scope, outcome(keys));
		assert.equal(again.size, 0);
	});

	it("trims an oversized state saved by an earlier version when it is read", () => {
		const keys = Array.from(
			{ length: RECEIVED_KEY_LIMIT + 10 },
			(_, i) => `o${i}`,
		);
		store.set(
			`1sat:incoming-payments:${scope.chain}:${scope.identityKey}`,
			JSON.stringify({
				records: [],
				receivedKeys: keys,
				pendingAlerts: keys.map((key) => ({ key, satoshis: 1 })),
				unreachableHosts: [],
			}),
		);
		const state = loadIncomingPayments(scope);
		assert.equal(state.receivedKeys.size, RECEIVED_KEY_LIMIT);
		assert.equal(state.pendingAlerts.length, PENDING_ALERT_LIMIT);
	});

	it("saves a reduced state when storage is full, keeping every received key", () => {
		const keys = Array.from({ length: 200 }, (_, i) => `q${i}`);
		let first = true;
		quota = () => {
			const refuse = first;
			first = false;
			return refuse;
		};
		const log = console.warn;
		console.warn = () => undefined;
		try {
			const added = saveInboxSync(NEW_SCOPE, outcome(keys));
			assert.equal(added.size, 200);
		} finally {
			console.warn = log;
		}
		const state = loadIncomingPayments(NEW_SCOPE);
		assert.equal(state.receivedKeys.size, 200);
		assert.ok(state.records.length <= 20);
		assert.ok(state.pendingAlerts.length <= 50);
	});

	it("does not throw when storage stays full: no alerts, sync goes on", () => {
		quota = () => true;
		const warn = console.warn;
		const error = console.error;
		console.warn = () => undefined;
		console.error = () => undefined;
		try {
			const added = saveInboxSync(scope, outcome(["z1"]));
			assert.equal(added.size, 0);
		} finally {
			console.warn = warn;
			console.error = error;
		}
	});
});
