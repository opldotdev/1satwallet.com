import { isActiveListing, listingPriceText } from "@/lib/listing-share";
import {
	itemCard,
	itemCardContentType,
	itemCardSize,
} from "@/lib/og/item-card";
import {
	listingFromOutput,
	marketClient,
	ordfsClient,
	stackContentUrl,
	toStackOutpoint,
} from "@/lib/stack";

export const alt = "1Sat item";
export const size = itemCardSize;
export const contentType = itemCardContentType;

const APP_URL = process.env.NEXT_PUBLIC_APP_URL || "https://1satwallet.com";

const outpointFormat = /^[0-9a-fA-F]{64}(?:[_.]\d{1,6})?$/;

export default async function Image({
	params,
}: {
	params: Promise<{ outpoint: string }>;
}) {
	const { outpoint: rawOutpoint } = await params;
	if (!outpointFormat.test(rawOutpoint)) {
		return itemCard({ name: "1Sat" });
	}
	const outpoint = toStackOutpoint(rawOutpoint);

	// Both reads are best effort: the card still draws with what came back.
	const [metadata, listing] = await Promise.all([
		ordfsClient.getMetadata(outpoint).catch(() => null),
		marketClient
			.getListing(outpoint)
			.then((output) => (output ? listingFromOutput(output) : null))
			.catch(() => null),
	]);

	const name =
		(metadata?.map?.name as string | undefined) ||
		listing?.name ||
		metadata?.contentType ||
		"Inscription";
	const type = metadata?.contentType ?? listing?.content_type;
	const origin = metadata?.origin || listing?.origin || outpoint;

	return itemCard({
		name,
		price: isActiveListing(listing)
			? listingPriceText(listing.price)
			: undefined,
		imageSrc: type?.startsWith("image") ? await artPng(origin) : undefined,
	});
}

/**
 * The art as a PNG data URL, through the sharp proxy so satori always gets a
 * PNG. Read here rather than by satori so art that fails to load draws the
 * 1Sat mark instead of failing the whole preview.
 */
async function artPng(origin: string): Promise<string | undefined> {
	const url = `${APP_URL}/api/image?url=${encodeURIComponent(
		stackContentUrl(origin),
	)}&w=630&h=630&fit=contain&bg=%230a0a0a&f=png`;
	try {
		const res = await fetch(url);
		if (!res.ok) {
			console.error("item card art read failed", { url, status: res.status });
			return undefined;
		}
		const bytes = Buffer.from(await res.arrayBuffer());
		return `data:image/png;base64,${bytes.toString("base64")}`;
	} catch (cause) {
		console.error("item card art read failed", { url, cause });
		return undefined;
	}
}
