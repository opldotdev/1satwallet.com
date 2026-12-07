/**
 * The landing page's live P2P trading floor: who is on it, and what a visitor
 * sees before they are. Nobody joins, appears or sees anyone until a wallet is
 * connected and unlocked; then the wallet signs its presence and the floor
 * shows the peers on the same network.
 */
import { GENERAL_FLOOR_CHANNEL, isFloorChannelName } from "@/lib/p2p-presence";
import { WALLET_CONNECTION_MODE_KEY } from "@/lib/wallet-chain";
import type { WalletConnectionStatus } from "@/lib/wallet-connection-status";

export type FloorState =
	/** This build has no live relay (no Convex URL). */
	| { kind: "unavailable" }
	/** The page is still loading the wallet it may already have. */
	| { kind: "checking" }
	/** No wallet connected: not on the floor, sees no one. */
	| { kind: "signed-out"; hasBuiltInWallet: boolean }
	/** A wallet is chosen but locked or waiting for approval. */
	| { kind: "locked" }
	/** The wallet is connecting or signing its presence. */
	| { kind: "joining" }
	| { kind: "live" }
	/** The user left the floor in this tab. */
	| { kind: "left" }
	| { kind: "error"; message: string };

export function landingFloorState(input: {
	convexConfigured: boolean;
	resolving: boolean;
	connectionStatus: WalletConnectionStatus;
	hasIdentity: boolean;
	hasBuiltInWallet: boolean;
	isBuiltInWalletLocked: boolean;
	left: boolean;
	announce: "pending" | "ok" | { error: string };
}): FloorState {
	if (!input.convexConfigured) return { kind: "unavailable" };
	if (input.connectionStatus === "authenticating") {
		return input.left ? { kind: "left" } : { kind: "joining" };
	}
	if (input.connectionStatus !== "ready" || !input.hasIdentity) {
		if (
			input.connectionStatus === "locked" ||
			input.connectionStatus === "authorization-required" ||
			(input.hasBuiltInWallet && input.isBuiltInWalletLocked)
		) {
			return { kind: "locked" };
		}
		if (input.resolving) return { kind: "checking" };
		return { kind: "signed-out", hasBuiltInWallet: input.hasBuiltInWallet };
	}
	if (input.left) return { kind: "left" };
	if (input.announce === "pending") return { kind: "joining" };
	if (input.announce === "ok") return { kind: "live" };
	return { kind: "error", message: input.announce.error };
}

/** A presence user id's network: "wallet:<chain>:<key>:<session>". */
export function presenceChain(userId: string): "main" | "test" | null {
	const [kind, chain] = userId.split(":");
	if (kind !== "wallet") return null;
	return chain === "main" || chain === "test" ? chain : null;
}

export interface FloorEntry<Identity> {
	userId: string;
	online: boolean;
	data?: unknown;
	identity?: Identity | null;
}

/**
 * The peers to show: online, signed in on the same network, not this tab, and
 * one entry per wallet (a wallet open in two tabs is one peer).
 */
export function floorPeers<Identity extends { identityKey: string }>(
	entries: readonly FloorEntry<Identity>[] | undefined,
	self: { userId: string; identityKey: string; chain: "main" | "test" },
): (FloorEntry<Identity> & { identity: Identity })[] {
	const seen = new Set<string>([self.identityKey]);
	const peers: (FloorEntry<Identity> & { identity: Identity })[] = [];
	for (const entry of entries ?? []) {
		if (!entry.online || entry.userId === self.userId) continue;
		if (presenceChain(entry.userId) !== self.chain) continue;
		const identity = entry.identity;
		if (!identity || seen.has(identity.identityKey)) continue;
		seen.add(identity.identityKey);
		peers.push({ ...entry, identity });
	}
	return peers;
}

export function floorCountLabel(peerCount: number): string {
	if (peerCount === 0) return "No one else here yet";
	return peerCount === 1 ? "1 peer here" : `${peerCount} peers here`;
}

/** Marks that the user left the floor in this tab; Rejoin clears it. */
export const FLOOR_LEFT_KEY = "1sat-floor-left";

type SessionFlags = Pick<Storage, "getItem" | "setItem" | "removeItem">;

function sessionFlags(): SessionFlags | null {
	try {
		return window.sessionStorage;
	} catch (error) {
		console.warn(
			"[p2p-floor] sessionStorage is not readable; Leave lasts until reload",
			error instanceof Error ? error.message : String(error),
		);
		return null;
	}
}

export function readFloorLeft(storage: SessionFlags | null = sessionFlags()) {
	try {
		return storage?.getItem(FLOOR_LEFT_KEY) === "1";
	} catch (error) {
		console.warn(
			"[p2p-floor] could not read the left-the-floor flag",
			error instanceof Error ? error.message : String(error),
		);
		return false;
	}
}

export function writeFloorLeft(
	left: boolean,
	storage: SessionFlags | null = sessionFlags(),
) {
	try {
		if (left) storage?.setItem(FLOOR_LEFT_KEY, "1");
		else storage?.removeItem(FLOOR_LEFT_KEY);
	} catch (error) {
		console.warn(
			"[p2p-floor] could not save the left-the-floor flag",
			error instanceof Error ? error.message : String(error),
		);
	}
}

/** Whether this device reconnects an external wallet on load. */
export function readSavedExternalWallet(): boolean {
	try {
		return localStorage.getItem(WALLET_CONNECTION_MODE_KEY) === "external";
	} catch (error) {
		console.warn(
			"[p2p-floor] localStorage is not readable; not waiting for a saved wallet",
			error instanceof Error ? error.message : String(error),
		);
		return false;
	}
}

/** The link parameter that names a channel and opens the floor in it. */
export const FLOOR_CHANNEL_PARAM = "floor";
/** The tab's channel, kept across reloads and page moves; Leave clears it. */
export const FLOOR_CHANNEL_KEY = "1sat-floor-channel";

/**
 * A typed channel name as the floor keeps it: lowercase, spaces and
 * underscores as hyphens. Returns null when it is not a valid name.
 */
export function normalizeFloorChannel(input: string): string | null {
	const name = input
		.toLowerCase()
		.replace(/^#/, "")
		.replace(/[\s_]+/g, "-")
		.replace(/^-+|-+$/g, "");
	if (name === GENERAL_FLOOR_CHANNEL) return name;
	return isFloorChannelName(name) ? name : null;
}

/** A hard-to-guess channel name, for a room only invited people find. */
export function randomFloorChannel(
	bytes: Uint8Array = crypto.getRandomValues(new Uint8Array(6)),
): string {
	const suffix = Array.from(bytes, (byte) =>
		byte.toString(16).padStart(2, "0"),
	).join("");
	return `room-${suffix}`;
}

/** The channel a link names, or null when it names none or an invalid one. */
export function floorChannelFromSearch(search: string): string | null {
	const value = new URLSearchParams(search).get(FLOOR_CHANNEL_PARAM);
	return value === null ? null : normalizeFloorChannel(value);
}

/**
 * The invite link: the site's home with only the channel, never the page it
 * was copied from (its query can name a pending request).
 */
export function floorChannelLink(origin: string, channel: string): string {
	const url = new URL("/", origin);
	url.searchParams.set(FLOOR_CHANNEL_PARAM, channel);
	return url.toString();
}

/** The same address without the channel parameter, or null when it has none. */
export function withoutFloorChannel(href: string): string | null {
	const url = new URL(href);
	if (!url.searchParams.has(FLOOR_CHANNEL_PARAM)) return null;
	url.searchParams.delete(FLOOR_CHANNEL_PARAM);
	return `${url.pathname}${url.search}${url.hash}`;
}

export function readFloorChannel(
	storage: SessionFlags | null = sessionFlags(),
): string {
	try {
		const saved = storage?.getItem(FLOOR_CHANNEL_KEY);
		return (saved && normalizeFloorChannel(saved)) || GENERAL_FLOOR_CHANNEL;
	} catch (error) {
		console.warn(
			"[p2p-floor] could not read the floor channel",
			error instanceof Error ? error.message : String(error),
		);
		return GENERAL_FLOOR_CHANNEL;
	}
}

export function writeFloorChannel(
	channel: string,
	storage: SessionFlags | null = sessionFlags(),
) {
	try {
		if (channel === GENERAL_FLOOR_CHANNEL)
			storage?.removeItem(FLOOR_CHANNEL_KEY);
		else storage?.setItem(FLOOR_CHANNEL_KEY, channel);
	} catch (error) {
		console.warn(
			"[p2p-floor] could not save the floor channel",
			error instanceof Error ? error.message : String(error),
		);
	}
}
