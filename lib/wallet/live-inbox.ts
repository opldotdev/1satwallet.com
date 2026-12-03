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

/** Opens one socket per host and retries subscriptions until the account stops. */
export function startLiveInbox(deps: LiveInboxDeps): LiveInbox {
	const timers = new Set<ReturnType<typeof setTimeout>>();
	const attempts = new Set<Promise<void>>();
	const failures = new Set<LiveRoom | string>();
	const close: (() => Promise<void>)[] = [];
	let stopped = false;
	let stopping: Promise<void> | undefined;

	function setFailed(key: LiveRoom | string, failed: boolean) {
		const wasFailed = failures.size > 0;
		if (failed) failures.add(key);
		else failures.delete(key);
		if (wasFailed !== failures.size > 0) {
			deps.onFailureChange?.(failures.size > 0);
		}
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

		let previous: LiveStatus["state"] | null = null;
		let unsettled = rooms.length;
		let needsCatchUp = false;
		const catchUp = () => {
			if (stopped || !needsCatchUp || previous !== "live" || unsettled > 0)
				return;
			needsCatchUp = false;
			try {
				deps.onConnect?.(rooms.map((room) => room.task));
			} catch (error) {
				logLiveFailure("catch-up", { host }, error);
			}
		};
		const unsubscribe = client.onLiveStatus((status) => {
			if (stopped || status.state === previous) return;
			const before = previous;
			previous = status.state;
			if (status.state === "live") {
				setFailed(host, false);
				needsCatchUp = true;
				catchUp();
			} else if (
				before !== null &&
				(status.state === "closed" || before === "live")
			) {
				if (status.state === "closed") setFailed(host, true);
				console.warn("[live-inbox] connection lost", {
					host,
					state: status.state,
					reason: status.reason ?? null,
				});
			}
		});
		close.push(async () => {
			unsubscribe();
			try {
				await client.disconnectWebSocket();
			} catch (error) {
				logLiveFailure("disconnect", { host }, error);
			}
		});

		for (const room of rooms) {
			const detail = { host, messageBox: room.messageBox };
			const onMessage = (message: PeerMessage) => {
				if (stopped) return;
				try {
					deps.onArrival({ room, message });
				} catch (error) {
					logLiveFailure("arrival", detail, error);
				}
			};
			const listen = (delay: number, initial: boolean) => {
				const attempt = (async () => {
					try {
						await client.listenForLiveMessages({
							messageBox: room.messageBox,
							overrideHost: host,
							onMessage,
						});
						if (stopped) return;
						if (failures.has(room)) needsCatchUp = true;
						setFailed(room, false);
					} catch (error) {
						logLiveFailure("listen", detail, error);
						if (stopped) return;
						setFailed(room, true);
						const timer = setTimeout(() => {
							timers.delete(timer);
							listen(Math.min(delay * 2, 30_000), false);
						}, delay);
						timers.add(timer);
					} finally {
						if (initial) unsettled -= 1;
						catchUp();
					}
				})();
				attempts.add(attempt);
				void attempt.then(() => attempts.delete(attempt));
			};
			listen(500, true);
		}
	}

	return {
		stop() {
			if (stopping) return stopping;
			stopped = true;
			for (const timer of timers) clearTimeout(timer);
			timers.clear();
			stopping = (async () => {
				// A subscription awaiting the wallet's identity can still open a socket.
				await Promise.all(attempts);
				await Promise.all(close.map((disconnect) => disconnect()));
			})();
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
