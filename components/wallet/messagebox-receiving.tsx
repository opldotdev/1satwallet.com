"use client";

import { Loader2 } from "lucide-react";
import { Button } from "@/components/ui/button";
import { Label } from "@/components/ui/label";
import {
	DISCOVERY_PROMPT,
	DISCOVERY_UPDATE_PROMPT,
	ReceivingHandleChoice,
	useWalletDiscovery,
} from "./wallet-discovery";

/**
 * Where this account receives PeerPay: whether wallet discovery (the overlay
 * advertisement of its own MessageBox host) is on, with the tap that turns it
 * on or off, and the further boxes its inbox is read from. The boxes come
 * from the handles it holds and are shown, never set. As iOS
 * `MessageBoxReceivingSection`.
 */
export function MessageboxReceiving() {
	const discovery = useWalletDiscovery();
	const ownHost = discovery.ownHost;
	const alsoRead = discovery.hosts.filter((host) => host !== ownHost);
	const busy = discovery.turnOn.isPending || discovery.turnOff.isPending;

	let status: React.ReactNode;
	if (discovery.statusMessage) {
		status = discovery.statusMessage;
	} else if (!ownHost) {
		status = discovery.choices.length ? null : "Checking your handle…";
	} else if (discovery.isPending) {
		status = (
			<>
				Wallet discovery is on at <code className="font-mono">{ownHost}</code>.
				The overlay may take a minute to list it.
			</>
		);
	} else if (discovery.status.isPending) {
		status = "Checking wallet discovery…";
	} else if (discovery.isOn) {
		status = (
			<>
				Wallet discovery is on. Wallets that only have your identity key deliver
				to <code className="font-mono">{ownHost}</code>.
			</>
		);
	} else {
		status = DISCOVERY_PROMPT;
	}

	return (
		<div className="flex flex-col space-y-1">
			<Label className="text-base">Wallet discovery</Label>
			<span className="text-sm text-muted-foreground">
				{status}
				{discovery.mismatch && discovery.isOff && ` ${DISCOVERY_UPDATE_PROMPT}`}
			</span>
			{discovery.choices.length > 0 && (
				<ReceivingHandleChoice
					choices={discovery.choices}
					choose={discovery.choose}
					selected={discovery.selectedChoice}
				/>
			)}
			{(discovery.isOff || discovery.isOn) && (
				<div className="pt-1">
					<Button
						disabled={busy}
						onClick={() =>
							discovery.isOn
								? discovery.turnOff.mutate()
								: discovery.turnOn.mutate()
						}
						size="sm"
						variant="outline"
					>
						{busy && (
							<Loader2 className="animate-spin" data-icon="inline-start" />
						)}
						{discovery.isOn
							? "Turn off"
							: discovery.mismatch
								? "Update discovery"
								: "Turn on"}
					</Button>
				</div>
			)}
			{discovery.errorMessage && (
				<span className="text-destructive text-sm">
					{discovery.errorMessage}
				</span>
			)}
			{alsoRead.length > 0 && (
				<span className="text-sm text-muted-foreground">
					Also read from{" "}
					<code className="font-mono">{alsoRead.join(", ")}</code>.
				</span>
			)}
		</div>
	);
}
