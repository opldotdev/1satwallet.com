/**
 * The BSV/USD rate from WhatsOnChain: the one fetch every dollar figure on
 * the site comes from. The rate is kept as a decimal string so nothing
 * downstream does float math on it.
 */

export const BSV_RATE_URL =
	"https://api.whatsonchain.com/v1/bsv/main/exchangerate";
export const BSV_RATE_SOURCE = "WhatsOnChain";

export type BsvRate = {
	/** US dollars per BSV, as a plain decimal string such as "15.0015". */
	usdPerBsv: string;
	/** When this site fetched it, ISO 8601 UTC. */
	fetchedAt: string;
};

/** The rate exactly as written in the response text, before JSON turns it into a float. */
const RATE_TOKEN = /"rate"\s*:\s*(-?\d+(?:\.\d+)?(?:[eE][+-]?\d+)?)\s*[,}]/;
const PLAIN_DECIMAL = /^\d+(?:\.\d+)?$/;

/**
 * Reads WhatsOnChain's exchangerate response text. Throws on anything that is
 * not a positive USD rate; it never guesses a price.
 */
export function parseBsvRate(text: string, fetchedAt: Date): BsvRate {
	let body: unknown;
	try {
		body = JSON.parse(text);
	} catch {
		throw new Error("BSV rate response is not JSON");
	}
	if (typeof body !== "object" || body === null || Array.isArray(body)) {
		throw new Error("BSV rate response is not an object");
	}
	const { rate, currency } = body as { rate?: unknown; currency?: unknown };
	if (currency !== "USD") {
		throw new Error(`BSV rate response is in ${String(currency)}, not USD`);
	}
	if (typeof rate !== "number" || !Number.isFinite(rate) || rate <= 0) {
		throw new Error(`BSV rate ${String(rate)} is not a positive number`);
	}
	// The decimal digits WhatsOnChain sent, not the float JSON.parse made.
	const usdPerBsv = RATE_TOKEN.exec(text)?.[1];
	if (!usdPerBsv || !PLAIN_DECIMAL.test(usdPerBsv)) {
		throw new Error(`BSV rate ${String(rate)} is not a plain decimal`);
	}
	return { usdPerBsv, fetchedAt: fetchedAt.toISOString() };
}

export async function fetchBsvRate(
	fetchImpl: typeof fetch = fetch,
	now: () => Date = () => new Date(),
): Promise<BsvRate> {
	const response = await fetchImpl(BSV_RATE_URL);
	if (!response.ok) {
		throw new Error(`BSV rate request failed: HTTP ${response.status}`);
	}
	return parseBsvRate(await response.text(), now());
}
