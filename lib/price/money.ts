/**
 * Exact conversions between satoshis, BSV and US dollars.
 *
 * Satoshis are BigInt. Amounts and the rate cross every boundary as plain
 * decimal strings ("0.5", "15.0015"). No floating point is used anywhere in
 * the math. The rules match the app's AgentPrice:
 *
 * - BSV to sats is exact and refused past 8 decimal places.
 * - Sats to BSV and sats to USD are exact; rounding is for display only.
 * - USD to sats is rounded to the nearest whole sat, half away from zero,
 *   and says when it rounded.
 * - Satoshi amounts are limited to the signed 64-bit range, as in the app.
 */

export const SATS_PER_BSV = 100_000_000n;
const MAX_SATS = 9_223_372_036_854_775_807n;

export type PriceErrorKind =
	| "notANumber"
	| "negative"
	| "satsNotWhole"
	| "tooManyBsvDecimals"
	| "tooLarge"
	| "badRate";

export class PriceError extends Error {
	readonly kind: PriceErrorKind;
	constructor(kind: PriceErrorKind, message: string) {
		super(message);
		this.name = "PriceError";
		this.kind = kind;
	}
}

/** value = units / 10^scale */
type Decimal = { units: bigint; scale: number };

const DECIMAL = /^(\d*)(?:\.(\d*))?$/;

function pow10(n: number): bigint {
	return 10n ** BigInt(n);
}

/** A plain decimal amount: digits, at most one point, nothing else. */
function parseDecimal(text: string): Decimal {
	const trimmed = text.trim();
	if (trimmed.startsWith("-")) {
		throw new PriceError("negative", "Amounts can't be negative.");
	}
	const match = DECIMAL.exec(trimmed);
	const whole = match?.[1] ?? "";
	const fraction = match?.[2] ?? "";
	if (!match || (whole === "" && fraction === "")) {
		throw new PriceError("notANumber", `"${text}" is not an amount.`);
	}
	return {
		units: BigInt(`${whole}${fraction}` || "0"),
		scale: fraction.length,
	};
}

function parseRate(usdPerBsv: string): Decimal {
	let rate: Decimal;
	try {
		rate = parseDecimal(usdPerBsv);
	} catch {
		throw new PriceError("badRate", `"${usdPerBsv}" is not a BSV rate.`);
	}
	if (rate.units <= 0n) {
		throw new PriceError("badRate", `"${usdPerBsv}" is not a BSV rate.`);
	}
	return rate;
}

/** Exact decimal text with trailing fraction zeros dropped. */
function decimalToString({ units, scale }: Decimal): string {
	const digits = units.toString().padStart(scale + 1, "0");
	if (scale === 0) return digits;
	const whole = digits.slice(0, digits.length - scale);
	const fraction = digits.slice(digits.length - scale).replace(/0+$/, "");
	return fraction ? `${whole}.${fraction}` : whole;
}

function checkNonNegative(sats: bigint): bigint {
	if (sats < 0n) throw new PriceError("negative", "Amounts can't be negative.");
	return sats;
}

function checkSats(sats: bigint, text: string): bigint {
	if (sats > MAX_SATS) {
		throw new PriceError("tooLarge", `"${text}" is too large to convert.`);
	}
	return sats;
}

/** Whole satoshis from a decimal string such as "25000". */
export function parseSats(text: string): bigint {
	const amount = parseDecimal(text);
	const divisor = pow10(amount.scale);
	if (amount.units % divisor !== 0n) {
		throw new PriceError(
			"satsNotWhole",
			`"${text}" sats is not a whole number.`,
		);
	}
	return checkSats(amount.units / divisor, text);
}

/** BSV to sats, exactly. Refused past 8 decimal places. */
export function bsvToSats(text: string): bigint {
	const amount = parseDecimal(text);
	const scaled = amount.units * SATS_PER_BSV;
	const divisor = pow10(amount.scale);
	if (scaled % divisor !== 0n) {
		throw new PriceError(
			"tooManyBsvDecimals",
			`"${text}" BSV has more than 8 decimal places.`,
		);
	}
	return checkSats(scaled / divisor, text);
}

/** Sats to BSV, exactly, as a decimal string. */
export function satsToBsv(sats: bigint): string {
	return decimalToString({ units: checkNonNegative(sats), scale: 8 });
}

/** Dollars that `sats` are worth at the rate, exactly, as a decimal string. */
export function satsToUsd(sats: bigint, usdPerBsv: string): string {
	const rate = parseRate(usdPerBsv);
	return decimalToString({
		units: checkNonNegative(sats) * rate.units,
		scale: 8 + rate.scale,
	});
}

/**
 * Dollars to sats at the rate, to the nearest whole sat (half away from
 * zero). `roundedToSat` is true when the exact figure was not a whole sat.
 */
export function usdToSats(
	usd: string,
	usdPerBsv: string,
): { sats: bigint; roundedToSat: boolean } {
	const amount = parseDecimal(usd);
	const rate = parseRate(usdPerBsv);
	// sats = (a / 10^sa) * 10^8 / (r / 10^sr)
	const numerator = amount.units * SATS_PER_BSV * pow10(rate.scale);
	const denominator = rate.units * pow10(amount.scale);
	let sats = numerator / denominator;
	const remainder = numerator % denominator;
	if (remainder * 2n >= denominator) sats += 1n;
	return { sats: checkSats(sats, usd), roundedToSat: remainder !== 0n };
}

/** Whether a non-negative decimal string is below `10^-places`, exactly. */
export function isBelow(value: string, places: number): boolean {
	const { units, scale } = parseDecimal(value);
	return units * pow10(places) < pow10(scale);
}

/** Whether a non-negative decimal string is zero. */
export function isZero(value: string): boolean {
	return parseDecimal(value).units === 0n;
}

/**
 * A non-negative decimal string rounded half up to exactly `places` decimal
 * places, e.g. roundDecimal("0.0035175", 4) === "0.0035".
 */
export function roundDecimal(value: string, places: number): string {
	const { units, scale } = parseDecimal(value);
	let rounded = units;
	if (scale > places) {
		const divisor = pow10(scale - places);
		rounded = units / divisor;
		if ((units % divisor) * 2n >= divisor) rounded += 1n;
	} else {
		rounded = units * pow10(places - scale);
	}
	const digits = rounded.toString().padStart(places + 1, "0");
	if (places === 0) return digits;
	return `${digits.slice(0, digits.length - places)}.${digits.slice(digits.length - places)}`;
}
