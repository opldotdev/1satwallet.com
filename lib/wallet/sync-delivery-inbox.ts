import {
	bsv21FilterTags,
	looksLikeJson,
	type OneSatContext,
	overwriteBsv21CiFields,
} from "@1sat/actions";
import { BSV21_BASKET } from "@1sat/types";
import {
	type MessageBoxClient,
	STANDARD_PAYMENT_MESSAGEBOX,
} from "@bsv/message-box-client";
import { Beef, Utils, type WalletInterface } from "@bsv/sdk";
import { reportDiagnostic } from "@/lib/runtime-diagnostics";
import { type InboxReceipt, withReceiptOutpoints } from "./arrival-alerts";
import { COSIGN_TOKEN_BOX } from "./live-inbox";
import { peerPayPaymentOf } from "./peerpay-inbox";

type InternalizeArgs = Parameters<WalletInterface["internalizeAction"]>[0];

function paymailArgs(body: Record<string, unknown>): InternalizeArgs {
	const {
		beef: encoded,
		outputIndex,
		derivationPrefix,
		derivationSuffix,
		senderIdentityKey,
	} = body;
	if (
		typeof encoded !== "string" ||
		typeof outputIndex !== "number" ||
		typeof derivationPrefix !== "string" ||
		typeof derivationSuffix !== "string" ||
		typeof senderIdentityKey !== "string"
	) {
		throw new Error("Paymail delivery is missing required fields");
	}
	const beef = Beef.fromBinary(Utils.toArray(encoded, "hex"));
	const subject = beef.txs.filter((tx) => tx.tx != null).at(-1)?.txid;
	if (!subject)
		throw new Error("Paymail BEEF is missing its subject transaction");
	return {
		tx: beef.toBinaryAtomic(subject),
		outputs: [
			{
				outputIndex,
				protocol: "wallet payment",
				paymentRemittance: {
					derivationPrefix,
					derivationSuffix,
					senderIdentityKey,
				},
			},
		],
		description: `Paymail payment to ${body.alias}`.slice(0, 50),
	};
}

async function cosignArgs(
	body: Record<string, unknown>,
	services: OneSatContext["services"],
): Promise<InternalizeArgs> {
	const { tokenId, vout, beef, customInstructions, amount } = body;
	if (
		typeof tokenId !== "string" ||
		!tokenId ||
		typeof vout !== "number" ||
		!Number.isSafeInteger(vout) ||
		vout < 0 ||
		typeof customInstructions !== "string" ||
		!customInstructions
	) {
		throw new Error("Cosign delivery is missing required fields");
	}
	const tx = Array.isArray(beef)
		? beef
		: typeof beef === "string"
			? Utils.toArray(beef, "hex")
			: [];
	if (!tx.length) throw new Error("Cosign BEEF could not be decoded");
	let instructions = customInstructions;
	if (looksLikeJson(customInstructions)) {
		let tokenDetails: { sym?: string; dec?: string; icon?: string } | undefined;
		if (services) {
			try {
				const details = await services.bsv21.getTokenDetails(tokenId);
				tokenDetails = details.token;
			} catch (error) {
				console.warn("[delivery-inbox] token details lookup failed", {
					tokenId,
					error,
				});
			}
		}
		instructions = overwriteBsv21CiFields(customInstructions, {
			id: tokenId,
			amt:
				typeof amount === "string" || typeof amount === "number"
					? String(amount)
					: "0",
			op: "transfer",
			...(tokenDetails?.sym && { sym: tokenDetails.sym }),
			...(tokenDetails?.dec !== undefined && { dec: tokenDetails.dec }),
			...(tokenDetails?.icon && { icon: tokenDetails.icon }),
		});
	}
	return {
		tx,
		outputs: [
			{
				outputIndex: vout,
				protocol: "basket insertion",
				insertionRemittance: {
					basket: BSV21_BASKET,
					tags: bsv21FilterTags({ tokenId }),
					customInstructions: instructions,
				},
			},
		],
		description: `Cosign token delivery (${tokenId.slice(0, 8)}…)`,
	};
}

type DeliveryClient = Pick<
	MessageBoxClient,
	"listMessages" | "acknowledgeMessage"
>;

/** Settle the body and any recipient payment before deleting their envelope. */
export async function syncDeliveryInbox(
	ctx: OneSatContext,
	host: string,
	kind: "paymail" | "tokens",
	receipt: InboxReceipt,
	clientFor: (wallet: WalletInterface) => DeliveryClient,
): Promise<{ processed: number; failed: number }> {
	const messageBox =
		kind === "paymail" ? STANDARD_PAYMENT_MESSAGEBOX : COSIGN_TOKEN_BOX;
	// listMessages can internalize attached payments. Only body settlement
	// uses the token receipt, even when the recipient payment lands first.
	const client = clientFor(withReceiptOutpoints(ctx.wallet, receipt.paymail));
	const messages = await client.listMessages({ messageBox, host });
	const bodyWallet = withReceiptOutpoints(ctx.wallet, receipt[kind]);
	const ids: string[] = [];
	let processed = 0;
	let failed = 0;
	function logFailure(operation: string, error: unknown, messageId?: string) {
		reportDiagnostic({
			category: "provider",
			code: "provider.failed",
			operation: `wallet.delivery-inbox.${operation}`,
			recoverable: true,
		});
		console.error(`[delivery-inbox] ${operation} failed`, {
			messageBox,
			messageId,
			error,
		});
	}
	for (const msg of messages) {
		if (kind === "paymail" && peerPayPaymentOf(msg, host)) {
			// combineInboxResults subtracts the PeerPay messages it already counted.
			failed += 1;
			continue;
		}
		const paymentFailed =
			msg.paymentOutcome !== "internalized" &&
			(msg.paymentOutcome !== undefined || msg.payment != null);
		if (paymentFailed)
			logFailure("recipient-payment", msg.paymentOutcome, msg.messageId);
		try {
			const body =
				typeof msg.body === "string" ? JSON.parse(msg.body) : msg.body;
			if (!body || typeof body !== "object" || Array.isArray(body)) {
				throw new Error("Message body must be an object");
			}
			const args =
				kind === "paymail"
					? paymailArgs(body)
					: await cosignArgs(body, ctx.services);
			await bodyWallet.internalizeAction(args);
			if (!paymentFailed) {
				ids.push(msg.messageId);
				processed += 1;
			} else {
				failed += 1;
			}
		} catch (error) {
			logFailure("body", error, msg.messageId);
			failed += 1;
		}
	}

	// The pinned client accepts up to 1000 message IDs in one acknowledgment.
	for (let start = 0; start < ids.length; start += 1000) {
		const messageIds = ids.slice(start, start + 1000);
		try {
			await client.acknowledgeMessage({ messageIds, host });
		} catch (error) {
			logFailure("acknowledge", error);
			failed += messageIds.length;
		}
	}
	return { processed, failed };
}
