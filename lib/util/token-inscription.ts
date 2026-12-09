import { toUrlOutpoint } from "@/lib/stack";
import {
	isBsv21TokenId,
	normalizeBsv21TokenId,
} from "@/lib/wallet/bsv21-actions";
import { formatTokenAmount } from "@/lib/wallet/sweep-summary";

/** What a BSV-20 or BSV-21 token inscription says, in plain words. */
export interface TokenInscription {
	/** The ticker or symbol, e.g. "CAALCOIN". */
	symbol: string;
	/** "Created", "Supply up to", "Minted" or "Holds". */
	action: string;
	/** The amount at the token's decimals, digits grouped. */
	amount?: string;
	/** BSV-21 token ID (txid_vout), when the inscription names one. */
	tokenId?: string;
	/** The icon field as written, for bsv21IconSrc. */
	icon?: string;
}

const AMOUNT = /^\d{1,40}$/;

const amountText = (value: unknown, decimals: number): string | undefined =>
	typeof value === "string" && AMOUNT.test(value)
		? formatTokenAmount(value, decimals)
		: undefined;

/**
 * Reads a token inscription. `origin` is the inscription's own outpoint: a
 * BSV-21 deploy is its own token ID. Null when the text is not a token.
 */
export function parseTokenInscription(
	text: string,
	origin: string,
	/** The indexed token's own symbol, decimals and icon, when known. */
	known?: { sym?: string; dec?: number; icon?: string },
): TokenInscription | null {
	let json: unknown;
	try {
		json = JSON.parse(text);
	} catch {
		return null;
	}
	if (!json || typeof json !== "object" || Array.isArray(json)) return null;
	const j = json as Record<string, unknown>;
	if (j.p !== "bsv-20") return null;

	const op = typeof j.op === "string" ? j.op.toLowerCase() : "";
	const symbol =
		known?.sym ||
		(typeof j.sym === "string" && j.sym
			? j.sym
			: typeof j.tick === "string" && j.tick
				? j.tick
				: undefined);
	const decRaw =
		known?.dec ?? (typeof j.dec === "string" ? Number(j.dec) : j.dec);
	const decimals =
		typeof decRaw === "number" &&
		Number.isInteger(decRaw) &&
		decRaw >= 0 &&
		decRaw <= 18
			? decRaw
			: 0;

	const deployId = normalizeBsv21TokenId(toUrlOutpoint(origin));
	const namedId =
		typeof j.id === "string" && isBsv21TokenId(j.id)
			? normalizeBsv21TokenId(j.id)
			: undefined;
	const icon =
		known?.icon || (typeof j.icon === "string" && j.icon ? j.icon : undefined);

	switch (op) {
		case "deploy+mint":
			return {
				symbol: symbol ?? deployId.slice(0, 8),
				action: "Created",
				amount: amountText(j.amt, decimals),
				tokenId: isBsv21TokenId(deployId) ? deployId : undefined,
				icon,
			};
		case "deploy":
			return {
				symbol: symbol ?? "Token",
				action: "Supply up to",
				amount: amountText(j.max, decimals),
				icon,
			};
		case "mint":
			return {
				symbol: symbol ?? "Token",
				action: "Minted",
				amount: amountText(j.amt, decimals),
			};
		case "transfer":
			return {
				symbol: symbol ?? namedId?.slice(0, 8) ?? "Token",
				action: "Holds",
				amount: amountText(j.amt, decimals),
				tokenId: namedId,
				icon,
			};
		default:
			return null;
	}
}
