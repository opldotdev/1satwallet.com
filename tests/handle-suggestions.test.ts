import assert from "node:assert/strict";
import { afterEach, beforeEach, describe, it } from "node:test";
import {
	type HandleAvailability,
	normalizeHandleUsername,
} from "@/lib/wallet/handle-registration";
import {
	type Rng,
	seedLabel,
	suggestAvailableHandles,
	suggestHandles,
} from "@/lib/wallet/handle-suggestions";
import { HANDLE_ADJECTIVES, HANDLE_NOUNS } from "@/lib/wallet/handle-words";

const quiet = { error: console.error };
beforeEach(() => {
	console.error = () => {};
});
afterEach(() => {
	console.error = quiet.error;
});

/** The spec's test vector, shared with iOS `HandleSuggestionsTests`. */
const VECTOR = [
	0.0, 0.5, 0.99, 0.25, 0.75, 0.1, 0.6, 0.33, 0.9, 0.42, 0.05, 0.8,
];
const vector = (): Rng => {
	let i = 0;
	return () => VECTOR[i++ % VECTOR.length];
};

/** A seeded PRNG (mulberry32), so the random batches repeat. */
function seeded(seed: number): Rng {
	let a = seed >>> 0;
	return () => {
		a = (a + 0x6d2b79f5) >>> 0;
		let t = a;
		t = Math.imul(t ^ (t >>> 15), t | 1);
		t ^= t + Math.imul(t ^ (t >>> 7), t | 61);
		return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
	};
}

describe("handle words", () => {
	it("are the pinned lists, so they can't drift from iOS", () => {
		assert.equal(HANDLE_ADJECTIVES.length, 40);
		assert.equal(HANDLE_NOUNS.length, 40);
		assert.equal(HANDLE_ADJECTIVES.join("").length, 210);
		assert.equal(HANDLE_NOUNS.join("").length, 219);
		assert.equal(HANDLE_ADJECTIVES[0], "amber");
		assert.equal(HANDLE_ADJECTIVES.at(-1), "zesty");
		assert.equal(HANDLE_NOUNS[0], "acorn");
		assert.equal(HANDLE_NOUNS.at(-1), "zephyr");
		for (const word of [...HANDLE_ADJECTIVES, ...HANDLE_NOUNS]) {
			assert.match(word, /^[a-z]{3,7}$/);
		}
		assert.equal(new Set(HANDLE_ADJECTIVES).size, 40);
		assert.equal(new Set(HANDLE_NOUNS).size, 40);
	});
});

describe("suggestHandles", () => {
	it("matches the shared test vector", () => {
		assert.deepEqual(suggestHandles(null, 3, vector()), [
			"amber-meteor",
			"zesty-fern",
			"solarcanyon64",
		]);
		assert.deepEqual(suggestHandles("luke", 3, vector()), [
			"luke-acorn",
			"noble-luke",
			"luke-991",
		]);
	});

	it("makes valid, distinct names of at least 4 characters in 1000 random batches", () => {
		const rng = seeded(169);
		for (let batch = 0; batch < 1000; batch++) {
			const seed = batch % 2 === 0 ? null : "jo";
			const names = suggestHandles(seed, 3, rng);
			assert.equal(names.length, 3);
			assert.equal(new Set(names).size, 3);
			for (const name of names) {
				assert.equal(normalizeHandleUsername(name), name, name);
				assert.ok(name.length >= 4, name);
			}
		}
	});

	it("draws again for a name already shown", () => {
		const first = suggestHandles(null, 3, vector());
		const next = suggestHandles(null, 3, vector(), first);
		assert.equal(next.length, 3);
		for (const name of next) assert.ok(!first.includes(name), name);
	});

	it("suggests without a seed when the seed cleans to nothing", () => {
		assert.deepEqual(
			suggestHandles("Account 1", 3, vector()),
			suggestHandles(null, 3, vector()),
		);
	});
});

describe("seedLabel", () => {
	it("cleans an account name into a handle base", () => {
		assert.equal(seedLabel("Luke L."), "luke-l");
		assert.equal(seedLabel("José Núñez"), "jose-nunez");
		assert.equal(seedLabel("a".repeat(40)), "a".repeat(20));
		assert.equal(seedLabel(`${"a".repeat(19)} b`), "a".repeat(19));
	});

	it("leaves out generic, short, blocklisted and empty names", () => {
		for (const name of [
			"Account 1",
			"account",
			"Wallet",
			"wallet 2",
			"Main",
			"Default",
			"My",
			"my-3",
			"🦊🌲",
			"",
			"x",
			"  ",
			"Bitcoin",
			"BSV",
			"support",
			"admin",
			"Official",
			null,
			undefined,
		]) {
			assert.equal(seedLabel(name), null, String(name));
		}
	});
});

describe("suggestAvailableHandles", () => {
	const answers =
		(by: (name: string) => HandleAvailability["kind"] | "hang" | "throw") =>
		async (name: string): Promise<HandleAvailability> => {
			const kind = by(name);
			const handle = `@${name}@testnet.1sat.app`;
			if (kind === "hang") return new Promise(() => {});
			if (kind === "throw") throw new Error("down");
			return kind === "invalid" ? { kind } : { kind, handle };
		};

	it("drops taken and yours, keeps unknown and timed-out ideas, and draws replacements once", async () => {
		const checked: string[] = [];
		const ideas = await suggestAvailableHandles({
			seed: null,
			domain: "testnet.1sat.app",
			rng: vector(),
			timeoutMs: 20,
			check: async (name) => {
				checked.push(name);
				const by: Record<string, HandleAvailability["kind"] | "hang"> = {
					"amber-meteor": "taken",
					"zesty-fern": "hang",
					solarcanyon64: "yours",
				};
				return answers((n) => by[n] ?? "available")(name);
			},
		});
		assert.deepEqual(checked.slice(0, 3), [
			"amber-meteor",
			"zesty-fern",
			"solarcanyon64",
		]);
		assert.equal(checked.length, 5);
		assert.equal(ideas.length, 3);
		assert.deepEqual(ideas[0], {
			name: "zesty-fern",
			availability: { kind: "unknown", handle: "@zesty-fern@testnet.1sat.app" },
		});
		for (const idea of ideas.slice(1)) {
			assert.equal(idea.availability.kind, "available");
			assert.ok(!["amber-meteor", "solarcanyon64"].includes(idea.name));
		}
	});

	it("shows what's left after one replacement round, and never what was shown", async () => {
		const ideas = await suggestAvailableHandles({
			seed: null,
			domain: "testnet.1sat.app",
			rng: vector(),
			check: answers(() => "taken"),
		});
		assert.deepEqual(ideas, []);
		const shown = suggestHandles(null, 3, vector());
		const fresh = await suggestAvailableHandles({
			seed: null,
			domain: "testnet.1sat.app",
			rng: vector(),
			shown,
			check: answers(() => "throw"),
		});
		assert.equal(fresh.length, 3);
		for (const idea of fresh) {
			assert.ok(!shown.includes(idea.name));
			assert.equal(idea.availability.kind, "unknown");
		}
	});
});
