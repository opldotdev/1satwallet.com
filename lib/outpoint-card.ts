import { bsv21IconSrc } from "@/lib/bsv21-icon";
import { reportFailureAs } from "@/lib/runtime-diagnostics";
import {
	createStackServices,
	stackContentUrl,
	toUrlOutpoint,
} from "@/lib/stack";
import { ArtifactType, artifactTypeOf } from "@/lib/util/artifact";
import {
	parseTokenInscription,
	type TokenInscription,
} from "@/lib/util/token-inscription";

/**
 * What the item page shows in place of raw text for inscriptions that are
 * data, not media: a token says its symbol and amount, a name says the name,
 * and an output with nothing inscribed says so.
 */
export type OutpointCard =
	| ({
			kind: "token";
			iconSrc?: string;
			/**
			 * The token index lists this output as a real token output. Anyone
			 * can inscribe token JSON with any amount, so an unconfirmed card
			 * shows no amount and no indexed symbol or icon.
			 */
			confirmed: boolean;
	  } & TokenInscription)
	| { kind: "name"; name: string }
	| { kind: "empty" };

/** Token and name inscriptions are a few dozen bytes; anything big is not one. */
const SMALL_INSCRIPTION_MAX = 4096;

const readSmallText = async (origin: string): Promise<string | null> => {
	const response = await fetch(stackContentUrl(origin), {
		next: { revalidate: 300 },
	});
	if (!response.ok) throw new Error(`content HTTP ${response.status}`);
	return response.text();
};

/**
 * True when the BSV-21 index has this output as part of the token (valid
 * now, or valid and since spent). BSV-20 tickers have no index here, so they
 * are never confirmed.
 */
async function confirmTokenOutput(
	tokenId: string,
	outpoint: string,
): Promise<boolean> {
	const states = await createStackServices()
		.bsv21.getOutputStatus(tokenId, [toUrlOutpoint(outpoint)])
		.catch(reportFailureAs("outpoint.tokenStatus", null));
	const state = states?.[0]?.state;
	return state === "valid" || state === "spent";
}

/**
 * `outpoint` is this output; `origin` is where its inscription began. A token
 * output's own inscription says what it holds, so tokens are read from the
 * output itself; a name is read from its origin.
 */
export async function readOutpointCard(
	outpoint: string,
	origin: string,
	contentType: string | undefined,
	contentLength: number | undefined,
): Promise<OutpointCard | null> {
	if (!contentType) return { kind: "empty" };
	const type = artifactTypeOf(contentType);
	if (type !== ArtifactType.BSV20 && type !== ArtifactType.OPNS) return null;
	if (contentLength != null && contentLength > SMALL_INSCRIPTION_MAX) {
		return null;
	}

	const source = type === ArtifactType.BSV20 ? outpoint : origin;
	const text = await readSmallText(source).catch(
		reportFailureAs("outpoint.cardContent", null),
	);
	if (text == null) return null;

	if (type === ArtifactType.OPNS) {
		const name = text.replace(/\s+/g, " ").trim();
		return name ? { kind: "name", name } : null;
	}

	const parsed = parseTokenInscription(text, source);
	if (!parsed) return null;
	const confirmed = parsed.tokenId
		? await confirmTokenOutput(parsed.tokenId, source)
		: false;
	if (!confirmed) {
		return {
			kind: "token",
			...parsed,
			amount: undefined,
			icon: undefined,
			// No link to a real token's page from an output it doesn't list.
			tokenId: undefined,
			confirmed: false,
		};
	}

	let token = parsed;
	// A transfer names its token but not the symbol or decimals: read them
	// from the indexed token, so the amount is right.
	if (token.tokenId && token.action === "Holds") {
		const details = await createStackServices()
			.bsv21.getTokenDetails(token.tokenId)
			.catch(reportFailureAs("outpoint.tokenDetails", null));
		if (details) {
			const dec = Number(details.token.dec ?? 0);
			token =
				parseTokenInscription(text, source, {
					sym: details.token.sym,
					dec: Number.isInteger(dec) ? dec : 0,
					icon: details.token.icon,
				}) ?? token;
		} else {
			// Without the token's decimals the raw amount could be off by
			// powers of ten: leave it out rather than show a wrong number.
			token = { ...token, amount: undefined };
		}
	}
	const iconSrc = token.tokenId
		? bsv21IconSrc(token.tokenId, token.icon, 192)
		: undefined;
	return { kind: "token", ...token, iconSrc, confirmed: true };
}
