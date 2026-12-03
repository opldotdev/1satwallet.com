import { formatSats } from "@/lib/wallet/sweep-summary";

/**
 * What the inbox syncs took into the wallet in one run, worded for an alert.
 * Alerts are shown for what the wallet actually took, never for a message that
 * only arrived, so an alert never announces money that then fails to land.
 */
export interface InboxReceipt {
	/** PeerPay payments taken, with their amounts. */
	peerPay: { sender: string; satoshis: number }[];
	/** Paymail payments taken (`syncMessages`), amounts unknown. */
	paymail: number;
	/** Cosign token deliveries taken. */
	tokens: number;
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
export function arrivalAlertOf(receipt: InboxReceipt): ArrivalAlert | null {
	const payments = receipt.peerPay.length + receipt.paymail;
	if (payments > 0) {
		const total = receipt.peerPay.reduce((sum, p) => sum + p.satoshis, 0);
		const amount = receipt.paymail === 0 ? `${formatSats(total)} sats` : null;
		const title =
			payments === 1 ? "Payment received" : `${payments} payments received`;
		const tokens =
			receipt.tokens > 0
				? `${plural(receipt.tokens, "token delivery", "token deliveries")} too.`
				: null;
		return {
			title,
			body:
				[amount, tokens].filter(Boolean).join(". ") || "Added to your wallet.",
			tag: `1sat-received:${receipt.peerPay.map((p) => p.sender).join(",")}:${total}:${payments}`,
		};
	}
	if (receipt.tokens > 0) {
		return {
			title:
				receipt.tokens === 1
					? "Tokens received"
					: `${receipt.tokens} token deliveries received`,
			body: "Added to your wallet.",
			tag: `1sat-tokens:${receipt.tokens}`,
		};
	}
	return null;
}

export type AlertPermission = NotificationPermission | "unsupported";

/** Whether this browser can show alerts, and what the person chose. */
export function alertPermission(): AlertPermission {
	if (typeof window === "undefined" || !("Notification" in window)) {
		return "unsupported";
	}
	return Notification.permission;
}

/**
 * Asks to show alerts. Call it only from a tap: browsers ignore or block a
 * request made on their own.
 */
export async function requestAlertPermission(): Promise<AlertPermission> {
	if (alertPermission() === "unsupported") return "unsupported";
	try {
		return await Notification.requestPermission();
	} catch (error) {
		console.error("[alerts] permission request failed", error);
		return alertPermission();
	}
}

/**
 * Shows the alert as a browser notification when the page is out of sight and
 * alerts are allowed. Returns false when the caller should show it in the page.
 */
export function showSystemAlert(alert: ArrivalAlert): boolean {
	if (typeof document === "undefined") return false;
	if (document.visibilityState === "visible") return false;
	if (alertPermission() !== "granted") return false;
	try {
		const notification = new Notification(alert.title, {
			body: alert.body,
			tag: alert.tag,
			icon: "/oneSatLogoDark.png",
		});
		notification.onclick = () => {
			window.focus();
			notification.close();
		};
		return true;
	} catch (error) {
		// Some browsers (Android Chrome) allow alerts only from a service worker.
		console.error("[alerts] notification failed", error);
		return false;
	}
}
