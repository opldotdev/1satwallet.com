import assert from "node:assert/strict";
import { afterEach, beforeEach, describe, it } from "node:test";
import type { AdvertisementToken } from "@bsv/message-box-client";
import {
	LookupResolver,
	PrivateKey,
	ProtoWallet,
	PushDrop,
	Transaction,
	Utils,
} from "@bsv/sdk";
import { sentStorageKey } from "@/components/wallet/wallet-discovery";
import {
	ADVERTISEMENT_PROTOCOL,
	readMessageboxAdvertisements,
} from "@/lib/wallet/messagebox-advertisements";
import {
	type Advertisement,
	DISCOVERY_MESSAGE,
	DISCOVERY_TOPIC,
	type DiscoveryDeps,
	DiscoveryError,
	discoveryStatus,
	type LookupAnswer,
	type SubmitResult,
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
const OWN = "https://box.primary.example/new";

const token = (host: string, txid = "b".repeat(64)): AdvertisementToken =>
	({
		host,
		txid,
		outputIndex: 0,
		lockingScript: {},
		beef: [],
	}) as unknown as AdvertisementToken;

const advertisement = (
	txid: string,
	fee: number | null = 12,
): Advertisement => ({
	txid,
	transaction: { txid } as unknown as Transaction,
	fee,
});

const refused: SubmitResult = {
	admitted: false,
	code: "ERR_ALL_HOSTS_REJECTED",
	description: "All mainnet topical hosts have rejected the transaction.",
	hosts: [{ host: "https://overlay.example", error: "HTTP 400" }],
};

function fakeDeps(over: {
	lookup?: Record<string, LookupAnswer | Error>;
	tokens?: AdvertisementToken[] | Error;
	unlisted?: Advertisement[] | Error;
	create?: () => Promise<Advertisement>;
	submit?: (txid: string) => Promise<SubmitResult>;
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
		advertisements: async () => {
			calls.push("query");
			if (over.tokens instanceof Error) throw over.tokens;
			return over.tokens ?? [];
		},
		client: {
			revokeHostAdvertisement: async (t: AdvertisementToken) => {
				calls.push(`revoke:${t.host}`);
				return (over.revoke ?? (async () => ({ txid: "d".repeat(64) })))(t);
			},
		} as unknown as DiscoveryDeps["client"],
		unlistedAdvertisements: async () => {
			calls.push("unlisted");
			if (over.unlisted instanceof Error) throw over.unlisted;
			return over.unlisted ?? [];
		},
		createAdvertisement: async () => {
			calls.push("create");
			return (over.create ?? (async () => advertisement("c".repeat(64))))();
		},
		submit: async (transaction) => {
			const txid = (transaction as unknown as { txid: string }).txid;
			calls.push(`submit:${txid.slice(0, 1)}`);
			return (over.submit ?? (async () => ({ admitted: true }) as const))(txid);
		},
	};
	return { deps, calls };
}

const rejectsWith = (message: string) => (error: unknown) =>
	error instanceof DiscoveryError && error.userMessage === message;

describe("overlay advertisement reader", () => {
	it("verifies signed advertisements and rejects malformed receipts the resolver omits", async () => {
		const wallet = new ProtoWallet(PrivateKey.fromRandom());
		const { publicKey } = await wallet.getPublicKey({ identityKey: true });
		const script = await new PushDrop(wallet).lock(
			[Utils.toArray(publicKey, "hex"), Utils.toArray(`${OWN}/`, "utf8")],
			[...ADVERTISEMENT_PROTOCOL],
			"1",
			"anyone",
			true,
		);
		const transaction = new Transaction();
		transaction.addOutput({ lockingScript: script, satoshis: 1 });
		const valid = { beef: transaction.toBEEF(), outputIndex: 0 };
		let outputs = [valid];
		let offline = false;
		const resolver = new LookupResolver({
			hostOverrides: { ls_messagebox: ["https://overlay.example"] },
			facilitator: {
				lookup: async () => {
					if (offline) throw new Error("offline");
					return { type: "output-list", outputs };
				},
			},
		});
		const [listed] = await readMessageboxAdvertisements(resolver, publicKey);
		assert.equal(listed.host, OWN);
		assert.equal(listed.txid, transaction.id("hex"));

		outputs = [valid, { beef: [1, 2, 3], outputIndex: 0 }];
		await assert.rejects(readMessageboxAdvertisements(resolver, publicKey));
		outputs = [];
		assert.deepEqual(
			await readMessageboxAdvertisements(resolver, publicKey),
			[],
		);
		offline = true;
		await assert.rejects(
			readMessageboxAdvertisements(resolver, publicKey),
			/could not verify/,
		);
	});

	it("scopes pending markers to canonical box URLs", () => {
		assert.equal(
			sentStorageKey("test", identityKey, OWN),
			sentStorageKey("test", identityKey, `${OWN}/`),
		);
		assert.notEqual(
			sentStorageKey("test", identityKey, OWN),
			sentStorageKey("test", identityKey, "https://box.primary.example/old"),
		);
	});
});

describe("discovery status", () => {
	it("is off only when an overlay host answered with nothing", async () => {
		const { deps, calls } = fakeDeps({});
		assert.deepEqual(await discoveryStatus(deps, identityKey), {
			own: [],
			other: [],
		});
		assert.deepEqual(calls, ["query"]);
	});

	it("can't be checked when no overlay host answered", async () => {
		const { deps } = fakeDeps({
			tokens: new Error("No overlay host answered"),
		});
		await assert.rejects(
			discoveryStatus(deps, identityKey),
			rejectsWith(DISCOVERY_MESSAGE.unchecked),
		);
	});

	it("can't be checked when the lookup throws", async () => {
		const { deps } = fakeDeps({
			tokens: new Error("No competent hosts"),
		});
		await assert.rejects(
			discoveryStatus(deps, identityKey),
			rejectsWith(DISCOVERY_MESSAGE.unchecked),
		);
	});

	it("splits listed advertisements by the own box", async () => {
		const own = token(`${OWN}/`);
		const other = token("https://box.primary.example/old");
		const { deps } = fakeDeps({
			tokens: [own, other],
		});
		assert.deepEqual(await discoveryStatus(deps, identityKey), {
			own: [own],
			other: [other],
		});
	});

	it("never reads listed-but-unread as off", async () => {
		const { deps } = fakeDeps({
			tokens: new Error("Invalid advertisement signature"),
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

	it("pays for one advertisement once a host takes the topic", async () => {
		const { deps, calls } = fakeDeps({
			lookup: { ls_ship: { outputs: 1, answered: true } },
		});
		assert.deepEqual(await turnOnDiscovery(deps), {
			txid: "c".repeat(64),
			paid: true,
		});
		assert.deepEqual(calls, [
			"lookup:ls_ship",
			"unlisted",
			"create",
			"submit:c",
		]);
		assert.equal(DISCOVERY_TOPIC, "tm_messagebox");
	});

	it("says plainly that the fee was paid when no host admits it", async () => {
		const { deps } = fakeDeps({
			lookup: { ls_ship: { outputs: 1, answered: true } },
			submit: async () => refused,
		});
		await assert.rejects(
			turnOnDiscovery(deps),
			rejectsWith(DISCOVERY_MESSAGE.notAdmitted(12)),
		);
		assert.match(
			DISCOVERY_MESSAGE.notAdmitted(12),
			/paid the 12 sats network fee/,
		);
		assert.match(DISCOVERY_MESSAGE.notAdmitted(null), /paid the network fee/);
	});

	it("treats a submit that throws as a refusal", async () => {
		const { deps } = fakeDeps({
			lookup: { ls_ship: { outputs: 1, answered: true } },
			submit: async () => {
				throw new Error("BEEF incomplete");
			},
		});
		await assert.rejects(
			turnOnDiscovery(deps),
			rejectsWith(DISCOVERY_MESSAGE.notAdmitted(12)),
		);
	});

	it("offers a refused advertisement again before paying for another", async () => {
		const { deps, calls } = fakeDeps({
			lookup: { ls_ship: { outputs: 1, answered: true } },
			unlisted: [advertisement("a".repeat(64))],
		});
		assert.deepEqual(await turnOnDiscovery(deps), {
			txid: "a".repeat(64),
			paid: false,
		});
		assert.deepEqual(calls, ["lookup:ls_ship", "unlisted", "submit:a"]);
	});

	it("spends nothing when the free retry is refused too", async () => {
		const { deps, calls } = fakeDeps({
			lookup: { ls_ship: { outputs: 1, answered: true } },
			unlisted: [advertisement("a".repeat(64)), advertisement("b".repeat(64))],
			submit: async () => refused,
		});
		await assert.rejects(
			turnOnDiscovery(deps),
			rejectsWith(DISCOVERY_MESSAGE.notAdmittedAgain),
		);
		assert.deepEqual(calls, [
			"lookup:ls_ship",
			"unlisted",
			"submit:a",
			"submit:b",
		]);
	});

	it("spends nothing when unlisted advertisements couldn't be checked", async () => {
		const { deps, calls } = fakeDeps({
			lookup: { ls_ship: { outputs: 1, answered: true } },
			unlisted: new Error("No overlay host answered"),
		});
		await assert.rejects(
			turnOnDiscovery(deps),
			rejectsWith(DISCOVERY_MESSAGE.unchecked),
		);
		assert.deepEqual(calls, ["lookup:ls_ship", "unlisted"]);
	});

	it("says nothing was spent when the wallet couldn't make it", async () => {
		const { deps } = fakeDeps({
			lookup: { ls_ship: { outputs: 1, answered: true } },
			create: async () => {
				throw new Error("Insufficient funds");
			},
		});
		await assert.rejects(
			turnOnDiscovery(deps),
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
