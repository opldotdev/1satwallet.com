/**
 * Handle ideas for registration, to steer new accounts toward distinctive
 * names instead of squatting short or generic ones. iOS
 * `HandleSuggestions.swift` implements the same algorithm on the same word
 * lists (`handle-words.ts`), so a fixed sequence of random draws suggests the
 * same names on both clients.
 *
 * Each pick consumes exactly one random value r in [0, 1), and an index is
 * `floor(r * listLength)`. Slot patterns, in order:
 * - no seed: adj-noun, adj-noun, adjnounNN (NN = 10 + floor(r * 90));
 * - a seed: seed-noun, adj-seed, seed-NNN (NNN = 100 + floor(r * 900)).
 * A draw that isn't a valid new handle, or repeats one already suggested or
 * shown, is drawn again, up to `DRAWS_PER_SLOT` times.
 */

import type { HandleAvailability } from "@/lib/wallet/handle-registration";
import { normalizeHandleUsername } from "@/lib/wallet/handle-registration";
import { HANDLE_ADJECTIVES, HANDLE_NOUNS } from "@/lib/wallet/handle-words";
import { formatHandle } from "@/lib/wallet/handles";

/** A random source in [0, 1), like `Math.random`. */
export type Rng = () => number;

export const DRAWS_PER_SLOT = 10;
/** How long one idea's availability check may take before it shows as unknown. */
export const SUGGESTION_CHECK_TIMEOUT_MS = 3_000;

const SEED_MAX_LENGTH = 20;
const GENERIC_SEED = /^(account|wallet|main|default|my)[- ]?\d*$/;
/** Seeds never suggested as a handle's base: crypto and staff-sounding words. */
const SEED_BLOCKLIST: ReadonlySet<string> = new Set([
	"admin",
	"bitcoin",
	"bsv",
	"official",
	"sat",
	"support",
	"wallet",
]);

/**
 * An account name as a handle base: lowercased, diacritics stripped to ASCII,
 * each run of anything but `a-z0-9` as one hyphen, hyphens trimmed from both
 * ends, cut to 20 characters (and trimmed again). Null when nothing usable
 * is left: empty, shorter than 2, a generic name like "Account 1" or
 * "Wallet", or a blocklisted word.
 */
export function seedLabel(name: string | null | undefined): string | null {
	if (!name) return null;
	const label = name
		.normalize("NFKD")
		.replace(/\p{M}/gu, "")
		.toLowerCase()
		.replace(/[^a-z0-9]+/g, "-")
		.replace(/^-+|-+$/g, "")
		.slice(0, SEED_MAX_LENGTH)
		.replace(/-+$/, "");
	if (
		label.length < 2 ||
		GENERIC_SEED.test(label) ||
		SEED_BLOCKLIST.has(label)
	) {
		return null;
	}
	return label;
}

const pick = (list: readonly string[], rng: Rng): string =>
	list[Math.min(list.length - 1, Math.floor(rng() * list.length))];

const number = (from: number, span: number, rng: Rng): number =>
	from + Math.min(span - 1, Math.floor(rng() * span));

/** One draw for `slot`, consuming the slot pattern's random values in order. */
function draw(slot: number, seed: string | null, rng: Rng): string {
	const pattern = slot % 3;
	if (seed === null) {
		const adjective = pick(HANDLE_ADJECTIVES, rng);
		const noun = pick(HANDLE_NOUNS, rng);
		return pattern === 2
			? `${adjective}${noun}${number(10, 90, rng)}`
			: `${adjective}-${noun}`;
	}
	if (pattern === 0) return `${seed}-${pick(HANDLE_NOUNS, rng)}`;
	if (pattern === 1) return `${pick(HANDLE_ADJECTIVES, rng)}-${seed}`;
	return `${seed}-${number(100, 900, rng)}`;
}

/**
 * Up to `count` new, distinct handle names, none in `exclude`. `seed` is
 * cleaned with `seedLabel`; one that cleans to nothing suggests as no seed.
 */
export function suggestHandles(
	seed: string | null,
	count = 3,
	rng: Rng = Math.random,
	exclude: Iterable<string> = [],
): string[] {
	const label = seed === null ? null : seedLabel(seed);
	const seen = new Set(exclude);
	const names: string[] = [];
	for (let slot = 0; slot < count; slot++) {
		for (let attempt = 0; attempt < DRAWS_PER_SLOT; attempt++) {
			const name = normalizeHandleUsername(draw(slot, label, rng));
			if (name && !seen.has(name)) {
				seen.add(name);
				names.push(name);
				break;
			}
		}
	}
	return names;
}

export interface HandleSuggestion {
	name: string;
	/** `available`, or `unknown` when the check failed or timed out. */
	availability: HandleAvailability;
}

/** `check`, answered as `unknown` when it fails or takes longer than `ms`. */
async function checkWithin(
	name: string,
	handle: string,
	check: (name: string) => Promise<HandleAvailability>,
	ms: number,
): Promise<HandleAvailability> {
	const unknown: HandleAvailability = { kind: "unknown", handle };
	let timer: ReturnType<typeof setTimeout> | undefined;
	const timeout = new Promise<HandleAvailability>((resolve) => {
		timer = setTimeout(() => {
			console.error("[handles] checking a handle idea timed out", {
				handle,
				ms,
			});
			resolve(unknown);
		}, ms);
	});
	try {
		return await Promise.race([
			check(name).catch((error: unknown) => {
				console.error("[handles] checking a handle idea failed", {
					handle,
					error,
				});
				return unknown;
			}),
			timeout,
		]);
	} finally {
		clearTimeout(timer);
	}
}

const offerable = (a: HandleAvailability) =>
	a.kind === "available" || a.kind === "unknown";

/**
 * Handle ideas checked with the host: `count` names (`suggestHandles`, none
 * already `shown`) checked in parallel, each within `timeoutMs`. Available
 * and unknown ones are kept; taken, yours and invalid ones are dropped and
 * replaced by one more round of draws. What is left is answered, 0 to
 * `count` ideas.
 */
export async function suggestAvailableHandles(options: {
	seed: string | null;
	domain: string;
	check: (name: string) => Promise<HandleAvailability>;
	shown?: Iterable<string>;
	count?: number;
	rng?: Rng;
	timeoutMs?: number;
}): Promise<HandleSuggestion[]> {
	const {
		seed,
		domain,
		check,
		count = 3,
		rng = Math.random,
		timeoutMs = SUGGESTION_CHECK_TIMEOUT_MS,
	} = options;
	const seen = new Set(options.shown ?? []);
	const round = async (names: string[]) => {
		for (const name of names) seen.add(name);
		const checked = await Promise.all(
			names.map(async (name) => ({
				name,
				availability: await checkWithin(
					name,
					formatHandle({ handle: name, domain }),
					check,
					timeoutMs,
				),
			})),
		);
		return checked.filter((s) => offerable(s.availability));
	};
	const kept = await round(suggestHandles(seed, count, rng, seen));
	if (kept.length >= count) return kept;
	const more = await round(
		suggestHandles(seed, count - kept.length, rng, seen),
	);
	return [...kept, ...more];
}
