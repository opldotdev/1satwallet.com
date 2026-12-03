import { Beef, Hash, Utils, type WalletInterface } from "@bsv/sdk";
import type { Chain } from "@/lib/chain-endpoints";
import { formatSats } from "@/lib/wallet/sweep-summary";

/**
 * What the inbox syncs took into the wallet in one run, worded for an alert.
 * Alerts are shown for what the wallet actually took, never for a message that
 * only arrived, so an alert never announces money that then fails to land.
 */
export interface InboxReceipt {
	/** PeerPay payments taken, with their amounts. */
	peerPay: { key: string; satoshis: number }[];
	/** Paymail payments taken (`syncMessages`), amounts unknown. */
	paymail: string[];
	/** Cosign token deliveries taken. */
	tokens: string[];
}

export interface ArrivalAlert {
	title: string;
	body: string;
	/** Collapses the same alert raised by two tabs into one. */
	tag: string;
}

const plural = (n: number, one: string, many = `${one}s`) =>
	`${n.toLocaleString("en-US")} ${n === 1 ? one : many}`;

/** The alert for a receipt, or null when it took nothing. */
export function arrivalAlertOf(
	receipt: InboxReceipt,
	chain: Chain,
	identityKey: string,
): ArrivalAlert | null {
	const payments = receipt.peerPay.length + receipt.paymail.length;
	const tokens = receipt.tokens.length;
	if (payments === 0 && tokens === 0) return null;
	const receiptIds = JSON.stringify([
		chain,
		identityKey,
		receipt.peerPay.map((payment) => payment.key).sort(),
		[...receipt.paymail].sort(),
		[...receipt.tokens].sort(),
	]);
	const tag = `1sat-arrival:${Utils.toHex(Hash.sha256(receiptIds, "utf8"))}`;
	if (payments === 0) {
		return {
			title:
				tokens === 1
					? "Tokens received"
					: `${tokens} token deliveries received`,
			body: "Added to your wallet.",
			tag,
		};
	}
	const total = receipt.peerPay.reduce(
		(sum, payment) => sum + payment.satoshis,
		0,
	);
	const amount =
		receipt.paymail.length === 0 ? `${formatSats(total)} sats` : null;
	const tokenSummary =
		tokens > 0
			? `${plural(tokens, "token delivery", "token deliveries")} too.`
			: null;
	return {
		title:
			payments === 1 ? "Payment received" : `${payments} payments received`,
		body:
			[amount, tokenSummary].filter(Boolean).join(". ") ||
			"Added to your wallet.",
		tag,
	};
}

/** The upstream paymail and cosign actions return counts. Observe their successful
 * wallet writes to identify each receipt by the transaction and output accepted. */
export function withReceiptOutpoints(
	wallet: WalletInterface,
	outpoints: string[],
): WalletInterface {
	const internalizeAction: WalletInterface["internalizeAction"] = async (
		args,
		originator,
	) => {
		const beef = Beef.fromBinary(args.tx);
		const txid = beef.atomicTxid ?? beef.txs.at(-1)?.txid;
		if (!txid)
			throw new Error("Inbox BEEF is missing its subject transaction.");
		const result = await wallet.internalizeAction(args, originator);
		if (result?.accepted !== true)
			throw new Error("Wallet refused the inbox output.");
		for (const output of args.outputs)
			outpoints.push(`${txid}.${output.outputIndex}`);
		return result;
	};
	return new Proxy(wallet, {
		get(target, property) {
			if (property === "internalizeAction") return internalizeAction;
			const value = Reflect.get(target, property, target);
			return typeof value === "function" ? value.bind(target) : value;
		},
	});
}

/** Keep paymail and cosign retries from announcing any previously accepted output. */
export function dedupeReceiptOutpoints(
	receipt: InboxReceipt,
	chain: Chain,
	identityKey: string,
	storage: Pick<Storage, "getItem" | "setItem">,
): InboxReceipt {
	if (receipt.paymail.length === 0 && receipt.tokens.length === 0)
		return receipt;
	const key = `1sat:arrival-outpoints:${chain}:${identityKey}`;
	const saved: unknown = JSON.parse(storage.getItem(key) ?? "[]");
	if (
		!Array.isArray(saved) ||
		saved.some((value) => typeof value !== "string")
	) {
		throw new Error("Invalid saved arrival outpoints");
	}
	const seen = new Set<string>(saved);
	const isNew = (outpoint: string) => {
		if (seen.has(outpoint)) return false;
		seen.add(outpoint);
		return true;
	};
	const paymail = receipt.paymail.filter(isNew);
	const tokens = receipt.tokens.filter(isNew);
	if (paymail.length > 0 || tokens.length > 0) {
		storage.setItem(key, JSON.stringify([...seen]));
	}
	return { ...receipt, paymail, tokens };
}

export type AlertPermission =
	| NotificationPermission
	| "unsupported"
	| "checking"
	| "failed";

type AlertDelivery = ServiceWorkerRegistration | "window" | null;
let permission: AlertPermission = "checking";
let constructorUnsupported = false;
const permissionListeners = new Set<() => void>();

export function alertPermission(): AlertPermission {
	return permission;
}

function publishPermission(next: AlertPermission): AlertPermission {
	if (permission !== next) {
		permission = next;
		for (const listener of permissionListeners) listener();
	}
	return next;
}

async function alertDelivery(): Promise<AlertDelivery> {
	if (
		typeof window === "undefined" ||
		typeof window.Notification !== "function"
	)
		return null;
	const registration = await navigator.serviceWorker?.getRegistration();
	if (registration) {
		return registration.active &&
			typeof registration.showNotification === "function"
			? registration
			: null;
	}
	// The API can expose Notification and grant permission on mobile while
	// calling its constructor always throws. There is no silent capability probe.
	const { userAgent } = navigator;
	const platform = (
		navigator as Navigator & { userAgentData?: { platform: string } }
	).userAgentData?.platform;
	if (
		constructorUnsupported ||
		platform === "Android" ||
		/Android.*(?:Chrome|Chromium)|iPhone|iPad|iPod/i.test(userAgent)
	)
		return null;
	return "window";
}

export async function refreshAlertPermission(): Promise<AlertPermission> {
	try {
		const delivery = await alertDelivery();
		return publishPermission(
			delivery ? window.Notification.permission : "unsupported",
		);
	} catch (error) {
		console.error("[alerts] checking delivery capability failed", error);
		return publishPermission("failed");
	}
}

export function subscribeAlertPermission(listener: () => void): () => void {
	permissionListeners.add(listener);
	const refresh = () => void refreshAlertPermission();
	window.addEventListener("focus", refresh);
	navigator.serviceWorker?.addEventListener("controllerchange", refresh);
	refresh();
	return () => {
		permissionListeners.delete(listener);
		window.removeEventListener("focus", refresh);
		navigator.serviceWorker?.removeEventListener("controllerchange", refresh);
	};
}

/** Call only from the toast or Settings click handler. */
export async function requestAlertPermission(): Promise<AlertPermission> {
	if (permission !== "default") return permission;
	try {
		await window.Notification.requestPermission();
		return await refreshAlertPermission();
	} catch (error) {
		console.error("[alerts] permission request failed", error);
		return publishPermission("failed");
	}
}

export async function showSystemAlert(alert: ArrivalAlert): Promise<boolean> {
	let delivery: AlertDelivery = null;
	try {
		delivery = await alertDelivery();
		if (!delivery || window.Notification.permission !== "granted") return false;
		const options = {
			body: alert.body,
			tag: alert.tag,
			icon: "/oneSatLogoDark.png",
		};
		if (delivery === "window") {
			const notification = new window.Notification(alert.title, options);
			notification.onclick = () => {
				window.focus();
				notification.close();
			};
		} else {
			await delivery.showNotification(alert.title, options);
		}
		return true;
	} catch (error) {
		console.error("[alerts] notification failed", error);
		if (delivery === "window" && error instanceof TypeError) {
			constructorUnsupported = true;
			publishPermission("unsupported");
		} else {
			publishPermission("failed");
		}
		return false;
	}
}
