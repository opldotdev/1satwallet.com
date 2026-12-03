import {
	burnOrdinals,
	cancelOrdinalListing,
	type OneSatContext,
	type OrdinalOperationResponse,
	sellOrdinal,
	sendOrdinals,
	type WalletOutput,
} from "@1sat/actions";
import { ORDLOCK_V2_TAG } from "@1sat/types";
import { PublicKey } from "@bsv/sdk";
import { isP2pkhAddressForChain } from "@/components/wallet/wallet-home-utils";
import {
	assertListingCreateAllowed,
	LISTING_CREATE_OFF_MESSAGE,
} from "@/lib/ordlock";
import { walletAssetId } from "@/lib/wallet/outpoint-asset-id";

const POSITIVE_INTEGER = /^[1-9]\d*$/;

export type OrdinalDestinationKind = "address" | "counterparty";

export type OrdinalOperation =
	| {
			kind: "send";
			ids: string[];
			destinationKind: OrdinalDestinationKind;
			destination: string;
	  }
	| { kind: "burn"; ids: string[] }
	| { kind: "sell"; id: string; price: number }
	| { kind: "cancel"; id: string };

export interface OrdinalActionSet {
	send: typeof sendOrdinals.execute;
	burn: typeof burnOrdinals.execute;
	sell: typeof sellOrdinal.execute;
	cancel: typeof cancelOrdinalListing.execute;
}

export const canonicalOrdinalActions: OrdinalActionSet = {
	send: sendOrdinals.execute,
	burn: burnOrdinals.execute,
	sell: sellOrdinal.execute,
	cancel: cancelOrdinalListing.execute,
};

export function parseSatoshiPrice(value: string): number | null {
	const normalized = value.trim();
	if (!POSITIVE_INTEGER.test(normalized)) return null;
	try {
		const price = BigInt(normalized);
		if (price > BigInt(Number.MAX_SAFE_INTEGER)) return null;
		return Number(price);
	} catch {
		return null;
	}
}

/**
 * A wallet ordinal under an OrdLock listing: v1 (`ordlock`) or v2
 * (`ordlock2`, what sellOrdinal now writes). cancelOrdinalListing picks the
 * v1 or v2 unlock from the locking script, so both cancel the same way.
 */
export function isOrdinalListed(output: WalletOutput): boolean {
	const tags = output.tags ?? [];
	return tags.includes("ordlock") || tags.includes(ORDLOCK_V2_TAG);
}

/**
 * The id the ordinal actions load this output by: its `id:` tag, or an
 * outpoint stand-in for an output saved without one (see
 * `lib/wallet/outpoint-asset-id.ts`).
 */
export function ordinalAssetId(output: WalletOutput): string {
	return walletAssetId(output);
}

export function validateOrdinalDestination(
	value: string,
	kind: OrdinalDestinationKind,
	chain: "main" | "test",
): boolean {
	const normalized = value.trim();
	if (kind === "address") {
		return isP2pkhAddressForChain(normalized, chain);
	}
	if (!/^(02|03)[0-9a-fA-F]{64}$/.test(normalized)) return false;
	try {
		return (
			PublicKey.fromString(normalized).toString() === normalized.toLowerCase()
		);
	} catch {
		return false;
	}
}

/**
 * The person said no in a wallet prompt: @1sat/connect's UserRejectedError
 * (code 4001), the 1Sat permission module's "user denied" / "user rejected",
 * BRC-207's "the user declined", or wallet-toolbox's ERR_PERMISSION_DENIED
 * ("Permission denied." / "The user has denied the request for
 * permission.", also as bare text). Any other error,
 * one that only mentions "cancel" (a listing cancel that failed) included,
 * is a real failure.
 */
export function isUserDeclinedError(error: unknown): boolean {
	if (error && typeof error === "object") {
		const { name, code } = error as { name?: unknown; code?: unknown };
		if (
			name === "UserRejectedError" ||
			name === "ColorConsentDeclinedError" ||
			code === 4001 ||
			code === "ERR_PERMISSION_DENIED"
		) {
			return true;
		}
	}
	const message = error instanceof Error ? error.message : String(error);
	return (
		/\b(user|wallet) (has )?(denied|rejected|declined)\b/i.test(message) ||
		// wallet-toolbox's denyPermission, once an action flattens it to text
		/^permission denied\.?$/i.test(message.trim())
	);
}

export function ordinalActionFailureMessage(error: unknown): string {
	const message = error instanceof Error ? error.message : String(error);
	if (message === LISTING_CREATE_OFF_MESSAGE) {
		return LISTING_CREATE_OFF_MESSAGE;
	}
	if (isUserDeclinedError(error)) {
		return "The wallet declined this action. Your selection and details were kept.";
	}
	const normalized = message.toLowerCase();
	if (
		normalized.includes("missing") ||
		normalized.includes("not found") ||
		normalized.includes("already spent") ||
		normalized.includes("stale")
	) {
		return "One or more ordinals changed in the wallet. Refresh, review the selection, and try again.";
	}
	return "The ordinal action failed. Check the wallet connection and try again; your selection was kept.";
}

export async function executeOrdinalOperation(
	ctx: OneSatContext,
	operation: OrdinalOperation,
	actions: OrdinalActionSet = canonicalOrdinalActions,
): Promise<OrdinalOperationResponse> {
	switch (operation.kind) {
		case "send": {
			const transfers = operation.ids.map((id) => ({
				id,
				...(operation.destinationKind === "address"
					? { address: operation.destination }
					: { counterparty: operation.destination }),
			}));
			return actions.send(ctx, { transfers });
		}
		case "burn":
			return actions.burn(ctx, { ids: operation.ids });
		case "sell":
			assertListingCreateAllowed();
			return actions.sell(ctx, {
				id: operation.id,
				price: operation.price,
			});
		case "cancel":
			return actions.cancel(ctx, { id: operation.id });
	}
}
