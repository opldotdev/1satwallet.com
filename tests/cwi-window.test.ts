import assert from "node:assert/strict";
import { afterEach, beforeEach, describe, test } from "node:test";
import type { WalletPermissionsManager } from "@bsv/wallet-toolbox-client";
import { NextRequest } from "next/server";
import {
	type BridgePermissionRequest,
	CWIBridge,
	getCWIClient,
} from "../lib/cwi/bridge";
import { createLocalChannel } from "../lib/cwi/channel";
import { CWIRelay } from "../lib/cwi/relay";
import {
	CONNECT_WINDOW_PATH,
	CWI_MAX_PAYLOAD_BYTES,
	CWI_WINDOW_MAX_PAYLOAD_BYTES,
	cwiPayloadSize,
	isWithinCWIPayloadLimit,
} from "../lib/cwi/types";
import { proxy } from "../proxy";

const APP = "https://app.example";
const originals = {
	window: globalThis.window,
	document: globalThis.document,
	BroadcastChannel: globalThis.BroadcastChannel,
};
const define = (name: string, value: unknown) =>
	Object.defineProperty(globalThis, name, {
		configurable: true,
		writable: true,
		value,
	});
const tick = async () => {
	for (let i = 0; i < 5; i++) await new Promise((done) => setImmediate(done));
};

interface Reply {
	id: string;
	status: string;
	result?: unknown;
	description?: string;
	outcomeUnknown?: boolean;
}

/** The connect window's bridge and relay, wired as the page wires them. */
class ConnectWindow {
	readonly replies: { message: Reply; targetOrigin: string }[] = [];
	readonly opener = {
		postMessage: (message: Reply, targetOrigin: string) =>
			this.replies.push({ message: structuredClone(message), targetOrigin }),
	};
	readonly prompts: BridgePermissionRequest[] = [];
	readonly bridge: CWIBridge;
	readonly relay: CWIRelay;
	wallet: WalletPermissionsManager | null;
	resets = 0;
	connected = 0;
	private receive: (event: MessageEvent) => void = () => {};

	constructor(wallet: object | null, declaredOrigin = APP) {
		this.wallet = wallet as WalletPermissionsManager | null;
		const page = {
			location: {
				search: `?origin=${encodeURIComponent(declaredOrigin)}`,
				host: "1satwallet.com",
			},
			opener: this.opener,
			addEventListener: (
				_type: string,
				handler: (event: MessageEvent) => void,
			) => {
				this.receive = handler;
			},
			removeEventListener: () => {
				this.receive = () => {};
			},
		} as unknown as Window;
		Object.assign(page, { parent: page });
		define("window", page);
		define("document", { referrer: "" });
		const { open } = createLocalChannel();
		this.relay = new CWIRelay({
			getWallet: () => this.wallet,
			getStatus: () => (this.wallet ? "unlocked" : "locked"),
			walletHost: "1satwallet.com",
			channel: open(),
			maxPayloadBytes: CWI_WINDOW_MAX_PAYLOAD_BYTES,
		});
		this.bridge = new CWIBridge(
			{
				onStatusChange: () => {},
				onPermissionRequest: (request) => this.prompts.push(request),
				onSessionReset: () => {
					this.resets += 1;
				},
				onAppConnected: () => {
					this.connected += 1;
				},
			},
			{ channel: open(), client: getCWIClient() },
		);
		this.relay.start();
		this.bridge.start();
	}

	lock() {
		const wallet = this.wallet;
		this.wallet = null;
		if (wallet) this.relay.endForLock(wallet);
		this.relay.sendStatus();
	}

	send(
		id: string,
		call: string,
		args: unknown = {},
		from: { origin?: string; source?: object; isTrusted?: boolean } = {},
	) {
		this.post({ type: "CWI", isInvocation: true, id, call, args }, from);
	}

	post(
		data: unknown,
		from: { origin?: string; source?: object; isTrusted?: boolean } = {},
	) {
		this.receive({
			isTrusted: from.isTrusted ?? true,
			origin: from.origin ?? APP,
			source: from.source ?? this.opener,
			data: structuredClone(data),
		} as unknown as MessageEvent);
	}

	reply(id: string): Reply | undefined {
		return this.replies.find(({ message }) => message.id === id)?.message;
	}

	stop() {
		this.relay.stop();
		this.bridge.stop();
	}
}

let open: ConnectWindow | null = null;
const connect = async (wallet: object | null, declaredOrigin?: string) => {
	open = new ConnectWindow(wallet, declaredOrigin);
	await tick();
	return open;
};

beforeEach(() => {
	// Nothing in the connect window may reach other tabs.
	define(
		"BroadcastChannel",
		class {
			constructor() {
				throw new Error("the connect window opened a shared channel");
			}
		},
	);
});
afterEach(() => {
	open?.stop();
	open = null;
	for (const [name, value] of Object.entries(originals)) define(name, value);
});

describe("connect window: who it serves", () => {
	test("runs calls as the browser's origin and answers only that origin", async () => {
		const originators: unknown[] = [];
		const page = await connect({
			getVersion: async (args: unknown, originator: string) => {
				originators.push(originator, args);
				return { version: "v" };
			},
		});
		page.send("a", "getVersion", { originator: "bank.example" });
		await tick();
		assert.deepEqual(originators, [
			"app.example",
			{ originator: "bank.example" },
		]);
		assert.deepEqual(page.reply("a")?.result, { version: "v" });
		assert.ok(page.replies.every(({ targetOrigin }) => targetOrigin === APP));
	});

	test("ignores other origins, other windows and scripted events", async () => {
		let calls = 0;
		const page = await connect({
			getVersion: async () => {
				calls += 1;
				return {};
			},
		});
		// The opener's tab moved on to another site.
		page.send("moved", "getVersion", {}, { origin: "https://evil.example" });
		page.send("port", "getVersion", {}, { origin: `${APP}:8443` });
		page.send("frame", "getVersion", {}, { source: { postMessage() {} } });
		page.send("fake", "getVersion", {}, { isTrusted: false });
		page.send("null", "getVersion", {}, { origin: "null" });
		await tick();
		assert.equal(calls, 0);
		assert.equal(page.replies.length, 0);
		assert.equal(page.connected, 0);
	});

	test("a site that claims another origin gets nothing", async () => {
		let calls = 0;
		const page = await connect(
			{
				getVersion: async () => {
					calls += 1;
					return {};
				},
			},
			"https://bank.example",
		);
		page.send("a", "getVersion", {}, { origin: "https://evil.example" });
		page.post(
			{ type: "CWI", cwiHello: "p" },
			{ origin: "https://evil.example" },
		);
		await tick();
		assert.equal(calls, 0);
		assert.equal(page.connected, 0);
		assert.equal(page.replies.length, 0);
	});

	test("two sites' windows never see each other's calls", async () => {
		const seen: string[] = [];
		const wallet = {
			getVersion: async (_args: unknown, originator: string) => {
				seen.push(originator);
				return { version: originator };
			},
		};
		const one = new ConnectWindow(wallet);
		await tick();
		const two = new ConnectWindow(wallet, "https://other.example");
		await tick();
		two.send("x", "getVersion", {}, { origin: "https://other.example" });
		await tick();
		assert.deepEqual(seen, ["other.example"]);
		assert.equal(one.replies.length, 0);
		assert.equal(two.replies.length, 1);
		one.stop();
		two.stop();
	});

	test("keeps to the tab that opened it when another tab of the site finds it", async () => {
		let calls = 0;
		let finish = () => {};
		const page = await connect({
			signAction: () => {
				calls += 1;
				return new Promise((resolve) => {
					finish = () => resolve({ txid: "t" });
				});
			},
		});
		page.post({ type: "CWI", cwiHello: "tab-1" });
		page.send("sign", "signAction");
		await tick();
		// Opening a window by name makes the caller its opener.
		const answers: {
			message: Record<string, unknown>;
			targetOrigin: string;
		}[] = [];
		const second = {
			postMessage: (message: Record<string, unknown>, targetOrigin: string) =>
				answers.push({ message, targetOrigin }),
		};
		(window as unknown as { opener: unknown }).opener = second;
		page.post({ type: "CWI", cwiHello: "tab-2" }, { source: second });
		page.send("other", "signAction", {}, { source: second });
		await tick();
		assert.equal(calls, 1);
		assert.deepEqual(
			answers.map(({ message, targetOrigin }) => [
				(message.cwiState as { status?: string } | undefined)?.status ??
					message.status,
				targetOrigin,
			]),
			[
				["in-use", APP],
				["error", APP],
			],
		);
		// A stranger is told nothing at all.
		page.post(
			{ type: "CWI", cwiHello: "x" },
			{ source: second, origin: "https://evil.example" },
		);
		assert.equal(answers.length, 2);
		finish();
		await tick();
		assert.deepEqual(page.reply("sign")?.result, { txid: "t" });
	});

	test("no site can frame it, and the embedded bridge stays embeddable", () => {
		const csp = (path: string) =>
			proxy(
				new NextRequest(`https://1satwallet.com${path}`, {
					headers: { host: "1satwallet.com" },
				}),
			).headers.get("Content-Security-Policy") ?? "";
		assert.match(csp(CONNECT_WINDOW_PATH), /frame-ancestors 'none'/);
		assert.match(csp("/wallet/cwi"), /frame-ancestors https:/);
		assert.match(csp("/wallet/cwi/authorize"), /frame-ancestors 'self'/);
	});
});

describe("connect window: many and large calls", () => {
	test("serves a mint of several transactions in order", async () => {
		const log: string[] = [];
		const page = await connect({
			createAction: async ({ description }: { description: string }) => {
				log.push(`create ${description}`);
				return { signableTransaction: { reference: description, tx: [1] } };
			},
			signAction: async ({ reference }: { reference: string }) => {
				log.push(`sign ${reference}`);
				return { txid: `tx-${reference}` };
			},
		});
		for (let i = 0; i < 12; i++) {
			page.send(`c${i}`, "createAction", {
				description: `${i}`,
				options: { signAndProcess: false },
			});
			await tick();
			page.send(`s${i}`, "signAction", { reference: `${i}`, spends: {} });
			await tick();
			assert.deepEqual(page.reply(`s${i}`)?.result, { txid: `tx-${i}` });
		}
		assert.equal(log.length, 24);
		assert.deepEqual(log.slice(0, 3), ["create 0", "sign 0", "create 1"]);
	});

	test("takes a picture over 1 MB, and refuses one over the limit", async () => {
		const sizes: number[] = [];
		const page = await connect({
			createAction: async (args: { outputs: { lockingScript: string }[] }) => {
				sizes.push(args.outputs[0].lockingScript.length / 2);
				return { txid: "t" };
			},
		});
		const picture = (bytes: number) => ({
			description: "picture",
			outputs: [{ lockingScript: "ab".repeat(bytes), satoshis: 1 }],
		});
		page.send("big", "createAction", picture(5_000_000));
		await tick();
		assert.equal(page.reply("big")?.status, "success");
		page.send("huge", "createAction", picture(6_000_000));
		await tick();
		assert.equal(page.reply("huge")?.status, "error");
		assert.deepEqual(sizes, [5_000_000]);
	});

	test("holds all open requests together to the same limit", async () => {
		let finish = () => {};
		const page = await connect({
			createSignature: () =>
				new Promise((resolve) => {
					finish = () => resolve({ signature: [1] });
				}),
		});
		const data = new Array(2_500_000).fill(7);
		page.send("one", "createSignature", { data });
		page.send("two", "createSignature", { data });
		await tick();
		assert.match(page.reply("two")?.description ?? "", /still working/);
		assert.equal(page.reply("one"), undefined);
		finish();
		await tick();
		page.send("three", "createSignature", { data });
		await tick();
		assert.equal(page.reply("three"), undefined);
	});

	test("answers a request that only just fits", async () => {
		const page = await connect({
			createSignature: async () => ({ signature: [1] }),
		});
		const args = { data: "" };
		const room =
			CWI_WINDOW_MAX_PAYLOAD_BYTES -
			cwiPayloadSize(
				{
					type: "CWI",
					isInvocation: true,
					id: "x",
					call: "createSignature",
					args,
				},
				CWI_WINDOW_MAX_PAYLOAD_BYTES,
			);
		args.data = "a".repeat(Math.floor(room / 3));
		page.send("x", "createSignature", args);
		await tick();
		assert.equal(page.reply("x")?.status, "success");
	});

	test("a request id is served once", async () => {
		let calls = 0;
		const page = await connect({
			signAction: async () => {
				calls += 1;
				return { txid: "t" };
			},
		});
		page.send("same", "signAction");
		await tick();
		page.send("same", "signAction");
		await tick();
		assert.equal(calls, 1);
	});

	test("counts every appearance of a repeated value and refuses a cycle", () => {
		const bytes = new Array(1000).fill(1);
		assert.equal(
			cwiPayloadSize([bytes, bytes, bytes], 1e6),
			3 * cwiPayloadSize(bytes, 1e6) + 24,
		);
		const cycle: Record<string, unknown> = {};
		cycle.self = { cycle };
		assert.equal(isWithinCWIPayloadLimit(cycle, 1e9), false);
		const list: unknown[] = [];
		list.push(list);
		assert.equal(isWithinCWIPayloadLimit(list, 1e9), false);
		// Doubling at each step: over the limit, and found out quickly.
		let nested: unknown = [1];
		for (let i = 0; i < 60; i++)
			nested = i % 2 ? [nested, nested] : new Map([[nested, nested]]);
		assert.equal(isWithinCWIPayloadLimit(nested), false);
		let deep: unknown = 1;
		for (let i = 0; i < 100_000; i++) deep = [deep];
		assert.equal(isWithinCWIPayloadLimit(deep, 1e9), false);
	});

	test("counts long arrays, and stops counting at the limit", () => {
		const bytes = new Array(100_000).fill(255);
		assert.equal(isWithinCWIPayloadLimit(bytes, 800_000), true);
		assert.equal(isWithinCWIPayloadLimit(bytes, 799_999), false);
		assert.equal(isWithinCWIPayloadLimit(new Array(1e9)), false);
		assert.equal(CWI_MAX_PAYLOAD_BYTES, 1024 * 1024);
	});
});

describe("connect window: locking and reloads", () => {
	const promptingWallet = () => {
		const denied: string[] = [];
		let reject: (error: Error) => void = () => {};
		return {
			denied,
			signAction: () =>
				new Promise((_resolve, fail) => {
					reject = fail;
				}),
			getHeight: async () => ({ height: 1 }),
			denyPermission: async (id: string) => {
				denied.push(id);
				reject(new Error("denied"));
			},
			grantPermission: async () => {},
		};
	};
	const prompt = (page: ConnectWindow, id = "p1") =>
		page.relay.sendPermissionRequest(id, "spending", "app.example", {
			requestID: id,
			type: "spending",
			originator: "app.example",
			spending: { satoshis: 5 },
		} as never);

	test("locking ends an open call as unknown and closes its prompt", async () => {
		const wallet = promptingWallet();
		const page = await connect(wallet);
		page.send("sign", "signAction");
		page.send("queued", "getHeight");
		await tick();
		prompt(page);
		await tick();
		assert.equal(page.prompts.length, 1);
		const resets = page.resets;

		page.lock();
		await tick();
		assert.deepEqual(wallet.denied, ["p1"]);
		assert.ok(page.resets > resets);
		assert.equal(page.reply("sign")?.outcomeUnknown, true);
		assert.match(page.reply("sign")?.description ?? "", /may still have gone/);
		// It never started, so nothing about it is unknown.
		assert.match(
			page.reply("queued")?.description ?? "",
			/before this started/,
		);
		assert.equal(page.reply("queued")?.outcomeUnknown, undefined);

		// An answer given too late does nothing, and unlocking serves again.
		page.bridge.grantPermission("p1", { ephemeral: true });
		page.wallet = wallet as unknown as WalletPermissionsManager;
		page.send("after", "getHeight");
		await tick();
		assert.deepEqual(page.reply("after")?.result, { height: 1 });
	});

	test("a reloaded site gets a fresh session and no answers for the old page", async () => {
		const wallet = promptingWallet();
		const page = await connect(wallet);
		page.post({ type: "CWI", cwiHello: "page-1" });
		page.send("sign", "signAction");
		await tick();
		prompt(page);
		await tick();
		page.post({ type: "CWI", cwiHello: "page-1" });
		await tick();
		assert.deepEqual(wallet.denied, []);

		page.post({ type: "CWI", cwiHello: "page-2" });
		page.send("height", "getHeight");
		await tick();
		assert.deepEqual(wallet.denied, ["p1"]);
		// A page back from the back-forward cache still waits for this.
		assert.equal(page.reply("sign")?.outcomeUnknown, true);
		assert.deepEqual(page.reply("height")?.result, { height: 1 });
	});

	test("a send queued before a lock never runs after the unlock", async () => {
		const wallet = promptingWallet();
		let sends = 0;
		const serving = {
			...wallet,
			waitForAuthentication: async () => ({ authenticated: true }),
			createAction: async () => {
				sends += 1;
				return { txid: "t" };
			},
		};
		const page = await connect(serving);
		page.send("sign", "signAction");
		page.send("auth", "waitForAuthentication");
		page.send("create", "createAction");
		await tick();
		page.lock();
		await tick();
		page.wallet = serving as unknown as WalletPermissionsManager;
		await new Promise((done) => setTimeout(done, 600));
		assert.equal(sends, 0);
		for (const id of ["auth", "create"])
			assert.match(page.reply(id)?.description ?? "", /before this started/);
	});

	test("a call its site abandoned can't ask for permission or block the next one", async () => {
		const wallet = promptingWallet();
		const page = await connect(wallet);
		page.post({ type: "CWI", cwiHello: "page-1" });
		page.send("old", "signAction");
		await tick();
		page.post({ type: "CWI", cwiHello: "page-2" });
		page.send("new", "getHeight");
		await tick();
		// The old call is still running, so the new one waits for it.
		assert.equal(page.reply("new"), undefined);
		prompt(page, "late");
		await new Promise((done) => setTimeout(done, 10));
		await tick();
		assert.equal(page.prompts.length, 0);
		assert.deepEqual(wallet.denied, ["late"]);
		assert.deepEqual(page.reply("new")?.result, { height: 1 });
	});

	test("an abandoned call that never ends stops blocking after a lock", async () => {
		const page = await connect({
			signAction: () => new Promise(() => {}),
			getHeight: async () => ({ height: 1 }),
		});
		const wallet = page.wallet;
		page.post({ type: "CWI", cwiHello: "page-1" });
		page.send("old", "signAction");
		await tick();
		page.post({ type: "CWI", cwiHello: "page-2" });
		await tick();
		page.lock();
		page.wallet = wallet;
		await tick();
		page.send("new", "getHeight");
		await tick();
		assert.deepEqual(page.reply("new")?.result, { height: 1 });
	});

	test("an id is served once even across the site's reloads", async () => {
		let sends = 0;
		const page = await connect({
			signAction: async () => {
				sends += 1;
				return { txid: "t" };
			},
		});
		page.post({ type: "CWI", cwiHello: "page-1" });
		page.send("same", "signAction");
		await tick();
		page.post({ type: "CWI", cwiHello: "page-2" });
		page.send("same", "signAction");
		await tick();
		assert.equal(sends, 1);
	});

	test("says when a failed send may still have gone out", async () => {
		const fail = (error: unknown) => async () => {
			throw error;
		};
		const outcome = async (
			call: string,
			error: unknown,
			args: unknown = {},
		): Promise<boolean> => {
			open?.stop();
			const page = await connect({ [call]: fail(error) });
			page.send("x", call, args);
			await tick();
			assert.equal(page.reply("x")?.status, "error");
			return page.reply("x")?.outcomeUnknown === true;
		};
		const lost = new Error("Timed out waiting for authenticated response.");
		assert.equal(await outcome("signAction", lost), true);
		assert.equal(await outcome("createAction", lost), true);
		assert.equal(
			await outcome("createAction", lost, {
				options: { signAndProcess: false },
			}),
			false,
		);
		// The toolbox checks its unlocking scripts after the storage server has
		// broadcast, and reports a bad one this way.
		const invalid = Object.assign(new Error("bad script"), {
			name: "WERR_INVALID_PARAMETER",
		});
		assert.equal(await outcome("signAction", invalid), true);
		assert.equal(await outcome("createAction", invalid), true);
		assert.equal(
			await outcome("createAction", invalid, {
				options: { signAndProcess: false },
			}),
			false,
		);
		assert.equal(await outcome("getHeight", lost), false);
		assert.equal(await outcome("internalizeAction", lost), true);
		// Nothing of its own goes out, but the transactions named do.
		assert.equal(
			await outcome("createAction", lost, {
				options: { noSend: true, sendWith: ["ab".repeat(32)] },
			}),
			true,
		);
		assert.equal(
			await outcome("createAction", lost, {
				options: { noSend: true, sendWith: [] },
			}),
			false,
		);
		assert.equal(
			await outcome("signAction", new Error("Permission denied.")),
			false,
		);
		assert.equal(
			await outcome(
				"createAction",
				Object.assign(new Error("no funds"), {
					name: "WERR_INSUFFICIENT_FUNDS",
				}),
			),
			false,
		);
	});

	test("after a reload the wallet's record answers whether it was sent", async () => {
		const record: { txid: string; labels: string[] }[] = [];
		const wallet = {
			signAction: ({ reference }: { reference: string }) => {
				record.push({ txid: "sent", labels: [reference] });
				return new Promise(() => {});
			},
			listActions: async ({ labels }: { labels: string[] }) => ({
				actions: record.filter((entry) => entry.labels[0] === labels[0]),
			}),
		};
		const before = await connect(wallet);
		before.send("sign", "signAction", { reference: "mint 1" });
		await tick();
		before.stop();
		assert.equal(before.reply("sign")?.outcomeUnknown, true);

		const after = await connect(wallet);
		after.send("look", "listActions", { labels: ["mint 1"] });
		await tick();
		assert.deepEqual(after.reply("look")?.result, {
			actions: [{ txid: "sent", labels: ["mint 1"] }],
		});
		assert.equal(record.length, 1);
	});

	test("waits for the unlock instead of failing the first call", async () => {
		const page = await connect(null);
		page.send("wait", "waitForAuthentication");
		await tick();
		assert.equal(page.reply("wait"), undefined);
		page.wallet = {
			waitForAuthentication: async () => ({ authenticated: true }),
		} as unknown as WalletPermissionsManager;
		await new Promise((done) => setTimeout(done, 600));
		assert.deepEqual(page.reply("wait")?.result, { authenticated: true });
	});
});
