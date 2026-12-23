"use client";

import type {
	CounterpartyPermissionEventHandler,
	GroupedPermissionEventHandler,
	PermissionEventHandler,
} from "@bsv/wallet-toolbox-client";
import { useEffect, useRef } from "react";
import { bindAssetPermissionPromptHandler } from "@/lib/cwi/asset-permission-prompt";
import type { CWIChannel } from "@/lib/cwi/channel";
import { CWIRelay } from "@/lib/cwi/relay";
import { CWI_WINDOW_MAX_PAYLOAD_BYTES } from "@/lib/cwi/types";
import { useWallet } from "@/providers/wallet-provider";
import { useWalletToolbox } from "@/providers/wallet-toolbox-provider";

/**
 * React hook for the CWI relay — runs in the wallet tab.
 *
 * Creates a single relay instance on mount and uses refs so it always
 * reads the latest wallet/status without needing to be re-created.
 * Permission callbacks are bound/unbound as permissionsManager changes.
 *
 * The connect window passes `openChannel` (stable) to serve only the bridge in
 * its own page, and `onBusyChange` (stable) to hear when the wallet is working.
 */
export function useCWIRelay(
	openChannel?: () => CWIChannel,
	onBusyChange?: (busy: boolean) => void,
): void {
	const toolbox = useWalletToolbox();
	const { chain } = toolbox;
	const { hasWallet, isWalletLocked } = useWallet();
	// The connect window locks in place. The toolbox lets go of its wallet a
	// little later, and one still opening shows up after the lock.
	const permissionsManager =
		openChannel && isWalletLocked ? null : toolbox.permissionsManager;
	const relayRef = useRef<CWIRelay | null>(null);

	// Refs so the relay always reads current state without re-creation
	const walletRef = useRef(permissionsManager);

	// Derive status from WPM availability; toolbox unlock state can lag
	// behind the base wallet provider lock flag during import/init.
	const status: "locked" | "unlocked" | "no-wallet" = permissionsManager
		? "unlocked"
		: hasWallet
			? "locked"
			: "no-wallet";
	const statusRef = useRef<"locked" | "unlocked" | "no-wallet">(status);

	useEffect(() => {
		walletRef.current = permissionsManager;
	}, [permissionsManager]);

	// Single relay instance — lives for the lifetime of the component
	useEffect(() => {
		const relay = new CWIRelay({
			getWallet: () => walletRef.current,
			getStatus: () => statusRef.current,
			walletHost: window.location.host,
			...(openChannel
				? {
						channel: openChannel(),
						maxPayloadBytes: CWI_WINDOW_MAX_PAYLOAD_BYTES,
						onBusyChange,
					}
				: {}),
		});
		relay.start();
		relay.sendStatus();
		relayRef.current = relay;

		return () => {
			relay.stop();
			if (relayRef.current === relay) {
				relayRef.current = null;
			}
		};
	}, [openChannel, onBusyChange]);

	useEffect(() => {
		const relay = relayRef.current;
		if (!relay) return;
		return bindAssetPermissionPromptHandler((request) =>
			relay.requestAssetPermission(request, chain),
		);
	}, [chain]);

	// Bind/unbind permission callbacks when permissionsManager changes
	useEffect(() => {
		if (!permissionsManager) return;

		const relay = relayRef.current;
		if (!relay) return;

		const handler: PermissionEventHandler = (request) => {
			relay.sendPermissionRequest(
				request.requestID,
				request.type,
				request.originator ?? "unknown",
				request,
			);
		};

		const events = [
			"onProtocolPermissionRequested",
			"onBasketAccessRequested",
			"onCertificateAccessRequested",
			"onSpendingAuthorizationRequested",
		] as const;

		const ids: number[] = [];
		for (const event of events) {
			ids.push(permissionsManager.bindCallback(event, handler));
		}

		const groupedHandler: GroupedPermissionEventHandler = (request) => {
			relay.sendGroupedPermissionRequest(
				request.requestID,
				request.originator,
				request.permissions,
			);
		};
		const groupedId = permissionsManager.bindCallback(
			"onGroupedPermissionRequested",
			groupedHandler,
		);

		const counterpartyHandler: CounterpartyPermissionEventHandler = (
			request,
		) => {
			relay.sendCounterpartyPermissionRequest(
				request.requestID,
				request.originator,
				request.counterparty,
				request.permissions,
			);
		};
		const counterpartyId = permissionsManager.bindCallback(
			"onCounterpartyPermissionRequested",
			counterpartyHandler,
		);

		return () => {
			// The wallet that was serving these requests is gone (locked).
			if (openChannel) relay.endForLock(permissionsManager);
			for (let i = 0; i < events.length; i++) {
				permissionsManager.unbindCallback(events[i], ids[i]);
			}
			permissionsManager.unbindCallback(
				"onGroupedPermissionRequested",
				groupedId,
			);
			permissionsManager.unbindCallback(
				"onCounterpartyPermissionRequested",
				counterpartyId,
			);
		};
	}, [permissionsManager, openChannel]);

	// A wallet locked while it was opening never had a manager to end calls for.
	// What was queued for it must not run after the next unlock.
	useEffect(() => {
		if (openChannel && isWalletLocked) relayRef.current?.endForLock(null);
	}, [openChannel, isWalletLocked]);

	// Broadcast status changes when wallet state changes
	useEffect(() => {
		statusRef.current = status;
		relayRef.current?.sendStatus();
	}, [status]);
}
