import type { OrdfsMetadata } from "@1sat/types";
import {
	type ListingData,
	listingFromOutput,
	marketClient,
	ordfsClient,
} from "@/lib/stack";

export type ItemPreview = {
	metadata: OrdfsMetadata | null;
	/** The listing that can be bought now, as the page's Buy button finds it. */
	listing: ListingData | null;
	name: string;
};

/**
 * What a shared item link previews: its name and, when it is for sale, the
 * listing that can be bought now. The listing is found by origin, as the page
 * itself does, so a link shared before a price change still previews the new
 * price. Reads are best effort and logged: the preview draws with what came
 * back.
 */
export async function readItemPreview(outpoint: string): Promise<ItemPreview> {
	const [metadata, direct] = await Promise.all([
		ordfsClient.getMetadata(outpoint).catch((cause) => {
			console.error("item preview metadata read failed", { outpoint, cause });
			return null;
		}),
		marketClient
			.getListing(outpoint)
			.then((output) => (output ? listingFromOutput(output) : null))
			.catch((cause) => {
				console.error("item preview listing read failed", { outpoint, cause });
				return null;
			}),
	]);
	const origin = direct?.origin || metadata?.origin || outpoint;
	const listing = await marketClient
		.getListingByOrigin(origin)
		.then((output) => (output ? listingFromOutput(output) : null))
		.catch((cause) => {
			console.error("item preview origin listing read failed", {
				origin,
				cause,
			});
			return null;
		});
	const name =
		(metadata?.map?.name as string | undefined) ||
		listing?.name ||
		direct?.name ||
		metadata?.contentType ||
		"Inscription";
	return { metadata, listing, name };
}
