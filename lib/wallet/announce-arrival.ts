import { toast } from "sonner";
import type { Chain } from "@/lib/chain-endpoints";
import {
	arrivalAlertOf,
	type InboxReceipt,
	refreshAlertPermission,
	requestAlertPermission,
	showSystemAlert,
} from "@/lib/wallet/arrival-alerts";

export async function announceInboxReceipt(
	receipt: InboxReceipt,
	chain: Chain,
	identityKey: string,
): Promise<void> {
	const alert = arrivalAlertOf(receipt, chain, identityKey);
	if (!alert) return;
	if (document.visibilityState === "hidden") {
		await showSystemAlert(alert);
		return;
	}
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
