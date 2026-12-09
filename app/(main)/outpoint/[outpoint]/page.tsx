import { HttpError } from "@1sat/client";
import { SquareArrowOutUpRight } from "lucide-react";
import { notFound } from "next/navigation";
import { MainnetOnly } from "@/components/mainnet-only";
import BuyButton from "@/components/market/buy-button";
import { InscriptionViewer } from "@/components/outpoint/inscription-viewer";
import { ItemDetails } from "@/components/outpoint/item-details";
import { readItemPreview } from "@/lib/item-preview";
import { itemPageMetadata, listingPriceText } from "@/lib/listing-share";
import { readOutpointCard } from "@/lib/outpoint-card";
import { reportFailureAs } from "@/lib/runtime-diagnostics";
import {
	fetchStackCapabilities,
	listingFromOutput,
	marketClient,
	ordfsClient,
	stackContentUrl,
	toStackOutpoint,
	txoClient,
} from "@/lib/stack";
import { artifactKindLabel, fileSizeLabel } from "@/lib/util/artifact";
import { isValidOutpoint } from "@/lib/validation";

// Detail metadata may be cached briefly. The client buy review independently
// revalidates the active origin listing immediately before wallet authorization.
export const revalidate = 30;

export async function generateStaticParams() {
	return [];
}

const HISTORY_FAILED = Symbol("history failed");
const METADATA_FAILED = Symbol("metadata failed");

interface HistoryEntry {
	outpoint: string;
	score: number;
	spend?: string;
	events?: string[];
}

const getDetails = async (
	outpoint: string,
	capabilities: Awaited<ReturnType<typeof fetchStackCapabilities>>,
) => {
	const available = new Set(capabilities);
	const [metadataRaw, txo, directListing] = await Promise.all([
		available.has("ordfs")
			? ordfsClient.getMetadata(outpoint).catch((error: unknown) =>
					// Not found means nothing is inscribed; any other failure is
					// not a verdict on the output.
					error instanceof HttpError && error.status === 404
						? null
						: reportFailureAs("outpoint.metadata", METADATA_FAILED)(error),
				)
			: null,
		available.has("txo")
			? txoClient.get(outpoint).catch(reportFailureAs("outpoint.txo", null))
			: null,
		available.has("market")
			? marketClient
					.getListing(outpoint)
					.catch(reportFailureAs("outpoint.listing", null))
			: null,
	]);
	const metadataFailed = metadataRaw === METADATA_FAILED;
	const metadata = metadataFailed ? null : metadataRaw;
	if (!metadata && !txo && !directListing) {
		return metadataFailed ? ("unavailable" as const) : null;
	}

	// Prefer the origin recorded on the listing itself — ordfs metadata can
	// lack the origin for listing (OrdLock) outpoints
	const origin =
		(directListing && listingFromOutput(directListing).origin) ||
		metadata?.origin ||
		outpoint;

	const [originListing, historyRaw] = await Promise.all([
		available.has("market")
			? marketClient
					.getListingByOrigin(origin)
					.catch(reportFailureAs("outpoint.originListing", null))
			: null,
		available.has("txo")
			? txoClient
					.search(`ev:origin:${origin}`, { limit: 50, rev: true, spend: true })
					.catch(reportFailureAs("outpoint.history", HISTORY_FAILED))
			: null,
	]);
	// A direct lookup proves what a historical outpoint contained. Only the
	// active-by-origin lookup proves which listing, if any, may still be bought.
	const listing = originListing;

	// A failed lookup is not an empty history. The stack returns null (Go nil
	// slice) for an empty result set.
	const historyFailed = historyRaw === HISTORY_FAILED;
	const history: HistoryEntry[] =
		historyRaw === HISTORY_FAILED ? [] : (historyRaw ?? []);

	return {
		metadata,
		metadataFailed,
		txo,
		origin,
		listing,
		history,
		historyFailed,
		available,
	};
};

function OutpointMessage({ children }: { children: React.ReactNode }) {
	return (
		<div className="mx-auto w-full max-w-5xl p-4 md:py-8">
			<h1 className="text-2xl font-semibold tracking-tight">Item</h1>
			<p className="mt-3 text-sm text-muted-foreground" role="alert">
				{children}
			</p>
		</div>
	);
}

const Outpoint = async ({
	params,
}: {
	params: Promise<{ outpoint: string }>;
}) => {
	const { outpoint: rawOutpoint } = await params;
	if (!isValidOutpoint(rawOutpoint)) {
		notFound();
	}
	const outpoint = toStackOutpoint(rawOutpoint);
	let capabilities: Awaited<ReturnType<typeof fetchStackCapabilities>>;
	try {
		capabilities = await fetchStackCapabilities();
	} catch (error) {
		console.error("[outpoint] capabilities failed", error);
		return (
			<OutpointMessage>
				Couldn’t load this item. Try again in a moment.
			</OutpointMessage>
		);
	}
	if (
		!capabilities.includes("txo") &&
		!capabilities.includes("ordfs") &&
		!capabilities.includes("market")
	) {
		return <OutpointMessage>Items can’t be shown right now.</OutpointMessage>;
	}

	const details = await getDetails(outpoint, capabilities);
	if (details === "unavailable") {
		return (
			<OutpointMessage>
				Couldn’t load this item. Try again in a moment.
			</OutpointMessage>
		);
	}
	if (!details) {
		notFound();
	}

	const {
		available,
		metadata,
		metadataFailed,
		origin,
		listing,
		history,
		historyFailed,
	} = details;
	const contentType = metadata?.contentType;
	const mapName =
		(metadata?.map?.name as string | undefined) ||
		(metadata?.map?.subTypeData as { name?: string } | undefined)?.name;
	// With the metadata unread, "nothing inscribed" is unknown: no card.
	const card =
		available.has("ordfs") && !metadataFailed
			? await readOutpointCard(
					outpoint,
					origin,
					contentType,
					metadata?.contentLength,
				)
			: null;
	const kind =
		card?.kind === "empty"
			? "Output"
			: card?.kind === "token"
				? "Token"
				: card?.kind === "name"
					? "Name"
					: artifactKindLabel(contentType);
	const title =
		mapName ||
		(card?.kind === "token"
			? card.symbol
			: card?.kind === "name"
				? card.name
				: kind);
	const size = fileSizeLabel(metadata?.contentLength);

	const activeListing =
		listing && !listingFromOutput(listing).spend_txid
			? listingFromOutput(listing)
			: null;

	return (
		<div className="mx-auto grid w-full max-w-5xl gap-6 p-4 md:grid-cols-[minmax(0,1fr)_20rem] md:items-start md:py-8">
			{available.has("ordfs") && !metadataFailed ? (
				<InscriptionViewer
					origin={origin}
					contentType={contentType}
					name={title}
					card={card}
				/>
			) : (
				<div className="flex aspect-square w-full items-center justify-center rounded-xl border border-border bg-card p-6">
					<p className="text-sm text-muted-foreground" role="status">
						Preview unavailable right now.
					</p>
				</div>
			)}

			<div className="flex min-w-0 flex-col gap-4">
				<div className="flex flex-col gap-1">
					<h1 className="text-2xl font-semibold tracking-tight wrap-anywhere">
						{title}
					</h1>
					<div className="flex items-center gap-1 text-sm text-muted-foreground">
						{/* Size only means something for a file; the title's kind
							("PNG image") is not repeated. */}
						<span>
							{card?.kind === "empty"
								? "No file"
								: card
									? kind
									: title === kind
										? (size ?? "")
										: size
											? `${kind} · ${size}`
											: kind}
						</span>
						<ItemDetails
							outpoint={outpoint}
							origin={origin}
							seller={activeListing?.seller}
							contentType={contentType}
							history={history.map((h) => ({
								outpoint: h.outpoint,
								spent: !!h.spend,
							}))}
							historyAvailable={available.has("txo") && !historyFailed}
						/>
					</div>
				</div>

				{!available.has("market") ? (
					<p className="text-sm text-muted-foreground" role="status">
						Price unavailable right now.
					</p>
				) : activeListing?.price ? (
					<div className="flex flex-col gap-3 rounded-xl border border-border bg-card p-4">
						<p className="text-sm text-muted-foreground">
							Price{" "}
							<span className="ml-1 text-lg font-semibold text-foreground">
								{listingPriceText(activeListing.price)}
							</span>
						</p>
						<MainnetOnly fallback={null}>
							<BuyButton
								outpoint={activeListing.outpoint}
								price={activeListing.price}
								contentType={contentType}
								origin={origin}
								name={mapName}
							/>
						</MainnetOnly>
					</div>
				) : (
					<p className="text-sm text-muted-foreground">Not for sale.</p>
				)}

				{available.has("ordfs") && card?.kind !== "empty" && (
					<a
						href={stackContentUrl(origin)}
						target="_blank"
						rel="noopener noreferrer"
						className="inline-flex items-center gap-1.5 self-start text-sm text-muted-foreground underline-offset-4 hover:text-foreground hover:underline"
					>
						<SquareArrowOutUpRight className="size-3.5" />
						Open file
					</a>
				)}
			</div>
		</div>
	);
};

export default Outpoint;

export async function generateMetadata({
	params,
}: {
	params: Promise<{ outpoint: string }>;
}) {
	const { outpoint: rawOutpoint } = await params;
	const outpoint = toStackOutpoint(rawOutpoint);
	const fallbackMetadata = {
		title: "Outpoint - 1Sat",
		description: "Explore item details on 1Sat.",
	};
	if (!isValidOutpoint(rawOutpoint)) {
		return fallbackMetadata;
	}
	const { metadata, listing, name } = await readItemPreview(outpoint);
	if (!metadata && !listing) {
		return fallbackMetadata;
	}
	const { title, description } = itemPageMetadata(name, listing);
	return {
		title,
		description,
		openGraph: { title, description, type: "website", siteName: "1Sat Wallet" },
		twitter: { card: "summary_large_image", title, description },
	};
}
