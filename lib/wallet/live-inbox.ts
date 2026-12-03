import {
	type LiveStatus,
	MessageBoxClient,
	type PeerMessage,
	STANDARD_PAYMENT_MESSAGEBOX,
} from "@bsv/message-box-client";
import type { WalletInterface } from "@bsv/sdk";
import { type Chain, endpointsOf } from "@/lib/chain-endpoints";
import { reportDiagnostic } from "@/lib/runtime-diagnostics";

/**
 * Live MessageBox listening. The server pushes a message to an authenticated
 * socket the moment it lands in one of this account's boxes. A push is only a
 * signal: the sync that already reads, internalizes and acknowledges the box
 * runs on it, so a payment is taken exactly as the sync takes it. A message
 * the server does not push (a paid send, a server without live delivery) still
 * comes in on the next sync.
 */

/** `syncCosignDeliveries`' default box. */
export const COSIGN_TOKEN_BOX = "cosign_token_inbox";

/** What a push asks the sync to run. */
export type LiveInboxTask = "payments" | "cosignDeliveries";

export interface LiveRoom {
	host: string;
	messageBox: string;
	task: LiveInboxTask;
}

/**
 * The rooms one account listens on: PeerPay and paymail on the own box, and
 * cosign token deliveries, which the sync reads there too. The further read
 * boxes are left to the sync: one socket per box we own is enough.
 */
export function liveRoomsOf(chain: Chain): LiveRoom[] {
	const { messagebox } = endpointsOf(chain);
	return [
		{
			host: messagebox,
			messageBox: STANDARD_PAYMENT_MESSAGEBOX,
			task: "payments",
		},
		{
			host: messagebox,
			messageBox: COSIGN_TOKEN_BOX,
			task: "cosignDeliveries",
		},
	];
}

export interface LiveArrival {
	room: LiveRoom;
	message: PeerMessage;
}

/** The part of `MessageBoxClient` the listener uses. */
export interface LiveClient {
	listenForLiveMessages(args: {
		messageBox: string;
		onMessage: (message: PeerMessage) => void;
		overrideHost?: string;
	}): Promise<void>;
	onLiveStatus(listener: (status: LiveStatus) => void): () => void;
	disconnectWebSocket(): Promise<void>;
}

export interface LiveInboxDeps {
	rooms: LiveRoom[];
	clientFor: (host: string) => LiveClient;
	onArrival: (arrival: LiveArrival) => void;
}

export interface LiveInbox {
	stop: () => Promise<void>;
}

function logLiveFailure(
	operation: string,
	detail: Record<string, unknown>,
	error: unknown,
): void {
	reportDiagnostic({
		category: "provider",
		code: "provider.failed",
		operation: `wallet.live-inbox.${operation}`,
		recoverable: true,
	});
	console.error(`[live-inbox] ${operation} failed`, { ...detail, error });
}

/**
 * Opens one socket per host and joins every room on it. The client reconnects
 * a dropped socket and rejoins its rooms by itself; a socket that closes for
 * good, or a room it can't join, is logged and left closed until the next
 * start (the next sign-in or page load). Never throws.
 */
export function startLiveInbox(deps: LiveInboxDeps): LiveInbox {
	const clients = new Map<string, LiveClient>();
	const unsubscribes: (() => void)[] = [];
	let stopped = false;

	for (const room of deps.rooms) {
		let client = clients.get(room.host);
		if (!client) {
			try {
				client = deps.clientFor(room.host);
			} catch (error) {
				logLiveFailure("client", { host: room.host }, error);
				continue;
			}
			clients.set(room.host, client);
			const host = room.host;
			let previous: LiveStatus["state"] | null = null;
			unsubscribes.push(
				client.onLiveStatus((status) => {
					if (stopped || status.state === previous) return;
					const before = previous;
					previous = status.state;
					// The client reports "closed" once before it first connects.
					if (before === null) return;
					if (status.state === "live") {
						console.info("[live-inbox] listening", { host });
					} else if (status.state === "closed" || before === "live") {
						console.warn("[live-inbox] connection lost", {
							host,
							state: status.state,
							reason: status.reason ?? null,
						});
					}
				}),
			);
		}
		const live = client;
		void live
			.listenForLiveMessages({
				messageBox: room.messageBox,
				overrideHost: room.host,
				onMessage: (message) => {
					if (stopped) return;
					try {
						deps.onArrival({ room, message });
					} catch (error) {
						logLiveFailure(
							"arrival",
							{ host: room.host, messageBox: room.messageBox },
							error,
						);
					}
				},
			})
			.catch((error: unknown) => {
				if (stopped) return;
				logLiveFailure(
					"listen",
					{ host: room.host, messageBox: room.messageBox },
					error,
				);
			});
	}

	return {
		async stop() {
			if (stopped) return;
			stopped = true;
			for (const unsubscribe of unsubscribes) unsubscribe();
			await Promise.all(
				[...clients].map(([host, client]) =>
					client.disconnectWebSocket().catch((error: unknown) => {
						logLiveFailure("disconnect", { host }, error);
					}),
				),
			);
		},
	};
}

const networkPresetOf = (chain: Chain) =>
	chain === "test" ? ("testnet" as const) : ("mainnet" as const);

/** The live listener for one account on the chain's own box. */
export function startAccountLiveInbox(
	wallet: WalletInterface,
	chain: Chain,
	onArrival: (arrival: LiveArrival) => void,
): LiveInbox {
	return startLiveInbox({
		rooms: liveRoomsOf(chain),
		clientFor: (host) =>
			new MessageBoxClient({
				walletClient: wallet,
				host,
				networkPreset: networkPresetOf(chain),
			}),
		onArrival,
	});
}
