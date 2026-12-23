"use client";

import { CheckCircle } from "lucide-react";
import { useEffect, useRef } from "react";
import { Button } from "@/components/ui/button";
import {
	Card,
	CardContent,
	CardDescription,
	CardHeader,
	CardTitle,
} from "@/components/ui/card";
import {
	activePromptKey,
	CWIPrompt,
	centeredScreenClassName,
} from "@/components/wallet/cwi-prompts";
import { connectWindowHref, getCWIClient } from "@/lib/cwi/bridge";
import { useCWIBridge } from "@/lib/hooks/use-cwi-bridge";

export default function CWIPage() {
	const bridge = useCWIBridge();
	const {
		status,
		transport,
		fallbackRecommended,
		reason,
		storageAccessRequired,
		grantStorageAccess,
	} = bridge;
	const promptOpen = activePromptKey(bridge) !== null;
	const showOverlay = promptOpen || storageAccessRequired;

	const relayedRef = useRef(false);

	// Notify the verified dApp window about bridge and permission state.
	useEffect(() => {
		const client = getCWIClient();
		if (window.parent === window) {
			// Opened as a window with no unlocked wallet tab to relay to: the
			// wallet can open in this window instead of reporting there is none.
			if (!client || (fallbackRecommended && !relayedRef.current)) {
				window.location.replace(connectWindowHref());
				return;
			}
			// The app sends its first call when it hears from this page, and that
			// call would be lost if the page then left for the connect window.
			if (status === "checking" && !relayedRef.current) return;
			relayedRef.current = true;
		}
		if (!client?.identity) return;
		client.window.postMessage(
			{
				type: "CWI",
				cwiState: {
					status,
					hasPermission: showOverlay,
					transport,
					fallbackRecommended,
					reason,
				},
			},
			client.identity.browserOrigin,
		);
	}, [status, showOverlay, transport, fallbackRecommended, reason]);

	if (storageAccessRequired) {
		return (
			<div className={centeredScreenClassName}>
				<Card className="w-full max-w-sm">
					<CardHeader className="text-center space-y-1">
						<CardTitle className="text-lg">Connect Wallet</CardTitle>
						<CardDescription>
							Click below to allow wallet communication
						</CardDescription>
					</CardHeader>
					<CardContent>
						<Button className="w-full" onClick={grantStorageAccess}>
							<CheckCircle className="h-4 w-4" data-icon="inline-start" />
							Allow Connection
						</Button>
					</CardContent>
				</Card>
			</div>
		);
	}

	if (promptOpen) return <CWIPrompt bridge={bridge} />;

	// All other states: transparent so the iframe is invisible over the host
	// dApp. The bridge still relays postMessage regardless of UI state.
	return <div className="min-h-dvh" />;
}
