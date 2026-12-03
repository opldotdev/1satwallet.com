import { toast } from "sonner";
import {
	alertPermission,
	arrivalAlertOf,
	type InboxReceipt,
	requestAlertPermission,
	showSystemAlert,
} from "@/lib/wallet/arrival-alerts";

/**
 * Tells the person what the inbox took: a browser notification when the page
 * is out of sight and alerts are on, else a toast. The first toast offers to
 * turn alerts on, since that is when they matter.
 */
export function announceInboxReceipt(receipt: InboxReceipt): void {
	const alert = arrivalAlertOf(receipt);
	if (!alert) return;
	if (showSystemAlert(alert)) return;
	toast.success(alert.title, {
		id: alert.tag,
		description: alert.body,
		action:
			alertPermission() === "default"
				? {
						label: "Turn on alerts",
						onClick: () => void requestAlertPermission(),
					}
				: undefined,
	});
}
