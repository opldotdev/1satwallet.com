import type { WalletOutput } from "@1sat/actions";
import type { OrdfsMetadata } from "@1sat/types";
import type { Chain } from "@/lib/chain-endpoints";
import { stackContentUrl, toUrlOutpoint } from "@/lib/stack";
import {
	getContentType,
	getName,
	getOriginOutpoint,
} from "@/lib/wallet/wallet-output-utils";

const THEME_TOKEN_APP = "themetoken";
const BITPLAN_CONTENT_TYPE = "application/x-bitplan";

export type OrdinalPresentationKind =
	| "image"
	| "theme-token"
	| "bitplan"
	| "other";

export interface OrdinalPresentation {
	kind: OrdinalPresentationKind;
	name: string;
	contentLabel: string;
	contentType: string;
	originOutpoint: string;
	href: string;
	artworkUrl?: string;
}

function metadataText(
	metadata: OrdfsMetadata | null | undefined,
	key: string,
): string | undefined {
	const value = metadata?.map?.[key];
	return typeof value === "string" && value.trim() ? value.trim() : undefined;
}

/** OrdFS marks a Theme Token package with `app: theme-token` in its map. */
export function isThemeToken(
	metadata: OrdfsMetadata | null | undefined,
): boolean {
	const app = metadataText(metadata, "app");
	return app?.toLowerCase().replace(/[-_\s]/g, "") === THEME_TOKEN_APP;
}

/**
 * The picture of a Theme Token: its themetoken.dev share image. A package is
 * an `ord-fs/json` directory, so its OrdFS content URL draws nothing.
 */
export function themeTokenArtworkUrl(origin: string): string {
	return `https://themetoken.dev/og/${toUrlOutpoint(origin)}.png?v=2`;
}

/** Resolve sparse wallet tags against canonical OrdFS metadata for display. */
export function getOrdinalPresentation(
	output: WalletOutput,
	metadata?: OrdfsMetadata | null,
	chain: Chain = "main",
): OrdinalPresentation {
	return presentOrdinal(
		{
			origin: getOriginOutpoint(output),
			contentType: getContentType(output),
			name: getName(output),
		},
		metadata,
		chain,
	);
}

/**
 * The same presentation for an ordinal known only by its outpoint, such as an
 * item in a trade offer: OrdFS metadata supplies its origin and content type.
 */
export function getOutpointPresentation(
	outpoint: string,
	metadata?: OrdfsMetadata | null,
	chain: Chain = "main",
): OrdinalPresentation {
	return presentOrdinal({ origin: outpoint, contentType: "" }, metadata, chain);
}

function presentOrdinal(
	tagged: { origin: string; contentType: string; name?: string },
	metadata: OrdfsMetadata | null | undefined,
	chain: Chain,
): OrdinalPresentation {
	const originOutpoint = toUrlOutpoint(metadata?.origin ?? tagged.origin);
	const contentType = tagged.contentType || metadata?.contentType || "";
	const taggedName = tagged.name;
	const indexedName = metadataText(metadata, "name");

	if (isThemeToken(metadata)) {
		return {
			kind: "theme-token",
			name: taggedName ?? indexedName ?? "Theme Token",
			contentLabel: "Theme Token",
			contentType,
			originOutpoint,
			href: `https://themetoken.dev/preview/${originOutpoint}`,
			artworkUrl: themeTokenArtworkUrl(originOutpoint),
		};
	}

	if (contentType.toLowerCase() === BITPLAN_CONTENT_TYPE) {
		return {
			kind: "bitplan",
			name: taggedName ?? indexedName ?? "BitPlan Document",
			contentLabel: "BitPlan Document",
			contentType,
			originOutpoint,
			href: `https://bitplan.dev/d/${originOutpoint}`,
		};
	}

	if (contentType.toLowerCase().startsWith("image/")) {
		return {
			kind: "image",
			name: taggedName ?? indexedName ?? "Ordinal",
			contentLabel: contentType,
			contentType,
			originOutpoint,
			href: stackContentUrl(originOutpoint, chain),
			artworkUrl: stackContentUrl(originOutpoint, chain),
		};
	}

	return {
		kind: "other",
		name: taggedName ?? indexedName ?? "Ordinal",
		contentLabel: contentType || "Unknown content type",
		contentType,
		originOutpoint,
		href: stackContentUrl(originOutpoint, chain),
	};
}
