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
	init(): Promise<void>;
	getIdentityKey(): Promise<string>;
	/** Authenticated application events on the current socket in 2.8.0. */
	readonly testSocket?: {
		on(
			event: "joinedRoom" | "joinFailed",
			listener: (data?: { roomId?: unknown; code?: unknown }) => void,
		): unknown;
	};
	listenForLiveMessages(args: {
		messageBox: string;
		onMessage: (message: PeerMessage) => void;
		overrideHost?: string;
	}): Promise<void>;
	onLiveStatus(listener: (status: LiveStatus) => void): () => void;
	disconnectWebSocket(): Promise<void>;
}

interface LiveInboxEvents {
	onArrival: (arrival: LiveArrival) => void;
	onConnect?: (tasks: LiveInboxTask[]) => void;
	onFailureChange?: (failed: boolean) => void;
}

export interface LiveInboxDeps extends LiveInboxEvents {
	rooms: LiveRoom[];
	clientFor: (host: string) => LiveClient;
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

/** Opens one socket per host and retries terminal failures until teardown. */
export function startLiveInbox(deps: LiveInboxDeps): LiveInbox {
	const failures = new Set<LiveRoom | string>();
	const close: (() => Promise<void>)[] = [];
	let stopped = false;
	let stopping: Promise<void> | undefined;

	function setFailed(key: LiveRoom | string, failed: boolean) {
		const hadFailure = failures.size > 0;
		if (failed) failures.add(key);
		else failures.delete(key);
		const hasFailure = failures.size > 0;
		if (hadFailure !== hasFailure) deps.onFailureChange?.(hasFailure);
	}

	for (const host of new Set(deps.rooms.map((room) => room.host))) {
		const rooms = deps.rooms.filter((room) => room.host === host);
		let client: LiveClient;
		try {
			client = deps.clientFor(host);
		} catch (error) {
			logLiveFailure("client", { host }, error);
			setFailed(host, true);
			continue;
		}

		let identityKey: string | undefined;
		let previous: LiveStatus["state"] | undefined;
		let socket: LiveClient["testSocket"];
		let timer: ReturnType<typeof setTimeout> | undefined;
		let delay = 500;
		let resetting = false;
		const confirmed = new Set<LiveRoom>();
		const subscriptions = rooms.map((room) => ({
			messageBox: room.messageBox,
			overrideHost: host,
			onMessage(message: PeerMessage) {
				if (stopped) return;
				try {
					deps.onArrival({ room, message });
				} catch (error) {
					logLiveFailure(
						"arrival",
						{ host, messageBox: room.messageBox },
						error,
					);
				}
			},
		}));

		function retry() {
			if (stopped || timer !== undefined) return;
			timer = setTimeout(() => {
				timer = undefined;
				void listen(true);
			}, delay);
			delay = Math.min(delay * 2, 30_000);
		}

		async function listen(reconnect = false) {
			try {
				if (identityKey === undefined) {
					// init only fetches identity. Never hand a pending lookup to
					// initializeConnection, which would open a socket after stop.
					await client.init();
					if (stopped) return;
					identityKey = await client.getIdentityKey();
				} else if (reconnect) {
					resetting = true;
					try {
						await client.disconnectWebSocket();
					} finally {
						resetting = false;
					}
				}
				if (stopped) return;
				await Promise.all(
					subscriptions.map(async (subscription) => {
						try {
							await client.listenForLiveMessages(subscription);
						} catch (error) {
							if (
								(stopped || resetting) &&
								error instanceof Error &&
								error.message === "[MB CLIENT ERROR] WebSocket disconnected"
							)
								return;
							logLiveFailure(
								"listen",
								{ host, messageBox: subscription.messageBox },
								error,
							);
							if (!stopped && !resetting) {
								setFailed(host, true);
								retry();
							}
						}
					}),
				);
			} catch (error) {
				logLiveFailure("connect", { host }, error);
				if (!stopped) {
					setFailed(host, true);
					retry();
				}
			}
		}

		const unsubscribe = client.onLiveStatus((status) => {
			if (stopped || resetting) return;
			const before = previous;
			previous = status.state;
			if (status.state !== "live") confirmed.clear();
			if (status.state === "closed" && before !== undefined) {
				logLiveFailure(
					"connection",
					{ host },
					status.reason ?? "Socket closed",
				);
				setFailed(host, true);
				retry();
			} else if (status.state === "reconnecting" && before === "live") {
				console.warn("[live-inbox] connection lost", {
					host,
					reason: status.reason,
				});
			}

			// 2.8.0 reports requested rooms as joined and may emit no status
			// change on confirmation. Observe the authenticated server replies.
			const transport = client.testSocket;
			if (!transport || transport === socket) return;
			socket = transport;
			const getRoom = (data: { roomId?: unknown } | undefined) =>
				rooms.find(
					(room) => data?.roomId === `${identityKey}-${room.messageBox}`,
				);
			transport.on("joinedRoom", (data) => {
				if (stopped || previous !== "live" || client.testSocket !== transport)
					return;
				const room = getRoom(data);
				if (!room || confirmed.has(room)) return;
				confirmed.add(room);
				setFailed(room, false);
				if (confirmed.size === rooms.length) {
					setFailed(host, false);
					clearTimeout(timer);
					timer = undefined;
					delay = 500;
				}
				try {
					deps.onConnect?.([room.task]);
				} catch (error) {
					logLiveFailure(
						"catch-up",
						{ host, messageBox: room.messageBox },
						error,
					);
				}
			});
			transport.on("joinFailed", (data) => {
				if (stopped || previous !== "live" || client.testSocket !== transport)
					return;
				const room = getRoom(data);
				if (!room) return;
				confirmed.delete(room);
				setFailed(room, true);
				logLiveFailure(
					"join",
					{ host, messageBox: room.messageBox },
					data?.code ?? "Room refused",
				);
			});
		});

		close.push(async () => {
			clearTimeout(timer);
			unsubscribe();
			if (identityKey === undefined) return;
			try {
				await client.disconnectWebSocket();
			} catch (error) {
				logLiveFailure("disconnect", { host }, error);
			}
		});
		void listen();
	}

	return {
		stop() {
			if (stopping) return stopping;
			stopped = true;
			stopping = Promise.all(close.map((disconnect) => disconnect())).then(
				() => undefined,
			);
			return stopping;
		},
	};
}

const networkPresetOf = (chain: Chain) =>
	chain === "test" ? ("testnet" as const) : ("mainnet" as const);

/** The live listener for one account on the chain's own box. */
export function startAccountLiveInbox(
	wallet: WalletInterface,
	chain: Chain,
	events: LiveInboxEvents,
): LiveInbox {
	return startLiveInbox({
		rooms: liveRoomsOf(chain),
		clientFor: (host) =>
			new MessageBoxClient({
				walletClient: wallet,
				host,
				networkPreset: networkPresetOf(chain),
			}),
		...events,
	});
}
