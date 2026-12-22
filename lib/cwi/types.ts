import type { PromptRequest } from "@1sat/permission-module";
import WalletWireCalls, {
	type CallType,
} from "@bsv/sdk/wallet/substrates/WalletWireCalls";
import type {
	CounterpartyPermissions,
	GroupedPermissions,
} from "@bsv/wallet-toolbox-client";

/**
 * XDM (Cross-Document Messaging) types matching @bsv/sdk's XDMSubstrate protocol.
 *
 * Request:  dApp → iframe (isInvocation: true)
 * Response: iframe → dApp (isInvocation: false)
 */

export interface CWIRequest {
	type: "CWI";
	isInvocation: true;
	id: string;
	call: string;
	args: unknown;
}

interface CWIResponseBase {
	type: "CWI";
	isInvocation: false;
	id: string;
}

export interface CWIErrorFields {
	description: string;
	code: number;
	stack?: string;
}

export type CWIResult =
	| {
			status: "success";
			result?: unknown;
			description?: never;
			code?: never;
			stack?: never;
			outcomeUnknown?: never;
	  }
	| ({
			status: "error";
			result?: never;
			/** The call was cut off: it may still have gone through. */
			outcomeUnknown?: boolean;
	  } & CWIErrorFields);

export type CWIResponse = CWIResponseBase & CWIResult;

/** Canonical BRC-100 method registry exported by the installed SDK. */
export const CWI_STANDARD_METHODS = Object.freeze(
	Object.keys(WalletWireCalls).filter(
		(call): call is CallType =>
			typeof WalletWireCalls[call as keyof typeof WalletWireCalls] === "number",
	),
);

export const isCWIStandardMethod = (call: string): call is CallType =>
	typeof WalletWireCalls[call as keyof typeof WalletWireCalls] === "number";

const isObjectRecord = (value: unknown): value is Record<string, unknown> =>
	typeof value === "object" && value !== null;

/** Convert an unknown thrown value to the stable BRC-100 wire error shape. */
export const toCWIErrorFields = (
	error: unknown,
	includeStack: boolean,
): CWIErrorFields => {
	const record = isObjectRecord(error) ? error : undefined;
	const rawCode = record?.code;
	const code =
		typeof rawCode === "number" && Number.isSafeInteger(rawCode) ? rawCode : 1;
	const rawDescription = record?.description ?? record?.message;
	const description =
		typeof rawDescription === "string"
			? rawDescription
			: error instanceof Error
				? error.message
				: String(error);
	const stack = record?.stack;

	return {
		description,
		code,
		...(includeStack && typeof stack === "string" && stack.length > 0
			? { stack }
			: {}),
	};
};

/** The wallet's own window, which unlocks and runs the wallet for one app. */
export const CONNECT_WINDOW_PATH = "/wallet/cwi/window";

export const CWI_CHANNEL_NAME = "1sat-cwi";
export const CWI_CHANNEL_VERSION = 3 as const;
export const CWI_MAX_PAYLOAD_BYTES = 1024 * 1024;
/**
 * The connect window's limit, for one request and for all open requests
 * together. Its messages stay inside one page instead of being copied to every
 * wallet tab. By `isWithinCWIPayloadLimit`'s count it is about 5.5 MB of script
 * sent as hex, or 4 MB of bytes sent as a number array. A 4 MB picture is the
 * largest that went through on an iPhone: the wallet needed 0.7 GB for it, and
 * the storage server refused 6 MB. See docs/cwi-window.md before raising it.
 */
export const CWI_WINDOW_MAX_PAYLOAD_BYTES = 32 * 1024 * 1024;
export const CWI_MAX_PENDING_PER_SESSION = 8;
export const CWI_MAX_PENDING_GLOBAL = 32;
export const CWI_MAX_REQUEST_IDS_PER_SESSION = 4096;

export type CWIHandshakeReason =
	| "channel_unavailable"
	| "wallet_tab_unreachable"
	| "wallet_locked";

export type CWIWalletStatus = "locked" | "unlocked" | "no-wallet";

export interface CWIChannelBaseMessage {
	type: string;
	version: typeof CWI_CHANNEL_VERSION;
	sessionId: string;
	sessionToken: string;
	browserOrigin: string;
	originator: string;
}

export interface CWISessionEnvelope extends CWIChannelBaseMessage {
	leaderId: string;
}

export interface CWIChannelSessionOpenMessage extends CWIChannelBaseMessage {
	type: "cwi-session-open";
}

export interface CWIChannelSessionAcceptMessage extends CWISessionEnvelope {
	type: "cwi-session-accept";
}

export interface CWIChannelSessionCloseMessage extends CWISessionEnvelope {
	type: "cwi-session-close";
}

export interface CWIChannelLeaderLostMessage extends CWISessionEnvelope {
	type: "cwi-leader-lost";
}

export interface CWIChannelRequestMessage extends CWISessionEnvelope {
	type: "cwi-request";
	id: string;
	call: string;
	args?: unknown;
}

export interface CWIChannelGrantPermissionMessage extends CWISessionEnvelope {
	type: "cwi-permission-grant";
	requestID: string;
	grant?: CWIIndividualGrant;
}

export interface CWIChannelDenyPermissionMessage extends CWISessionEnvelope {
	type: "cwi-permission-deny";
	requestID: string;
}

export interface CWIChannelStatusRequestMessage extends CWISessionEnvelope {
	type: "cwi-status-request";
}

export interface CWIChannelStatusMessage extends CWISessionEnvelope {
	type: "cwi-status";
	status: CWIWalletStatus;
}

export interface CWIChannelPermissionRequestMessage extends CWISessionEnvelope {
	type: "cwi-permission-request";
	requestID: string;
	permissionType: string;
	details: unknown;
}

export interface CWIIndividualGrant {
	ephemeral: boolean;
	amount?: number;
	expiry?: number;
}

export interface CWIChannelGroupedPermissionRequestMessage
	extends CWISessionEnvelope {
	type: "cwi-grouped-permission-request";
	requestID: string;
	permissions: GroupedPermissions;
}

export interface CWIChannelGrantGroupedPermissionMessage
	extends CWISessionEnvelope {
	type: "cwi-grouped-permission-grant";
	requestID: string;
	granted: Partial<GroupedPermissions>;
	expiry?: number;
}

export interface CWIChannelDenyGroupedPermissionMessage
	extends CWISessionEnvelope {
	type: "cwi-grouped-permission-deny";
	requestID: string;
}

export interface CWIChannelCounterpartyPermissionRequestMessage
	extends CWISessionEnvelope {
	type: "cwi-counterparty-permission-request";
	requestID: string;
	counterparty: string;
	permissions: CounterpartyPermissions;
}

export interface CWIChannelAssetPermissionRequestMessage
	extends CWISessionEnvelope {
	type: "cwi-asset-permission-request";
	requestID: string;
	chain: "main" | "test";
	request: PromptRequest;
}

export interface CWIChannelAssetPermissionResponseMessage
	extends CWISessionEnvelope {
	type: "cwi-asset-permission-response";
	requestID: string;
	approved: boolean;
}

export interface CWIChannelGrantCounterpartyPermissionMessage
	extends CWISessionEnvelope {
	type: "cwi-counterparty-permission-grant";
	requestID: string;
	granted: Partial<CounterpartyPermissions>;
	expiry?: number;
}

export interface CWIChannelDenyCounterpartyPermissionMessage
	extends CWISessionEnvelope {
	type: "cwi-counterparty-permission-deny";
	requestID: string;
}

interface CWIChannelResponseBase extends CWISessionEnvelope {
	type: "cwi-response";
	id: string;
}

export type CWIChannelResponseMessage = CWIChannelResponseBase & CWIResult;

const isBoundedString = (value: unknown, max: number): value is string =>
	typeof value === "string" && value.length > 0 && value.length <= max;

export const isSessionBaseMessage = (
	message: unknown,
): message is CWIChannelBaseMessage =>
	isObjectRecord(message) &&
	message.version === CWI_CHANNEL_VERSION &&
	isBoundedString(message.type, 64) &&
	isBoundedString(message.sessionId, 128) &&
	isBoundedString(message.sessionToken, 256) &&
	isBoundedString(message.browserOrigin, 2048) &&
	isBoundedString(message.originator, 253);

export const isSessionEnvelope = (
	message: unknown,
): message is CWISessionEnvelope =>
	isSessionBaseMessage(message) &&
	isObjectRecord(message) &&
	isBoundedString(message.leaderId, 128);

export const createSessionBase = (session: {
	sessionId: string;
	sessionToken: string;
	browserOrigin: string;
	originator: string;
}) => ({ version: CWI_CHANNEL_VERSION, ...session });

export const createSessionEnvelope = (session: {
	sessionId: string;
	sessionToken: string;
	browserOrigin: string;
	originator: string;
	leaderId: string;
}) => ({ version: CWI_CHANNEL_VERSION, ...session });

/** BRC-100 receives a canonical host; postMessage retains the full origin. */
export const parseBrowserOrigin = (
	value: string,
): { browserOrigin: string; originator: string } | null => {
	try {
		const url = new URL(value);
		const host = url.hostname.toLowerCase().replace(/\.$/, "");
		const isLocal =
			host === "localhost" || host === "127.0.0.1" || host === "[::1]";
		if (url.protocol !== "https:" && !(url.protocol === "http:" && isLocal)) {
			return null;
		}
		if (!host || host.length > 253 || url.origin === "null") return null;
		return { browserOrigin: url.origin, originator: host };
	} catch {
		return null;
	}
};

/**
 * The originator a redirect request runs as: the app's hostname, the same
 * form the relay passes. Null when `origin` is not a valid app origin, or when
 * it is on the wallet's own hostname (any port): the toolbox scopes
 * originators to the hostname, so such an origin would act as the wallet.
 * `walletHost` is the wallet's host, e.g. `request.nextUrl.host`.
 */
export const redirectOriginator = (
	origin: string,
	walletHost: string,
): string | null => {
	const identity = parseBrowserOrigin(origin);
	if (!identity || isWalletOriginator(identity.originator, walletHost))
		return null;
	return identity.originator;
};

/**
 * Whether an app originator (a hostname) is the wallet's own hostname. The
 * toolbox scopes originators to the hostname, and the wallet's admin is its
 * host, so such an origin on any port would act as the wallet itself. Relay,
 * bridge and redirect sessions all refuse it.
 */
export const isWalletOriginator = (
	originator: string,
	walletHost: string,
): boolean =>
	originator === parseBrowserOrigin(`https://${walletHost}`)?.originator;

/** Conservative structured-clone size guard; stops once the limit is crossed. */
export const isWithinCWIPayloadLimit = (
	value: unknown,
	limit = CWI_MAX_PAYLOAD_BYTES,
): boolean => cwiPayloadSize(value, limit) <= limit;

/**
 * The guard's count for `value`; only a lower bound once it passes `limit`. A
 * value that appears twice counts twice, as it does once written out. One that
 * contains itself, or is nested too deeply to walk, is over any limit.
 */
export const cwiPayloadSize = (value: unknown, limit: number): number => {
	let size = 0;
	const within = new Set<object>();
	const visit = (item: unknown): void => {
		if (size > limit) return;
		if (typeof item === "string") size += item.length * 3;
		else if (typeof item === "number") size += 8;
		else if (typeof item === "bigint") size += item.toString().length;
		else if (typeof item === "boolean") size += 4;
		else if (item instanceof ArrayBuffer) size += item.byteLength;
		else if (ArrayBuffer.isView(item)) size += item.byteLength;
		else if (typeof Blob !== "undefined" && item instanceof Blob)
			size += item.size;
		else if (typeof item === "object" && item !== null) {
			if (within.has(item)) {
				size = Number.POSITIVE_INFINITY;
				return;
			}
			within.add(item);
			visitChildren(item);
			within.delete(item);
		}
	};
	// Every entry counts for something, so that no container is free however
	// often it is repeated.
	const visitChildren = (item: object): void => {
		if (item instanceof Map) {
			for (const [key, child] of item) {
				size += 8;
				visit(key);
				visit(child);
				if (size > limit) return;
			}
		} else if (item instanceof Set) {
			for (const child of item) {
				size += 8;
				visit(child);
				if (size > limit) return;
			}
		} else if (Array.isArray(item)) {
			// By index: bytes arrive as number arrays, and listing the entries of
			// a large one takes many times its own memory.
			for (let i = 0; i < item.length && size <= limit; i += 1) {
				size += 8;
				if (typeof item[i] !== "number") visit(item[i]);
			}
		} else {
			for (const [key, child] of Object.entries(item)) {
				size += key.length * 3;
				visit(child);
			}
		}
	};
	try {
		visit(value);
	} catch (error) {
		if (!(error instanceof RangeError)) throw error;
		return Number.POSITIVE_INFINITY;
	}
	return size;
};
