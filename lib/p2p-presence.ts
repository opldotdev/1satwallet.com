import { endpointsOf } from "./chain-endpoints";
import { HANDLE_NAME, shortIdentityKey } from "./display-name";
import type { SignedP2PCommand } from "./p2p-auth";
import { isIdentityKey, verifyP2PCommand } from "./p2p-auth";

/** The general channel's room: every wallet on the floor that picked no channel. */
export const PRESENCE_ROOM_ID = "landing";
export const PRESENCE_ANNOUNCEMENT_REFRESH_MS = 60_000;

/** The general channel's name, as the floor shows it and as a link carries it. */
export const GENERAL_FLOOR_CHANNEL = "general";
/** A named channel: 3 to 32 lowercase letters, digits and inner hyphens. */
const FLOOR_CHANNEL_NAME = /^[a-z0-9](?:[a-z0-9-]{1,30})[a-z0-9]$/;
const CHANNEL_ROOM_PREFIX = "channel:";

export function isFloorChannelName(name: string): boolean {
	return FLOOR_CHANNEL_NAME.test(name) && !name.includes("--");
}

/** A channel's presence room. General keeps the floor's original room. */
export function floorChannelRoomId(channel: string): string {
	if (channel === GENERAL_FLOOR_CHANNEL) return PRESENCE_ROOM_ID;
	if (!isFloorChannelName(channel)) {
		throw new Error("Invalid trading floor channel");
	}
	return `${CHANNEL_ROOM_PREFIX}${channel}`;
}

/** Whether a room id is the general room or a valid channel's room. */
export function isFloorRoomId(roomId: string): boolean {
	if (roomId === PRESENCE_ROOM_ID) return true;
	if (!roomId.startsWith(CHANNEL_ROOM_PREFIX)) return false;
	const name = roomId.slice(CHANNEL_ROOM_PREFIX.length);
	return name !== GENERAL_FLOOR_CHANNEL && isFloorChannelName(name);
}

const UUID =
	/^[0-9a-f]{8}-[0-9a-f]{4}-[1-8][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/;
const PUBLIC_PROFILE_SOURCES: readonly unknown[] = [
	"bap",
	"certificate",
	"profile",
];
const PUBLIC_OUTPOINT = /^[0-9a-f]{64}_[0-9]+$/;

export type PresenceChain = "main" | "test";
export type PublicProfileSource = "bap" | "certificate" | "profile";

export interface PublicProfileClaim {
	displayName?: string;
	avatarUrl?: string;
	source: PublicProfileSource;
	sourceReference?: string;
}

export interface PresenceAnnouncementPayload {
	chain: PresenceChain;
	sessionId: string;
	userId: string;
	/**
	 * The floor room this session joins: general's or a named channel's.
	 * Signed, so no one else can place the wallet in a room it didn't pick.
	 * Announcements from before channels carry none and mean general.
	 */
	roomId?: string;
	publicProfile?: PublicProfileClaim;
	/**
	 * The wallet's BRC-169 handle (`name@domain`), as the wallet claims it.
	 * Readers resolve it and show it only when it resolves to the signer.
	 */
	handle?: string;
}

export interface AuthenticatedPresenceAnnouncement {
	identityKey: string;
	nonce: string;
	issuedAt: number;
	expiresAt: number;
	payload: PresenceAnnouncementPayload;
}

export interface PublicPresenceIdentity {
	userId: string;
	identityKey: string;
	chain: PresenceChain;
	label: string;
	verification: "wallet-signature";
	expiresAt: number;
	profile?: PublicProfileClaim & { verification: "unverified" };
	/** Claimed, not checked here: see PresenceAnnouncementPayload.handle. */
	handle?: string;
}

export interface StoredPresenceAnnouncement {
	/** The room the wallet signed for; absent means general. */
	roomId?: string;
	identityKey: string;
	chain: PresenceChain;
	sessionId: string;
	expiresAt: number;
}

function object(value: unknown, message: string): Record<string, unknown> {
	if (!value || typeof value !== "object" || Array.isArray(value)) {
		throw new Error(message);
	}
	return value as Record<string, unknown>;
}

function exactKeys(
	value: Record<string, unknown>,
	allowed: readonly string[],
	message: string,
) {
	if (Object.keys(value).some((key) => !allowed.includes(key))) {
		throw new Error(message);
	}
}

function boundedText(value: unknown, limit: number, field: string): string {
	if (
		typeof value !== "string" ||
		value.length === 0 ||
		value.length > limit ||
		value.trim() !== value ||
		Array.from(value).some((character) => {
			const codePoint = character.codePointAt(0) ?? 0;
			return codePoint < 32 || codePoint === 127;
		})
	) {
		throw new Error(`Invalid ${field}`);
	}
	return value;
}

export function safeHttpsUrl(value: unknown, field: string): string {
	const text = boundedText(value, 512, field);
	let url: URL;
	try {
		url = new URL(text);
	} catch {
		throw new Error(`Invalid ${field}`);
	}
	if (url.protocol !== "https:" || url.username || url.password) {
		throw new Error(`Invalid ${field}`);
	}
	// Presence is public. Remove query/fragment material that can carry bearer
	// tokens, tracking IDs, or other data that should not enter Convex.
	url.search = "";
	url.hash = "";
	return url.toString();
}

function safeSourceReference(value: unknown): string {
	const text = boundedText(value, 256, "sourceReference");
	if (PUBLIC_OUTPOINT.test(text.toLowerCase())) return text.toLowerCase();
	return safeHttpsUrl(text, "sourceReference");
}

function parsePublicProfile(value: unknown): PublicProfileClaim {
	const profile = object(value, "Invalid public profile claim");
	exactKeys(
		profile,
		["displayName", "avatarUrl", "source", "sourceReference"],
		"Invalid public profile claim",
	);
	if (!PUBLIC_PROFILE_SOURCES.includes(profile.source)) {
		throw new Error("Invalid public profile source");
	}
	const result: PublicProfileClaim = {
		source: profile.source as PublicProfileSource,
	};
	if (profile.displayName !== undefined) {
		result.displayName = boundedText(profile.displayName, 64, "displayName");
	}
	if (profile.avatarUrl !== undefined) {
		result.avatarUrl = safeHttpsUrl(profile.avatarUrl, "avatarUrl");
	}
	if (profile.sourceReference !== undefined) {
		result.sourceReference = safeSourceReference(profile.sourceReference);
	}
	return result;
}

export function truncatePresenceIdentity(identityKey: string): string {
	return shortIdentityKey(identityKey);
}

/** A handle claim: `name@domain` at the chain's own handle domain only. */
function parseHandleClaim(value: unknown, chain: PresenceChain): string {
	const handle = boundedText(value, 128, "handle");
	if (
		!HANDLE_NAME.test(handle) ||
		handle.slice(handle.indexOf("@") + 1) !== endpointsOf(chain).handleDomain
	) {
		throw new Error("Invalid handle");
	}
	return handle;
}

export function getWalletPresenceUserId(
	identityKey: string,
	chain: PresenceChain,
	sessionId: string,
): string {
	const canonicalIdentity = identityKey.toLowerCase();
	const canonicalSession = sessionId.toLowerCase();
	if (!isIdentityKey(canonicalIdentity) || !UUID.test(canonicalSession)) {
		throw new Error("Invalid wallet presence identity");
	}
	return `wallet:${chain}:${canonicalIdentity}:${canonicalSession}`;
}

export function parseWalletPresenceUserId(userId: string): {
	chain: PresenceChain;
	identityKey: string;
	sessionId: string;
} | null {
	const [kind, chain, identityKey, sessionId, extra] = userId.split(":");
	if (
		kind !== "wallet" ||
		extra !== undefined ||
		(chain !== "main" && chain !== "test") ||
		!isIdentityKey(identityKey) ||
		!sessionId ||
		!UUID.test(sessionId)
	) {
		return null;
	}
	return { chain, identityKey, sessionId };
}

/** Whether a stored announcement was signed for this floor room. */
export function isAnnouncedForRoom(
	announcement: Pick<StoredPresenceAnnouncement, "roomId"> | null,
	roomId: string,
): boolean {
	return Boolean(
		announcement && (announcement.roomId ?? PRESENCE_ROOM_ID) === roomId,
	);
}

export function isActiveWalletPresence(
	userId: string,
	announcement: StoredPresenceAnnouncement | null,
	now = Date.now(),
): boolean {
	const parsed = parseWalletPresenceUserId(userId);
	return Boolean(
		announcement &&
			parsed &&
			announcement.expiresAt > now &&
			announcement.identityKey === parsed.identityKey &&
			announcement.chain === parsed.chain &&
			announcement.sessionId === parsed.sessionId,
	);
}

export function parsePresenceAnnouncementPayload(
	value: unknown,
	identityKey: string,
): PresenceAnnouncementPayload {
	const payload = object(value, "Invalid presence announcement");
	exactKeys(
		payload,
		["chain", "sessionId", "userId", "roomId", "publicProfile", "handle"],
		"Invalid presence announcement",
	);
	if (payload.chain !== "main" && payload.chain !== "test") {
		throw new Error("Invalid presence chain");
	}
	const sessionId = boundedText(
		payload.sessionId,
		64,
		"presence session",
	).toLowerCase();
	if (!UUID.test(sessionId)) throw new Error("Invalid presence session");
	const userId = boundedText(payload.userId, 256, "presence user ID");
	const expectedUserId = getWalletPresenceUserId(
		identityKey,
		payload.chain,
		sessionId,
	);
	if (userId !== expectedUserId) {
		throw new Error("Presence identity does not match the command signer");
	}
	if (
		payload.roomId !== undefined &&
		(typeof payload.roomId !== "string" || !isFloorRoomId(payload.roomId))
	) {
		throw new Error("Invalid trading floor channel");
	}
	return {
		chain: payload.chain,
		sessionId,
		userId,
		...(payload.roomId === undefined ? {} : { roomId: payload.roomId }),
		...(payload.publicProfile === undefined
			? {}
			: { publicProfile: parsePublicProfile(payload.publicProfile) }),
		...(payload.handle === undefined
			? {}
			: { handle: parseHandleClaim(payload.handle, payload.chain) }),
	};
}

export async function authenticatePresenceAnnouncement(
	signed: SignedP2PCommand,
	consumeNonce: (
		announcement: AuthenticatedPresenceAnnouncement,
	) => Promise<boolean>,
	now = Date.now(),
): Promise<AuthenticatedPresenceAnnouncement> {
	const command = verifyP2PCommand(signed, "presence.announce", now);
	const announcement: AuthenticatedPresenceAnnouncement = {
		identityKey: command.identityKey,
		nonce: command.nonce,
		issuedAt: command.issuedAt,
		expiresAt: command.expiresAt,
		payload: parsePresenceAnnouncementPayload(
			command.payload,
			command.identityKey,
		),
	};
	if (!(await consumeNonce(announcement))) {
		throw new Error("Presence announcement was already used");
	}
	return announcement;
}

export function publicPresenceIdentity(
	announcement: AuthenticatedPresenceAnnouncement,
): PublicPresenceIdentity {
	return {
		userId: announcement.payload.userId,
		identityKey: announcement.identityKey,
		chain: announcement.payload.chain,
		label: truncatePresenceIdentity(announcement.identityKey),
		verification: "wallet-signature",
		expiresAt: announcement.expiresAt,
		...(announcement.payload.publicProfile
			? {
					profile: {
						...announcement.payload.publicProfile,
						verification: "unverified" as const,
					},
				}
			: {}),
		...(announcement.payload.handle
			? { handle: announcement.payload.handle }
			: {}),
	};
}
