import assert from "node:assert/strict";
import { describe, it } from "node:test";
import { BSV_RATE_URL, fetchBsvRate, parseBsvRate } from "@/lib/price/bsv-rate";
import {
	formatAmount,
	formatSats,
	formatUsd,
	formatUsdPerBsv,
} from "@/lib/price/format";
import {
	bsvToSats,
	PriceError,
	parseSats,
	roundDecimal,
	satsToBsv,
	satsToUsd,
	usdToSats,
} from "@/lib/price/money";

const fetchedAt = new Date("2026-12-09T15:04:00.000Z");

function kindOf(fn: () => unknown): string | undefined {
	try {
		fn();
	} catch (error) {
		return error instanceof PriceError ? error.kind : "other";
	}
	return undefined;
}

describe("BSV rate", () => {
	it("keeps WhatsOnChain's rate as the decimal text it sent", () => {
		assert.deepEqual(
			parseBsvRate(
				'{"rate":15.0015,"time":1796854195,"currency":"USD"}',
				fetchedAt,
			),
			{ usdPerBsv: "15.0015", fetchedAt: "2026-12-09T15:04:00.000Z" },
		);
		assert.equal(
			parseBsvRate('{"rate": 52, "currency": "USD"}', fetchedAt).usdPerBsv,
			"52",
		);
		// More digits than a float holds stay exact.
		assert.equal(
			parseBsvRate('{"currency":"USD","rate":20.4800000000000001}', fetchedAt)
				.usdPerBsv,
			"20.4800000000000001",
		);
	});

	it("refuses anything that is not a positive USD rate", () => {
		const bad = [
			"null",
			"not json",
			'"14.07"',
			"[]",
			'{"rate":14.07,"currency":"EUR"}',
			'{"rate":"14.07","currency":"USD"}',
			'{"rate":0,"currency":"USD"}',
			'{"rate":-1,"currency":"USD"}',
			'{"rate":1e-9,"currency":"USD"}',
			'{"currency":"USD"}',
		];
		for (const body of bad) {
			assert.throws(() => parseBsvRate(body, fetchedAt), body);
		}
	});

	it("fetches once from WhatsOnChain and fails loudly on HTTP errors", async () => {
		const urls: string[] = [];
		const ok = (async (url: string) => {
			urls.push(url);
			return new Response(JSON.stringify({ rate: 14.07, currency: "USD" }));
		}) as unknown as typeof fetch;
		assert.deepEqual(await fetchBsvRate(ok, () => fetchedAt), {
			usdPerBsv: "14.07",
			fetchedAt: "2026-12-09T15:04:00.000Z",
		});
		assert.deepEqual(urls, [BSV_RATE_URL]);

		const down = (async () =>
			new Response("nope", { status: 503 })) as unknown as typeof fetch;
		await assert.rejects(fetchBsvRate(down), /HTTP 503/);
	});
});

// Vectors shared with the app's AgentPriceTests (rate 52.31).
describe("exact conversions", () => {
	it("converts sats and BSV exactly", () => {
		assert.equal(satsToBsv(1n), "0.00000001");
		assert.equal(satsToUsd(1n, "52.31"), "0.0000005231");
		assert.equal(bsvToSats("1"), 100_000_000n);
		assert.equal(satsToUsd(100_000_000n, "52.31"), "52.31");
		assert.equal(bsvToSats("0.01"), 1_000_000n);
		assert.equal(bsvToSats("0.00000001"), 1n);
	});

	it("stays exact past what a float holds", () => {
		assert.equal(bsvToSats("21000000"), 2_100_000_000_000_000n);
		assert.equal(satsToUsd(2_100_000_000_000_000n, "52.31"), "1098510000");
		assert.equal(parseSats("9007199254740993"), 9_007_199_254_740_993n);
		assert.equal(satsToBsv(9_007_199_254_740_993n), "90071992.54740993");
		assert.equal(
			satsToUsd(9_007_199_254_740_993n, "52.31"),
			"4711665930.1550134383",
		);
		assert.equal(parseSats("9223372036854775807"), 9_223_372_036_854_775_807n);
		assert.equal(
			kindOf(() => parseSats("9223372036854775808")),
			"tooLarge",
		);
	});

	it("rounds dollars to the nearest whole sat and says so", () => {
		assert.deepEqual(usdToSats("1", "52.31"), {
			sats: 1_911_680n,
			roundedToSat: true,
		});
		assert.deepEqual(usdToSats("2500", "52.31"), {
			sats: 4_779_200_918n,
			roundedToSat: true,
		});
		assert.deepEqual(usdToSats("52.31", "52.31"), {
			sats: 100_000_000n,
			roundedToSat: false,
		});
		// Half a sat rounds up: $0.000000005 at $1/BSV is 0.5 sat.
		assert.equal(usdToSats("0.000000005", "1").sats, 1n);
		assert.equal(usdToSats("0.000000004", "1").sats, 0n);
	});

	it("round-trips sats through dollars and BSV", () => {
		for (const sats of [
			1n,
			7n,
			99n,
			1_000n,
			123_456_789n,
			100_000_000n,
			2_100_000_000_000_000n,
		]) {
			assert.equal(usdToSats(satsToUsd(sats, "52.31"), "52.31").sats, sats);
			assert.equal(bsvToSats(satsToBsv(sats)), sats);
		}
	});

	it("refuses bad amounts", () => {
		const cases: [() => unknown, string][] = [
			[() => parseSats("1.5"), "satsNotWhole"],
			[() => bsvToSats("0.000000001"), "tooManyBsvDecimals"],
			[() => parseSats("-5"), "negative"],
			[() => parseSats("1,000"), "notANumber"],
			[() => usdToSats("$5", "52.31"), "notANumber"],
			[() => parseSats("1e5"), "notANumber"],
			[() => parseSats(""), "notANumber"],
			[() => parseSats("."), "notANumber"],
			[() => bsvToSats("1.2.3"), "notANumber"],
			[() => satsToUsd(1n, "0"), "badRate"],
			[() => usdToSats("1", "abc"), "badRate"],
			[() => satsToBsv(-1n), "negative"],
			[() => satsToUsd(-1n, "52.31"), "negative"],
		];
		for (const [fn, kind] of cases) assert.equal(kindOf(fn), kind);
	});

	it("rounds half up for display", () => {
		assert.equal(roundDecimal("0.0035175", 4), "0.0035");
		assert.equal(roundDecimal("0.005", 2), "0.01");
		assert.equal(roundDecimal("0.0049", 2), "0.00");
		assert.equal(roundDecimal("1234.5", 2), "1234.50");
		assert.equal(roundDecimal("2.5", 0), "3");
	});
});

describe("amount formatter", () => {
	it("puts sats first, then dollars", () => {
		assert.equal(formatAmount(25_000n, "14.07"), "25,000 sats ($0.0035)");
		assert.equal(formatAmount(212_400n, "14.07"), "212,400 sats ($0.03)");
		assert.equal(formatAmount(10_000_000n, "14.07"), "10,000,000 sats ($1.41)");
	});

	it("shows sats alone with no price", () => {
		assert.equal(formatAmount(25_000n, null), "25,000 sats");
		assert.equal(formatAmount(1n, undefined), "1 sat");
		assert.equal(formatSats(0n), "0 sats");
	});

	it("uses four decimal places below one cent", () => {
		assert.equal(formatUsd("0.0035175"), "$0.0035");
		assert.equal(formatUsd("0.005"), "$0.0050");
		assert.equal(formatUsd("0.00999"), "$0.0100");
		assert.equal(formatUsd("0.01"), "$0.01");
		assert.equal(formatUsd(" 0 "), "$0.00");
		assert.equal(formatUsd("0.0000005231"), "<$0.0001");
		assert.equal(formatUsd("0"), "$0.00");
		assert.equal(formatUsd("1098510000"), "$1,098,510,000.00");
		assert.equal(formatUsdPerBsv("14.07"), "$14.07");
	});
});
