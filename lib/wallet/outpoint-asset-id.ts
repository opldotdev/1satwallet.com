import type {
	ListOutputsArgs,
	ListOutputsResult,
	WalletInterface,
	WalletOutput,
} from "@bsv/sdk";

/**
 * Some wallet outputs carry no `id:` tracking tag: ordinals minted before
 * apps stamped one (Theme Tokens published before Aug 31 2026, for one) and
 * older wallet rows. @1sat/actions loads every spend by that tag, and
 * wallet-toolbox has no way to add a tag to an output it already holds, so
 * those outputs could never be sent, listed or burned.
 *
 * Such an output gets a stand-in asset id built from its outpoint. The
 * wallet context resolves it back to the real output (see
 * `withOutpointIdReads`), so the actions spend it like any other. The only
 * trace it leaves in the wallet is the spending action's input label,
 * `p 1sat input id outpoint:<txid>.<vout>`, which names the spent output.
 */
export const OUTPOINT_ID_PREFIX = "outpoint:";

const ID_TAG = "id:";
const OUTPOINT_ID_TAG = `${ID_TAG}${OUTPOINT_ID_PREFIX}`;
const SCAN_PAGE = 500;

export function outpointAssetId(outpoint: string): string {
	return `${OUTPOINT_ID_PREFIX}${outpoint}`;
}

/** The output's `id:` tag value, or its outpoint stand-in when it has none. */
export function walletAssetId(output: WalletOutput): string {
	const tag = output.tags?.find((t) => t.startsWith(ID_TAG));
	return tag ? tag.slice(ID_TAG.length) : outpointAssetId(output.outpoint);
}

/**
 * `listOutputs` that answers a lookup by an outpoint stand-in id: it pages
 * the basket (without that tag) for the outpoint, then reads that one row
 * with the caller's own include options. Any other call passes straight
 * through. Runs only when an action loads such an output, never on a timer.
 */
export async function listOutputsByOutpointId(
	wallet: WalletInterface,
	args: ListOutputsArgs,
	originator?: string,
): Promise<ListOutputsResult> {
	const idTag = args.tags?.find((tag) => tag.startsWith(OUTPOINT_ID_TAG));
	if (!idTag) return wallet.listOutputs(args, originator);

	const outpoint = idTag.slice(OUTPOINT_ID_TAG.length);
	const otherTags = (args.tags ?? []).filter((tag) => tag !== idTag);
	const rest: ListOutputsArgs = {
		...args,
		tags: otherTags.length > 0 ? otherTags : undefined,
		tagQueryMode: otherTags.length > 0 ? args.tagQueryMode : undefined,
	};

	for (let offset = 0; ; offset += SCAN_PAGE) {
		const page = await wallet.listOutputs(
			{
				basket: rest.basket,
				tags: rest.tags,
				tagQueryMode: rest.tagQueryMode,
				offset,
				limit: SCAN_PAGE,
			},
			originator,
		);
		const index = page.outputs.findIndex((o) => o.outpoint === outpoint);
		if (index >= 0) {
			const found = await wallet.listOutputs(
				{ ...rest, offset: offset + index, limit: 1 },
				originator,
			);
			const row = found.outputs[0];
			if (row?.outpoint === outpoint) {
				// The actions rebuild their spend list from the row's own `id:`
				// tag, so the row carries the stand-in id back; without it the
				// input would never be signed.
				const tagged = args.includeTags
					? { ...row, tags: [...(row.tags ?? []), idTag] }
					: row;
				return { ...found, outputs: [tagged], totalOutputs: 1 };
			}
			// The basket changed between the two reads; report it missing so
			// the action fails with "changed in the wallet" rather than
			// spending the wrong row.
			console.error(
				`[wallet] outpoint ${outpoint} moved in basket ${args.basket} during lookup`,
			);
			return { totalOutputs: 0, outputs: [] };
		}
		if (page.outputs.length < SCAN_PAGE) {
			return { totalOutputs: 0, outputs: [] };
		}
	}
}

const outpointAware = Symbol("outpointIdReads");

/** The same wallet, with `listOutputs` resolving outpoint stand-in ids. */
export function withOutpointIdReads(wallet: WalletInterface): WalletInterface {
	if ((wallet as { [outpointAware]?: true })[outpointAware]) return wallet;
	const listOutputs: WalletInterface["listOutputs"] = (args, originator) =>
		listOutputsByOutpointId(wallet, args, originator);
	return new Proxy(wallet, {
		get(target, property) {
			if (property === outpointAware) return true;
			if (property === "listOutputs") return listOutputs;
			const value = Reflect.get(target, property, target);
			return typeof value === "function" ? value.bind(target) : value;
		},
	});
}
