"use client";

import { Bell } from "lucide-react";
import { useEffect, useState } from "react";
import { SettingsRow } from "@/components/settings/settings-row";
import { Button } from "@/components/ui/button";
import {
	type AlertPermission,
	alertPermission,
	requestAlertPermission,
} from "@/lib/wallet/arrival-alerts";

const DESCRIPTION: Record<AlertPermission, string> = {
	default: "Get a browser alert when a payment arrives while this tab is open.",
	granted: "On. You'll get a browser alert when a payment arrives.",
	denied:
		"Blocked in this browser. Allow notifications for this site to turn them on.",
	unsupported: "This browser can't show alerts.",
};

/** Payment alerts: the browser's notification permission, asked for on a tap. */
export function PaymentAlertsSetting() {
	const [permission, setPermission] = useState<AlertPermission>("unsupported");
	const [asking, setAsking] = useState(false);
	useEffect(() => setPermission(alertPermission()), []);

	return (
		<SettingsRow
			icon={Bell}
			title="Payment alerts"
			description={DESCRIPTION[permission]}
			action={
				permission === "default" ? (
					<Button
						disabled={asking}
						onClick={async () => {
							setAsking(true);
							setPermission(await requestAlertPermission());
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
