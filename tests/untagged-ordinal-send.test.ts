import assert from "node:assert/strict";
import { describe, it } from "node:test";
import { sendOrdinals } from "@1sat/actions";
import { ONESAT_PROTOCOL } from "@1sat/types";
import {
	Beef,
	type CreateActionArgs,
	type ListOutputsArgs,
	type ListOutputsResult,
	LockingScript,
	P2PKH,
	PrivateKey,
	ProtoWallet,
	PublicKey,
	type SignActionArgs,
	Transaction,
	UnlockingScript,
	type WalletInterface,
	type WalletProtocol,
} from "@bsv/sdk";
import { createWalletContext } from "@/lib/wallet/legacy-baskets";
import { ordinalAssetId } from "@/lib/wallet/ordinal-actions";

/**
 * An early Theme Token: a 1-sat manifest output in the legacy `ordinals`
 * basket, keyed by its customInstructions, with no `id:` tag. Sending it
 * must sign its input, which needs the spend list the actions rebuild from
 * the loaded row.
 */
describe("sending an ordinal saved without an id tag", () => {
	it("signs the ordinal input", async () => {
		const root = new PrivateKey(12);
		const proto = new ProtoWallet(root);
		const keyID = "1717000000000-abc123";
		const protocolID = ONESAT_PROTOCOL as WalletProtocol;
		const { publicKey } = await proto.getPublicKey({
			protocolID,
			keyID,
			counterparty: "self",
		});

		const funding = new Transaction();
		funding.addOutput({
			satoshis: 1,
			lockingScript: new P2PKH().lock(
				new PrivateKey(13).toPublicKey().toAddress(),
			),
		});
		const source = new Transaction();
		source.addInput({
			sourceTransaction: funding,
			sourceOutputIndex: 0,
			unlockingScriptTemplate: new P2PKH().unlock(new PrivateKey(14)),
		});
		source.addOutput({
			satoshis: 1,
			lockingScript: new P2PKH().lock(
				PublicKey.fromString(publicKey).toAddress(),
			),
		});
		await source.sign();
		const outpoint = `${source.id("hex")}.0`;
		const row = {
			outpoint,
			satoshis: 1,
			spendable: true,
			tags: ["origin", "type:application/ord-fs/json"],
			customInstructions: JSON.stringify({ protocolID, keyID, name: "Dusk" }),
		};

		const signed: SignActionArgs[] = [];
		let created: CreateActionArgs | undefined;
		const wallet = {
			listOutputs: async (
				args: ListOutputsArgs,
			): Promise<ListOutputsResult> => {
				const rows = args.basket === "ordinals" ? [row] : [];
				const tags = args.tags ?? [];
				const matching = rows.filter((r) =>
					tags.every((t) => r.tags.includes(t)),
				);
				const offset = args.offset ?? 0;
				const page = matching.slice(offset, offset + (args.limit ?? 10));
				const beef = new Beef();
				beef.mergeTransaction(source);
				return {
					totalOutputs: matching.length,
					outputs: page.map((r) => ({
						...r,
						tags: args.includeTags ? [...r.tags] : undefined,
						customInstructions: args.includeCustomInstructions
							? r.customInstructions
							: undefined,
					})),
					...(args.include === "entire transactions" && page.length
						? { BEEF: beef.toBinary() }
						: {}),
				};
			},
			createAction: async (args: CreateActionArgs) => {
				created = args;
				const tx = new Transaction();
				for (const input of args.inputs ?? []) {
					const [txid, vout] = input.outpoint.split(".");
					assert.equal(txid, source.id("hex"));
					tx.addInput({
						sourceTransaction: source,
						sourceOutputIndex: Number(vout),
						unlockingScript: new UnlockingScript(),
					});
				}
				for (const output of args.outputs ?? []) {
					tx.addOutput({
						satoshis: output.satoshis,
						lockingScript: LockingScript.fromHex(output.lockingScript),
					});
				}
				return {
					signableTransaction: {
						reference: "ref-1",
						tx: tx.toAtomicBEEF(),
					},
				};
			},
			signAction: async (args: SignActionArgs) => {
				signed.push(args);
				return { txid: "f".repeat(64) };
			},
			abortAction: async () => ({ aborted: true }),
			getPublicKey: proto.getPublicKey.bind(proto),
			createSignature: proto.createSignature.bind(proto),
			getNetwork: async () => ({ network: "mainnet" }),
		} as unknown as WalletInterface;

		const ctx = createWalletContext(wallet, { chain: "main", builtIn: true });
		const recipient = new PrivateKey(15).toPublicKey().toAddress();
		// The action must not touch the network.
		const realFetch = globalThis.fetch;
		globalThis.fetch = (async (input: unknown) => {
			throw new Error(`unexpected fetch ${String(input)}`);
		}) as typeof fetch;
		let result: Awaited<ReturnType<typeof sendOrdinals.execute>>;
		try {
			result = await sendOrdinals.execute(ctx, {
				transfers: [{ id: ordinalAssetId(row), address: recipient }],
			});
		} finally {
			globalThis.fetch = realFetch;
		}

		assert.equal(result.error, undefined, String(result.error));
		assert.ok(created);
		assert.equal(signed.length, 1);
		const unlocking = signed[0].spends[0]?.unlockingScript;
		assert.ok(unlocking && unlocking.length > 0, "vin 0 was not signed");
	});
});
