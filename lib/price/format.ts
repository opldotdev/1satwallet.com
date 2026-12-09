/**
 * One amount format everywhere: sats first, then dollars.
 *
 *   formatAmount(25_000n, "14.07") === "25,000 sats ($0.0035)"
 *   formatAmount(25_000n, null)    === "25,000 sats"
 *
 * Dollars use two decimal places, or four when the amount is under one cent.
 */

import { roundDecimal, satsToUsd } from "@/lib/price/money";

function group(whole: string): string {
	return whole.replace(/\B(?=(\d{3})+(?!\d))/g, ",");
}

/** "25,000 sats", "1 sat". */
export function formatSats(sats: bigint): string {
	return `${group(sats.toString())} ${sats === 1n ? "sat" : "sats"}`;
}

/** A non-negative dollar decimal string: "$1,234.57", "$0.0035", "$0.00". */
export function formatUsd(usd: string): string {
	const cents = roundDecimal(usd, 2);
	if (cents !== "0.00" || /^0*(?:\.0*)?$/.test(usd)) {
		const [whole, fraction] = cents.split(".");
		return `$${group(whole)}.${fraction}`;
	}
	const small = roundDecimal(usd, 4);
	return small === "0.0000" ? "<$0.0001" : `$${small}`;
}

/** US dollars per BSV: "$14.07". */
export function formatUsdPerBsv(usdPerBsv: string): string {
	return formatUsd(usdPerBsv);
}

/** Sats, then dollars when there is a rate. */
export function formatAmount(
	sats: bigint,
	usdPerBsv: string | null | undefined,
): string {
	if (!usdPerBsv) return formatSats(sats);
	return `${formatSats(sats)} (${formatUsd(satsToUsd(sats, usdPerBsv))})`;
}
