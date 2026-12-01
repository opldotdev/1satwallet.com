import assert from "node:assert/strict";
import { describe, it } from "node:test";
import { PrivateKey } from "@bsv/sdk";
import { prepareContribution, type SwapSession } from "../lib/p2p-swap/wallet";
import type { P2PTradeItem } from "../lib/types/p2p";

/**
 * A plain BRC-100 wallet as an extension or desktop app exposes it: lists
 * its 1Sat outputs, with or without signing details, and derives keys.
 */
function externalWallet(outpoint: string, customInstructions?: string) {
	const key = PrivateKey.fromRandom().toPublicKey().toString();
	return {
		chain: "test",
		wallet: {
			listOutputs: async ({ basket }: { basket: string }) => ({
				totalOutputs: basket === "1sat" ? 1 : 0,
				outputs:
					basket === "1sat"
						? [
								{
									outpoint: outpoint.replace("_", "."),
									satoshis: 1,
									spendable: true,
									...(customInstructions ? { customInstructions } : {}),
								},
							]
						: [],
			}),
			getPublicKey: async () => ({ publicKey: key }),
		},
	};
}

const outpoint = `${"a".repeat(64)}_0`;
const ordinal: P2PTradeItem = {
	type: "ordinal",
	id: outpoint,
	name: "Pixel Fox",
	txid: "a".repeat(64),
	vout: 0,
};
const session: SwapSession = {
	sessionId: "5b0c3f2e-8d1a-4c2b-9e7f-1a2b3c4d5e6f",
	initiatorIdentity: PrivateKey.fromRandom().toPublicKey().toString(),
	participantIdentity: PrivateKey.fromRandom().toPublicKey().toString(),
	initiatorRevision: 1,
	participantRevision: 1,
	initiatorItems: [ordinal],
	participantItems: [
		{ type: "satoshis", id: "bsv", name: "BSV", satoshis: 1000 },
	],
};

describe("p2p swap with an external wallet", () => {
	it("prepares its side when the wallet shares signing details", async () => {
		const ctx = externalWallet(outpoint, '{"protocolID":[1,"onesat"]}');
		// biome-ignore lint/suspicious/noExplicitAny: a minimal BRC-100 stand-in
		const contribution = await prepareContribution(
			ctx as any,
			session,
			"initiator",
		);
		assert.deepEqual(contribution.inputs, [outpoint]);
		assert.ok(contribution.receive.satoshis);
	});

	it("stops before signing when the wallet hides signing details", async () => {
		const ctx = externalWallet(outpoint);
		await assert.rejects(
			// biome-ignore lint/suspicious/noExplicitAny: a minimal BRC-100 stand-in
			prepareContribution(ctx as any, session, "initiator"),
			(error: Error & { code?: string }) =>
				/didn't share how to sign Pixel Fox/.test(error.message),
		);
	});
});
