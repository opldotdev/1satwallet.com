import { loadBasketOutput, spendsFromLabels } from "@1sat/actions";
import type { PromptHandler } from "@1sat/permission-module";
import {
	LEGACY_ONESAT_PROTOCOL,
	ONESAT_PROTOCOL,
	PERMISSION_SCHEME_IDS,
} from "@1sat/types";
import type { WalletInterface } from "@bsv/sdk";
import type { PermissionsModule } from "@bsv/wallet-toolbox-client";

/**
 * Signing with the keys this wallet keeps items at. An app's signature with one
 * is asked about each time, as on the desktop wallet. How keys and addresses are
 * derived is not changed here.
 */
const PLAIN_NAME = ONESAT_PROTOCOL[1];
const SCHEME_NAMES = [
	LEGACY_ONESAT_PROTOCOL[1],
	...PERMISSION_SCHEME_IDS.map((id) => `p ${id}`),
];

/** Short: the prompt shows it on one line and cuts what doesn't fit a phone. */
export const ITEM_KEY_SIGNATURE_SUMMARY = "Can send items or coins";

const normalize = (value: string): string => value.trim().toLowerCase();

/** True for a `protocolID` whose keys hold items, read as the wallet reads it. */
export function isItemKeyProtocol(protocolID: unknown): boolean {
	if (!Array.isArray(protocolID) || typeof protocolID[1] !== "string")
		return false;
	const name = normalize(protocolID[1]);
	// Levels 1 and 2 are other keys, with their own prompt.
	if (name === PLAIN_NAME) return protocolID[0] !== 1 && protocolID[0] !== 2;
	return SCHEME_NAMES.some(
		(scheme) => name === scheme || name.startsWith(`${scheme} `),
	);
}

export class ItemKeySignatureDeclinedError extends Error {
	constructor() {
		super("The signature was not approved.");
		this.name = "ItemKeySignatureDeclinedError";
	}
}

/** Asks about one signature with an item key; throws unless it is approved. */
export async function approveItemKeySignature(
	args: Record<string, unknown>,
	originator: string,
	promptHandler: PromptHandler,
): Promise<void> {
	const payload = args.data ?? args.hashToDirectlySign;
	const approved =
		args.seekPermission !== false &&
		(await promptHandler({
			kind: "signature",
			originator,
			payload: {
				protocolID: args.protocolID,
				keyID: args.keyID,
				counterparty: args.counterparty,
				dataLength: Array.isArray(payload) ? payload.length : 0,
			},
			summary: ITEM_KEY_SIGNATURE_SUMMARY,
		}));
	if (approved !== true) throw new ItemKeySignatureDeclinedError();
}

export class UnresolvedItemError extends Error {
	constructor() {
		super("An item named in the request could not be found in this wallet.");
		this.name = "UnresolvedItemError";
	}
}

/** Every held item an app's labels name must be found, under that ID, once. */
export async function requireListedItems(
	wallet: WalletInterface,
	args: { labels?: string[] },
): Promise<void> {
	const seen = new Set<string>();
	for (const { basket, id } of spendsFromLabels(args.labels)) {
		if (id === undefined) continue;
		if (!basket || seen.has(id)) throw new UnresolvedItemError();
		const found = await loadBasketOutput(wallet, basket, id);
		if (
			"error" in found ||
			!found.output.tags?.includes(`id:${id}`) ||
			seen.has(found.output.outpoint)
		)
			throw new UnresolvedItemError();
		seen.add(id).add(found.output.outpoint);
	}
}

/**
 * The asset modules as apps reach them: each signature is asked about, and the
 * items an action names are resolved first.
 */
export function appAssetModules<T extends PermissionsModule>({
	modules,
	wallet,
	adminOriginator,
	promptHandler,
}: {
	modules: Record<string, T>;
	wallet: WalletInterface;
	adminOriginator: string;
	promptHandler: PromptHandler;
}): Record<string, T> {
	const onRequest =
		(module: T) => async (request: Parameters<T["onRequest"]>[0]) => {
			if (request.originator !== adminOriginator) {
				if (request.method === "createSignature") {
					await approveItemKeySignature(
						request.args as Record<string, unknown>,
						request.originator,
						promptHandler,
					);
					return { args: request.args };
				}
				if (request.method === "createAction")
					await requireListedItems(
						wallet,
						request.args as { labels?: string[] },
					);
			}
			return await module.onRequest(request);
		};
	return Object.fromEntries(
		Object.entries(modules).map(([scheme, module]) => [
			scheme,
			{ ...module, onRequest: onRequest(module) } as T,
		]),
	);
}
