import type { AdvertisementToken } from "@bsv/message-box-client";
import {
	type LookupEvidenceEvent,
	type LookupResolver,
	ProtoWallet,
	Transaction,
	Utils,
} from "@bsv/sdk";
import { toUTF8Strict } from "@bsv/sdk/primitives/utils";
import { decodeCanonicalPushDrop } from "@bsv/sdk/script/templates/PushDropValidation";
import { messageboxBaseUrl } from "./messagebox-url";

export const ADVERTISEMENT_PROTOCOL = [1, "messagebox advertisement"] as const;

/** Keep the SDK's public-host restriction for untrusted overlay destinations. */
function publicMessageboxUrl(value: string): string {
	const base = messageboxBaseUrl(value);
	const hostname = new URL(base).hostname.replace(/\.$/, "");
	if (
		(!hostname.includes(".") && !hostname.startsWith("[")) ||
		/(^|\.)(localhost|local|lan|home|internal|test|invalid)$|(^|\.)example\.com$/.test(
			hostname,
		) ||
		/^\[(?:::|fc|fd|fe[89ab]|ff|2001:db8)/.test(hostname)
	) {
		throw new Error("Advertisement requires a public MessageBox URL");
	}
	if (/^\d+\.\d+\.\d+\.\d+$/.test(hostname)) {
		const [a, b, c] = hostname.split(".").map(Number);
		if (
			a === 0 ||
			a === 10 ||
			a === 127 ||
			a >= 224 ||
			(a === 100 && b >= 64 && b <= 127) ||
			(a === 169 && b === 254) ||
			(a === 172 && b >= 16 && b <= 31) ||
			(a === 192 && (b === 168 || (b === 0 && (c === 0 || c === 2)))) ||
			(a === 198 && (b === 18 || b === 19 || (b === 51 && c === 100))) ||
			(a === 203 && b === 0 && c === 113)
		) {
			throw new Error("Advertisement requires a public MessageBox URL");
		}
	}
	return base;
}

/** A single overlay read. Any unverifiable output makes the answer unusable. */
export async function readMessageboxAdvertisements(
	resolver: Pick<LookupResolver, "queryDetailed">,
	identityKey: string,
	signal?: AbortSignal,
): Promise<AdvertisementToken[]> {
	const requested = identityKey.toLowerCase();
	// The resolver's aggregate can omit malformed BEEF. Read the original
	// receipts so those omissions cannot turn a failed check into absence.
	const receipts: Extract<LookupEvidenceEvent, { type: "output" }>["output"][] =
		[];
	const { answer, progress } = await resolver.queryDetailed(
		{ service: "ls_messagebox", query: { identityKey: requested } },
		undefined,
		{
			signal,
			waitForAllHosts: true,
			evidenceLimits: { maxOutputs: 256, maxBytes: 33_554_432 },
			onEvidence: (event) => {
				if (event.type === "output") receipts.push(event.output);
			},
		},
	);
	if (
		progress.successfulHosts === 0 ||
		progress.terminalReason === "resource-limit" ||
		progress.terminalReason === "deadline" ||
		answer.type !== "output-list"
	) {
		throw new Error("The overlay could not verify MessageBox advertisements");
	}

	const verifier = new ProtoWallet("anyone");
	const tokens = new Map<string, AdvertisementToken>();
	for (const { beef, outputIndex, txid: claimedTxid } of receipts) {
		const tx = Transaction.fromBEEF(beef);
		const txid = tx.id("hex");
		if (claimedTxid !== undefined && claimedTxid.toLowerCase() !== txid) {
			throw new Error(
				"MessageBox advertisement transaction ID does not match its BEEF",
			);
		}
		const outpoint = `${txid}.${outputIndex}`;
		if (tokens.has(outpoint)) continue;
		const script = tx.outputs[outputIndex]?.lockingScript;
		if (!script) throw new Error("Missing MessageBox advertisement output");
		const [key, host, signature] = decodeCanonicalPushDrop(script, {
			fieldCount: 3,
			maximumFieldBytes: 2048,
			maximumPayloadBytes: 2161,
		}).fields;
		if (
			Utils.toHex(key) !== requested ||
			!signature.length ||
			signature.length > 80
		) {
			throw new Error("Invalid MessageBox advertisement fields");
		}
		const { valid } = await verifier.verifySignature({
			data: [...key, ...host],
			signature,
			counterparty: requested,
			protocolID: [...ADVERTISEMENT_PROTOCOL],
			keyID: "1",
		});
		if (!valid) throw new Error("Invalid MessageBox advertisement signature");
		tokens.set(outpoint, {
			host: publicMessageboxUrl(toUTF8Strict(host)),
			txid,
			outputIndex,
			lockingScript: script,
			beef,
		});
	}
	return [...tokens.values()];
}
