import { isActiveListing as isBuyable } from "@/lib/ordinal-marketplace";
import type { ListingData } from "@/lib/stack";

/** A listing that can still be bought: unspent, with a safe positive price. */
export const isActiveListing = (
	listing: ListingData | null | undefined,
): listing is ListingData & { price: number } =>
	!!listing && isBuyable(listing);

const SATOSHIS_PER_BSV = 100_000_000n;

/** "0.1 BSV" from satoshis, in plain decimals (never "1e-8"). */
export const listingPriceText = (satoshis: number) => {
	const value = BigInt(satoshis);
	const whole = value / SATOSHIS_PER_BSV;
	const fraction = (value % SATOSHIS_PER_BSV)
		.toString()
		.padStart(8, "0")
		.replace(/0+$/, "");
	return `${whole}${fraction ? `.${fraction}` : ""} BSV`;
};

/**
 * Title and description for an item page's link preview. A shared listing
 * says it is for sale and what it costs, so the preview in Messages or a chat
 * answers "what is this and how much" before anyone taps it.
 */
export const itemPageMetadata = (
	name: string,
	listing: ListingData | null | undefined,
) => {
	if (isActiveListing(listing)) {
		const price = listingPriceText(listing.price);
		return {
			title: `${name} · ${price}`,
			description: `For sale for ${price}. Buy it with a 1Sat wallet.`,
		};
	}
	return {
		title: `${name} - 1Sat`,
		description: `Explore item details for ${name} on 1Sat.`,
	};
};
