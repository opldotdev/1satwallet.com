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

const PLAIN_DECIMAL = /^\d+(?:\.\d+)?$/;

/**
 * Reads WhatsOnChain's exchangerate response. Throws on anything that is not
 * a positive USD rate; it never guesses a price.
 */
export function parseBsvRate(body: unknown, fetchedAt: Date): BsvRate {
	if (typeof body !== "object" || body === null) {
		throw new Error("BSV rate response is not an object");
	}
	const { rate, currency } = body as { rate?: unknown; currency?: unknown };
	if (currency !== "USD") {
		throw new Error(`BSV rate response is in ${String(currency)}, not USD`);
	}
	// JSON gives the rate as a number; its shortest decimal text is the exact
	// value WhatsOnChain sent, so it is turned into a string once, here.
	if (typeof rate !== "number" || !Number.isFinite(rate) || rate <= 0) {
		throw new Error(`BSV rate ${String(rate)} is not a positive number`);
	}
	const usdPerBsv = String(rate);
	if (!PLAIN_DECIMAL.test(usdPerBsv)) {
		throw new Error(`BSV rate ${usdPerBsv} is not a plain decimal`);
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
	const body: unknown = await response.json();
	return parseBsvRate(body, now());
}
