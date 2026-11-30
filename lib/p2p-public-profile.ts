import { getProfile, type OneSatContext } from "@1sat/actions";
import type { OrdfsMetadata } from "@1sat/types";
import { reportDiagnostic } from "@/lib/runtime-diagnostics";
import { createStackServices } from "@/lib/stack";
import {
	bapDisplayName,
	hasControlCharacter,
	imageReferenceOrigin,
	isSafePublicImageUrl,
	profileDraftFromRecord,
	storedImageReference,
} from "@/lib/wallet/bap-identity";
import {
	isThemeToken,
	themeTokenArtworkUrl,
} from "@/lib/wallet/ordinal-presentation";
import { type PublicProfileClaim, safeHttpsUrl } from "./p2p-presence";

const DISPLAY_NAME_LIMIT = 64;

export function publicDisplayName(value: string): string | undefined {
	const name = value.trim().slice(0, DISPLAY_NAME_LIMIT).trim();
	if (!name || hasControlCharacter(name)) return undefined;
	return name;
}

/**
 * The https URL an ordinal a BAP `image` or `banner` names is drawn from: a
 * Theme Token's share image, or any other ordinal's OrdFS content. The iOS
 * app offers Theme Tokens as profile art, so `metadata` (the origin's OrdFS
 * metadata, when read) decides which.
 */
function ordinalArtUrl(
	origin: string,
	chain: "main" | "test",
	metadata?: OrdfsMetadata | null,
): string {
	if (isThemeToken(metadata)) return themeTokenArtworkUrl(origin);
	return createStackServices(chain).ordfs.getContentUrl(origin);
}

/** An https URL a BAP `image` or `banner` value can be shown from, if any. */
export function publicImageUrl(
	image: string,
	chain: "main" | "test",
	metadata?: OrdfsMetadata | null,
): string | undefined {
	const origin = imageReferenceOrigin(image);
	if (origin) return ordinalArtUrl(origin, chain, metadata);
	if (!isSafePublicImageUrl(image)) return undefined;
	try {
		return safeHttpsUrl(image, "imageUrl");
	} catch {
		return undefined;
	}
}

/**
 * The URL the profile editor previews a BAP `image` or `banner` from: an
 * ordinal reference shows its ordfs content, an https URL shows exactly what
 * `storedImageReference` would publish (query, fragment and length intact).
 */
export function profileEditorPreviewUrl(
	value: string,
	chain: "main" | "test",
	metadata?: OrdfsMetadata | null,
): string | undefined {
	const origin = imageReferenceOrigin(value);
	if (origin) return ordinalArtUrl(origin, chain, metadata);
	return storedImageReference(value);
}

export async function publicProfileClaimFromWallet(
	ctx: OneSatContext,
): Promise<PublicProfileClaim | undefined> {
	const result = await getProfile.execute(ctx, {});
	if (result.error) return undefined;
	const draft = profileDraftFromRecord(result.profile);
	const displayName = publicDisplayName(bapDisplayName(draft) ?? "");
	const chain = ctx.chain ?? "main";
	const avatarUrl = publicImageUrl(
		draft.image,
		chain,
		await imageReferenceMetadata(draft.image, chain),
	);
	if (!displayName && !avatarUrl) return undefined;
	return {
		...(displayName ? { displayName } : {}),
		...(avatarUrl ? { avatarUrl } : {}),
		source: "bap",
	};
}

/**
 * OrdFS metadata of the ordinal a BAP image value names, so a Theme Token is
 * drawn as one. Undefined for a URL. A failed read is reported and the
 * ordinal is drawn from its content, as before.
 */
export async function imageReferenceMetadata(
	value: string,
	chain: "main" | "test",
): Promise<OrdfsMetadata | null | undefined> {
	const origin = imageReferenceOrigin(value);
	if (!origin) return undefined;
	try {
		return await createStackServices(chain).ordfs.getMetadata(origin);
	} catch (error) {
		reportDiagnostic({
			category: "provider",
			code: "provider.failed",
			operation: "bap-profile.image-metadata",
			recoverable: true,
			context: {
				retryable: true,
				reason: error instanceof Error ? error.message : String(error),
			},
		});
		return undefined;
	}
}
