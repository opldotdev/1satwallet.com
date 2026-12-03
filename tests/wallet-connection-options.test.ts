import assert from "node:assert/strict";
import { afterEach, beforeEach, it } from "node:test";
import type { WalletClient } from "@bsv/sdk";
import {
	connectSelectedWallet,
	isConnectionAvailable,
	prepareWalletSwitch,
	switchFailureReason,
	WalletSwitchError,
} from "@/lib/wallet/connection-options";

// A wallet that does not answer is logged; keep that log out of test output.
const originalInfo = console.info;
let informed: unknown[][] = [];
beforeEach(() => {
	informed = [];
	console.info = (...args: unknown[]) => {
		informed.push(args);
	};
});
afterEach(() => {
	console.info = originalInfo;
});

it("discovers availability without requesting authentication or identity", async () => {
	const calls: string[] = [];
	const client = {
		getVersion: async () => {
			calls.push("version");
			return { version: "1" };
		},
		waitForAuthentication: async () => {
			throw new Error("unexpected authentication");
		},
		getPublicKey: async () => {
			throw new Error("unexpected identity");
		},
	} as unknown as WalletClient;
	assert.equal(await isConnectionAvailable("injected", () => client), true);
	assert.deepEqual(calls, ["version"]);
});
it("reports unavailable wallets and bounds unresponsive discovery", async () => {
	assert.equal(
		await isConnectionAvailable("desktop", () => {
			throw new Error("unavailable");
		}),
		false,
	);
	const client = {
		getVersion: () => new Promise(() => {}),
	} as unknown as WalletClient;
	assert.equal(await isConnectionAvailable("desktop", () => client), false);
	assert.match(String(informed[0]?.[1]), /unavailable/);
});
it("authenticates the selected wallet before requesting its identity", async () => {
	const calls: string[] = [];
	const client = {
		connectToSubstrate: async () => {
			calls.push("connect");
		},
		waitForAuthentication: async () => {
			calls.push("authenticate");
		},
		getPublicKey: async (args: unknown) => {
			assert.deepEqual(args, { identityKey: true });
			calls.push("identity");
			return { publicKey: "identity" };
		},
	} as unknown as WalletClient;
	const result = await connectSelectedWallet("desktop", (option) => {
		assert.equal(option, "desktop");
		return client;
	});
	assert.equal(result.wallet, client);
	assert.equal(result.provider, "desktop");
	assert.deepEqual(calls, ["connect", "authenticate", "identity"]);
});
it("does not fall back to another wallet after denied authentication", async () => {
	let clients = 0;
	const client = {
		connectToSubstrate: async () => {},
		waitForAuthentication: async () => {
			throw new Error("denied");
		},
		getPublicKey: async () => {
			throw new Error("identity must not be requested");
		},
	} as unknown as WalletClient;
	await assert.rejects(
		connectSelectedWallet("injected", () => {
			clients++;
			return client;
		}),
		/denied/,
	);
	assert.equal(clients, 1);
});
it("refuses an unavailable switch target before connecting", async () => {
	let connected = 0;
	await assert.rejects(
		() =>
			prepareWalletSwitch("desktop", {
				probe: async () => false,
				connect: async () => {
					connected++;
					throw new Error("must not connect");
				},
			}),
		(error: unknown) =>
			error instanceof WalletSwitchError && error.reason === "unavailable",
	);
	assert.equal(connected, 0);
});
it("keeps identity derivation failures distinct from a missing wallet", async () => {
	await assert.rejects(
		() =>
			prepareWalletSwitch("injected", {
				probe: async () => true,
				connect: async () => {
					throw new Error("identity key missing");
				},
			}),
		(error: unknown) =>
			error instanceof WalletSwitchError && error.reason === "identity-failed",
	);
});

it("never switches to a desktop wallet before the browser allows it", async () => {
	for (const permission of ["prompt", "denied"] as const) {
		let probed = false;
		await assert.rejects(
			prepareWalletSwitch("desktop", {
				readPermission: async () => permission,
				probe: async () => {
					probed = true;
					return true;
				},
			}),
			(error: unknown) =>
				error instanceof WalletSwitchError && error.reason === "unavailable",
		);
		assert.equal(probed, false);
	}
});

it("names why a wallet switch failed in a short line", () => {
	assert.equal(
		switchFailureReason(
			"desktop",
			new WalletSwitchError("unavailable", "desktop wallet is not available"),
		),
		"The desktop app didn't answer. Open it, then try again.",
	);
	assert.equal(
		switchFailureReason(
			"desktop",
			new WalletSwitchError(
				"unavailable",
				"The browser has not allowed this site to reach apps on this computer",
			),
		),
		"This browser hasn't let the site reach the desktop app.",
	);
	assert.match(
		switchFailureReason(
			"injected",
			new WalletSwitchError("unavailable", "injected wallet is not available"),
		),
		/No browser extension wallet answered/,
	);
	assert.equal(
		switchFailureReason(
			"injected",
			new WalletSwitchError("connect-failed", "User rejected"),
		),
		"The browser extension didn't connect: User rejected",
	);
	const long = switchFailureReason("desktop", new Error("x".repeat(500)));
	assert.ok(long.startsWith("Couldn't switch to the desktop app: "));
	assert.ok(long.length < 200);
});
