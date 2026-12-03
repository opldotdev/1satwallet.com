import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { join } from "node:path";
import { describe, it } from "node:test";
import type { Bsv21Balance, WalletOutput } from "@1sat/actions";
import {
	buildRadarBlips,
	RADAR_LIMITS,
	type RadarInput,
	sectorAngle,
	sizeForSats,
	sweepDelay,
} from "../lib/wallet/radar-blips";

const empty: RadarInput = {
	balanceSats: null,
	exchangeRate: null,
	ordinals: [],
	tokens: [],
	locks: [],
	currentHeight: null,
	privacyMode: false,
};

function ordinal(n: number, name?: string): WalletOutput {
	return {
		outpoint: `${n.toString(16).padStart(64, "0")}.0`,
		satoshis: 1,
		spendable: true,
		tags: name ? [`name:${name}`] : [],
	};
}

function token(id: string, amt: string, dec = 0, pending = 0n): Bsv21Balance {
	return {
		p: "bsv-20",
		id,
		sym: id.toUpperCase(),
		dec,
		amt,
		all: { confirmed: BigInt(amt) - pending, pending },
		listed: { confirmed: 0n, pending: 0n },
	} as Bsv21Balance;
}

describe("wallet radar blips", () => {
	it("draws nothing for an empty wallet", () => {
		assert.deepEqual(buildRadarBlips(empty), []);
	});

	it("puts each kind in its own quarter, clockwise from north", () => {
		const blips = buildRadarBlips({
			...empty,
			balanceSats: 50_000_000,
			ordinals: [ordinal(1)],
			tokens: [token("abc", "10")],
			locks: [
				{
					id: "1",
					outpoint: "aa_0",
					satoshis: 1000,
					until: 900,
					spendable: false,
				},
			],
			currentHeight: 800,
		});
		const quarter = (kind: string) =>
			Math.floor((blips.find((b) => b.kind === kind)?.angle ?? -1) / 90);
		assert.equal(quarter("coins"), 0);
		assert.equal(quarter("tokens"), 1);
		assert.equal(quarter("ordinals"), 2);
		assert.equal(quarter("locks"), 3);
		for (const b of blips) {
			assert.ok(b.x >= 0 && b.x <= 1 && b.y >= 0 && b.y <= 1, b.id);
		}
	});

	it("keeps a blip's angle stable for the same id", () => {
		assert.equal(sectorAngle("ordinals", "x"), sectorAngle("ordinals", "x"));
	});

	it("sizes by value on a log scale, USD when there is a rate", () => {
		assert.ok(sizeForSats(100_000_000, 50) > sizeForSats(1_000_000, 50));
		assert.ok(sizeForSats(1, 50) > 0);
		// A whale is capped rather than swamping the radar.
		assert.equal(sizeForSats(1e15, 50), sizeForSats(1e16, 50));
		assert.ok(sizeForSats(100_000_000, null) > sizeForSats(10_000, null));
	});

	it("places the newest ordinals nearest the bullseye and caps them", () => {
		const outputs = Array.from({ length: 40 }, (_, i) => ordinal(i, `n${i}`));
		const blips = buildRadarBlips({ ...empty, ordinals: outputs });
		assert.equal(blips.length, RADAR_LIMITS.ordinals);
		const newest = blips.find((b) => b.name === "n39");
		const older = blips.find((b) => b.name === "n24");
		assert.ok(newest && older);
		assert.ok(newest.distance < older.distance);
		assert.equal(
			blips.find((b) => b.name === "n0"),
			undefined,
			"the oldest beyond the cap are left off",
		);
	});

	it("brings tokens with pending activity in close", () => {
		const blips = buildRadarBlips({
			...empty,
			tokens: [token("old", "5"), token("new", "5", 0, 2n), token("mid", "5")],
		});
		const d = (id: string) =>
			blips.find((b) => b.id === `token:${id}`)?.distance ?? 99;
		assert.ok(d("new") < d("mid") && d("mid") < d("old"));
	});

	it("puts locks that open sooner nearer", () => {
		const blips = buildRadarBlips({
			...empty,
			currentHeight: 1000,
			locks: [
				{
					id: "a",
					outpoint: "a_0",
					satoshis: 1000,
					until: 50_000,
					spendable: false,
				},
				{
					id: "b",
					outpoint: "b_0",
					satoshis: 1000,
					until: 1010,
					spendable: false,
				},
				{
					id: "c",
					outpoint: "c_0",
					satoshis: 1000,
					until: 900,
					spendable: true,
				},
			],
		});
		const d = (o: string) =>
			blips.find((b) => b.id === `lock:${o}`)?.distance ?? 99;
		assert.ok(d("c_0") < d("b_0") && d("b_0") < d("a_0"));
	});

	it("hides values in privacy mode", () => {
		const blips = buildRadarBlips({
			...empty,
			balanceSats: 1000,
			tokens: [token("abc", "10")],
			privacyMode: true,
		});
		assert.ok(blips.length === 2 && blips.every((b) => b.value === null));
	});

	it("lights a blip when the sweep reaches its angle", () => {
		// Progress (t - delay) / period is 0 at t = angle / 360 * period.
		const period = 6;
		for (const angle of [0, 90, 200, 359]) {
			const t = (angle / 360) * period;
			const progress =
				((((t - sweepDelay(angle, period)) / period) % 1) + 1) % 1;
			assert.ok(progress < 1e-9 || 1 - progress < 1e-9, String(angle));
		}
	});
});

describe("wallet radar component", () => {
	const read = (path: string) =>
		readFileSync(join(process.cwd(), path), "utf8");
	const tsx = read("components/wallet/wallet-radar.tsx");
	const css = read("components/wallet/wallet-radar.module.css");

	it("fetches nothing of its own", () => {
		assert.match(tsx, /queryFn: skipToken/);
		assert.doesNotMatch(tsx, /fetch\(|refetchInterval|setInterval/);
	});

	it("keeps the sweep period in step with the CSS", () => {
		const seconds = tsx.match(/SWEEP_SECONDS = (\d+)/)?.[1];
		assert.match(css, new RegExp(`--radar-sweep-seconds: ${seconds}s;`));
	});

	it("takes its colors from theme tokens and stops moving for reduced motion", () => {
		assert.doesNotMatch(css, /#[0-9a-f]{3,8}\b|rgb\(/i);
		assert.match(css, /@media \(prefers-reduced-motion: reduce\)/);
	});

	it("no longer uses the radar picture", () => {
		assert.doesNotMatch(
			read("components/wallet/wallet-home.tsx"),
			/radar\.png/,
		);
	});
});
