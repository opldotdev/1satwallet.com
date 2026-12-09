"use client";

import { Bell } from "lucide-react";
import { useState, useSyncExternalStore } from "react";
import { SettingsRow } from "@/components/settings/settings-row";
import { Button } from "@/components/ui/button";
import {
	type AlertPermission,
	alertPermission,
	requestAlertPermission,
	subscribeAlertPermission,
} from "@/lib/wallet/arrival-alerts";

const DESCRIPTION: Record<AlertPermission, string> = {
	default: "Get a browser alert when a payment arrives while this tab is open.",
	granted: "On. You'll get a browser alert when a payment arrives.",
	denied:
		"Blocked in this browser. Allow notifications for this site to turn them on.",
	unsupported: "Payment alerts are unavailable in this browser.",
	checking: "Checking whether this browser can show alerts…",
	failed: "The browser could not set up or display alerts.",
};

/** Payment alerts: the browser's notification permission, asked for on a tap. */
export function PaymentAlertsSetting({
	liveInboxFailed,
}: {
	liveInboxFailed: boolean;
}) {
	const permission = useSyncExternalStore(
		subscribeAlertPermission,
		alertPermission,
		() => "checking" as const,
	);
	const [asking, setAsking] = useState(false);

	return (
		<SettingsRow
			icon={Bell}
			title="Payment alerts"
			description={
				liveInboxFailed
					? `Live inbox connection failed. Payment and token alerts may be delayed.${permission === "granted" ? "" : ` ${DESCRIPTION[permission]}`}`
					: DESCRIPTION[permission]
			}
			action={
				permission === "default" ? (
					<Button
						disabled={asking}
						onClick={async () => {
							setAsking(true);
							await requestAlertPermission();
							setAsking(false);
						}}
						variant="outline"
					>
						Turn on
					</Button>
				) : undefined
			}
		/>
	);
}
