import { toast } from "sonner";
import type { Chain } from "@/lib/chain-endpoints";
import {
	arrivalAlertOf,
	dedupeReceiptOutpoints,
	type InboxReceipt,
	refreshAlertPermission,
	requestAlertPermission,
	showSystemAlert,
} from "@/lib/wallet/arrival-alerts";
import {
	clearDeliveredPaymentAlerts,
	loadIncomingPayments,
} from "@/lib/wallet/incoming-payments";

const announcingPeerPay = new Set<string>();

export async function announceInboxReceipt(
	receipt: InboxReceipt,
	chain: Chain,
	identityKey: string,
): Promise<void> {
	const scope = { chain, identityKey };
	const scopedKey = (key: string) => `${chain}:${identityKey}:${key}`;
	// Another run may have delivered this snapshot while the sync was finishing.
	const pending =
		receipt.peerPay.length > 0 ? loadIncomingPayments(scope).pendingAlerts : [];
	const peerPay = pending.filter(
		({ key }) => !announcingPeerPay.has(scopedKey(key)),
	);
	for (const { key } of peerPay) announcingPeerPay.add(scopedKey(key));
	try {
		let filtered = { ...receipt, peerPay };
		try {
			filtered = dedupeReceiptOutpoints(
				filtered,
				chain,
				identityKey,
				window.localStorage,
			);
		} catch (error) {
			console.error("[alerts] saving accepted outpoints failed", error);
		}
		const alert = arrivalAlertOf(filtered, chain, identityKey);
		if (!alert) return;
		if (document.visibilityState === "hidden") {
			if (!(await showSystemAlert(alert))) return;
		} else {
			const permission = await refreshAlertPermission();
			toast.success(alert.title, {
				id: alert.tag,
				description: alert.body,
				action:
					permission === "default"
						? {
								label: "Turn on alerts",
								onClick: async () => {
									if ((await requestAlertPermission()) === "failed") {
										toast.error("Couldn't turn on payment alerts.");
									}
								},
							}
						: undefined,
			});
		}
		if (peerPay.length > 0) {
			clearDeliveredPaymentAlerts(
				scope,
				new Set(peerPay.map(({ key }) => key)),
			);
		}
	} finally {
		for (const { key } of peerPay) announcingPeerPay.delete(scopedKey(key));
	}
}
