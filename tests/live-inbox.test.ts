import assert from "node:assert/strict";
import { describe, it } from "node:test";
import type { LiveStatus, PeerMessage } from "@bsv/message-box-client";
import {
	type LiveArrival,
	type LiveClient,
	liveRoomsOf,
	startLiveInbox,
} from "@/lib/wallet/live-inbox";

const OWN = "https://testnet.messagebox.1sat.app";

function fakeClient(options: { failListen?: Error } = {}) {
	const handlers = new Map<string, (message: PeerMessage) => void>();
	const statusListeners = new Set<(status: LiveStatus) => void>();
	let disconnected = 0;
	const client: LiveClient = {
		async listenForLiveMessages({ messageBox, onMessage }) {
			if (options.failListen) throw options.failListen;
			handlers.set(messageBox, onMessage);
		},
		onLiveStatus(listener) {
			statusListeners.add(listener);
			listener({ state: "closed", rooms: [] });
			return () => statusListeners.delete(listener);
		},
		async disconnectWebSocket() {
			disconnected += 1;
		},
	};
	return {
		client,
		push: (messageBox: string, messageId: string) =>
			handlers.get(messageBox)?.({
				messageId,
				body: "{}",
				sender: "02".padEnd(66, "a"),
				created_at: "2026-12-03T16:00:00.000Z",
				updated_at: "2026-12-03T16:00:00.000Z",
			}),
		status: (status: LiveStatus) => {
			for (const listener of statusListeners) listener(status);
		},
		get disconnected() {
			return disconnected;
		},
		get listeners() {
			return statusListeners.size;
		},
	};
}

async function quiet<T>(run: () => Promise<T>) {
	const logged: unknown[][] = [];
	const saved = {
		error: console.error,
		warn: console.warn,
		info: console.info,
	};
	console.error = (...args: unknown[]) => logged.push(["error", ...args]);
	console.warn = (...args: unknown[]) => logged.push(["warn", ...args]);
	console.info = () => {};
	try {
		return { value: await run(), logged };
	} finally {
		Object.assign(console, saved);
	}
}

const tick = () => new Promise((resolve) => setTimeout(resolve, 0));

describe("live inbox", () => {
	it("listens on the own box for payments and cosign token deliveries", () => {
		assert.deepEqual(liveRoomsOf("test"), [
			{ host: OWN, messageBox: "payment_inbox", task: "payments" },
			{ host: OWN, messageBox: "cosign_token_inbox", task: "cosignDeliveries" },
		]);
		assert.equal(liveRoomsOf("main")[0]?.host, "https://messagebox.1sat.app");
	});

	it("opens one socket per host and hands each push to its room's task", async () => {
		const fake = fakeClient();
		let built = 0;
		const arrivals: LiveArrival[] = [];
		const live = startLiveInbox({
			rooms: liveRoomsOf("test"),
			clientFor: () => {
				built += 1;
				return fake.client;
			},
			onArrival: (arrival) => arrivals.push(arrival),
		});
		await tick();
		assert.equal(built, 1);
		fake.push("payment_inbox", "p1");
		fake.push("cosign_token_inbox", "c1");
		assert.deepEqual(
			arrivals.map((a) => [a.room.task, a.message.messageId]),
			[
				["payments", "p1"],
				["cosignDeliveries", "c1"],
			],
		);
		await live.stop();
		assert.equal(fake.disconnected, 1);
		assert.equal(fake.listeners, 0);
		fake.push("payment_inbox", "late");
		assert.equal(arrivals.length, 2);
	});

	it("logs a connection that fails or drops instead of hiding it", async () => {
		const failing = fakeClient({ failListen: new Error("socket 404") });
		const { logged } = await quiet(async () => {
			const live = startLiveInbox({
				rooms: liveRoomsOf("test"),
				clientFor: () => failing.client,
				onArrival: () => {},
			});
			await tick();
			failing.status({ state: "connecting", rooms: [] });
			failing.status({ state: "live", rooms: [] });
			failing.status({
				state: "reconnecting",
				rooms: [],
				reason: "transport close",
			});
			await live.stop();
		});
		const errors = logged.filter(
			([level, label]) =>
				level === "error" && String(label).startsWith("[live-inbox]"),
		);
		assert.equal(errors.length, 2);
		assert.match(String(errors[0]?.[1]), /\[live-inbox\] listen failed/);
		const warnings = logged.filter(([level]) => level === "warn");
		assert.equal(warnings.length, 1);
		assert.match(String(warnings[0]?.[1]), /connection lost/);
	});

	it("keeps listening when a push handler throws", async () => {
		const fake = fakeClient();
		let calls = 0;
		const { logged } = await quiet(async () => {
			const live = startLiveInbox({
				rooms: liveRoomsOf("test"),
				clientFor: () => fake.client,
				onArrival: () => {
					calls += 1;
					throw new Error("boom");
				},
			});
			await tick();
			fake.push("payment_inbox", "a");
			fake.push("payment_inbox", "b");
			await live.stop();
		});
		assert.equal(calls, 2);
		assert.equal(
			logged.filter(([, label]) =>
				String(label).startsWith("[live-inbox] arrival failed"),
			).length,
			2,
		);
	});
});
