import assert from "node:assert/strict";
import { afterEach, beforeEach, describe, it } from "node:test";
import type { AdvertisementToken } from "@bsv/message-box-client";
import {
	DISCOVERY_MESSAGE,
	DISCOVERY_TOPIC,
	type DiscoveryDeps,
	DiscoveryError,
	discoveryStatus,
	type LookupAnswer,
	turnOffDiscovery,
	turnOnDiscovery,
} from "@/lib/wallet/messagebox-discovery";

const quiet = { error: console.error };
beforeEach(() => {
	console.error = () => {};
});
afterEach(() => {
	console.error = quiet.error;
});

const identityKey = `02${"a".repeat(64)}`;
const OWN = "https://messagebox.1sat.app";

const token = (host: string, txid = "b".repeat(64)): AdvertisementToken =>
	({
		host,
		txid,
		outputIndex: 0,
		lockingScript: {},
		beef: [],
	}) as unknown as AdvertisementToken;

function fakeDeps(over: {
	lookup?: Record<string, LookupAnswer | Error>;
	tokens?: AdvertisementToken[];
	anoint?: () => Promise<{ txid: string }>;
	revoke?: (t: AdvertisementToken) => Promise<{ txid: string }>;
}) {
	const calls: string[] = [];
	const deps: DiscoveryDeps = {
		ownHost: OWN,
		lookup: async (service) => {
			calls.push(`lookup:${service}`);
			const answer = over.lookup?.[service] ?? { outputs: 0, answered: true };
			if (answer instanceof Error) throw answer;
			return answer;
		},
		client: {
			queryAdvertisements: async () => {
				calls.push("query");
				return over.tokens ?? [];
			},
			anointHost: async (host: string) => {
				calls.push(`anoint:${host}`);
				return (over.anoint ?? (async () => ({ txid: "c".repeat(64) })))();
			},
			revokeHostAdvertisement: async (t: AdvertisementToken) => {
				calls.push(`revoke:${t.host}`);
				return (over.revoke ?? (async () => ({ txid: "d".repeat(64) })))(t);
			},
		} as unknown as DiscoveryDeps["client"],
	};
	return { deps, calls };
}

const rejectsWith = (message: string) => (error: unknown) =>
	error instanceof DiscoveryError && error.userMessage === message;

describe("discovery status", () => {
	it("is off only when an overlay host answered with nothing", async () => {
		const { deps, calls } = fakeDeps({});
		assert.deepEqual(await discoveryStatus(deps, identityKey), {
			own: [],
			other: [],
		});
		assert.deepEqual(calls, ["lookup:ls_messagebox"]);
	});

	it("can't be checked when no overlay host answered", async () => {
		const { deps } = fakeDeps({
			lookup: { ls_messagebox: { outputs: 0, answered: false } },
		});
		await assert.rejects(
			discoveryStatus(deps, identityKey),
			rejectsWith(DISCOVERY_MESSAGE.unchecked),
		);
	});

	it("can't be checked when the lookup throws", async () => {
		const { deps } = fakeDeps({
			lookup: { ls_messagebox: new Error("No competent hosts") },
		});
		await assert.rejects(
			discoveryStatus(deps, identityKey),
			rejectsWith(DISCOVERY_MESSAGE.unchecked),
		);
	});

	it("splits listed advertisements by the own box", async () => {
		const own = token(`${OWN}/`);
		const other = token("https://messagebox.bsvblockchain.tech");
		const { deps } = fakeDeps({
			lookup: { ls_messagebox: { outputs: 2, answered: true } },
			tokens: [own, other],
		});
		assert.deepEqual(await discoveryStatus(deps, identityKey), {
			own: [own],
			other: [other],
		});
	});

	it("never reads listed-but-unread as off", async () => {
		const { deps } = fakeDeps({
			lookup: { ls_messagebox: { outputs: 1, answered: true } },
			tokens: [],
		});
		await assert.rejects(
			discoveryStatus(deps, identityKey),
			rejectsWith(DISCOVERY_MESSAGE.unchecked),
		);
	});
});

describe("turning discovery on", () => {
	it("spends nothing when no overlay host takes the topic", async () => {
		const { deps, calls } = fakeDeps({
			lookup: { ls_ship: { outputs: 0, answered: true } },
		});
		await assert.rejects(
			turnOnDiscovery(deps),
			rejectsWith(DISCOVERY_MESSAGE.noHosts),
		);
		assert.deepEqual(calls, ["lookup:ls_ship"]);
	});

	it("spends nothing when SHIP couldn't be asked", async () => {
		const { deps, calls } = fakeDeps({
			lookup: { ls_ship: new Error("offline") },
		});
		await assert.rejects(
			turnOnDiscovery(deps),
			rejectsWith(DISCOVERY_MESSAGE.unchecked),
		);
		assert.deepEqual(calls, ["lookup:ls_ship"]);
	});

	it("anoints the own box once a host takes the topic", async () => {
		const { deps, calls } = fakeDeps({
			lookup: { ls_ship: { outputs: 1, answered: true } },
		});
		assert.deepEqual(await turnOnDiscovery(deps), { txid: "c".repeat(64) });
		assert.deepEqual(calls, ["lookup:ls_ship", `anoint:${OWN}`]);
		assert.equal(DISCOVERY_TOPIC, "tm_messagebox");
	});

	it("names an overlay refusal apart from other failures", async () => {
		const refused = fakeDeps({
			lookup: { ls_ship: { outputs: 1, answered: true } },
			anoint: async () => {
				throw new Error("Anoint failed: broadcast did not return a txid");
			},
		});
		await assert.rejects(
			turnOnDiscovery(refused.deps),
			rejectsWith(DISCOVERY_MESSAGE.notAdmitted),
		);
		const other = fakeDeps({
			lookup: { ls_ship: { outputs: 1, answered: true } },
			anoint: async () => {
				throw new Error("Insufficient funds");
			},
		});
		await assert.rejects(
			turnOnDiscovery(other.deps),
			rejectsWith(DISCOVERY_MESSAGE.failedOn),
		);
	});
});

describe("turning discovery off", () => {
	it("revokes every advertisement, even after one fails", async () => {
		const a = token(OWN, "1".repeat(64));
		const b = token("https://other.example", "2".repeat(64));
		const { deps, calls } = fakeDeps({
			revoke: async (t) => {
				if (t === a) throw new Error("signAction failed");
				return { txid: "e".repeat(64) };
			},
		});
		await assert.rejects(
			turnOffDiscovery(deps, [a, b]),
			rejectsWith(DISCOVERY_MESSAGE.failedOff),
		);
		assert.deepEqual(calls, [`revoke:${OWN}`, "revoke:https://other.example"]);
	});

	it("succeeds when every revoke went out", async () => {
		const { deps } = fakeDeps({});
		await turnOffDiscovery(deps, [token(OWN)]);
	});
});
