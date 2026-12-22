import type { PromptRequest } from "@1sat/permission-module";
import type {
	CounterpartyPermissions,
	GroupedPermissions,
} from "@bsv/wallet-toolbox-client";
import { clipForLog, reportDiagnostic } from "../runtime-diagnostics";
import type { CWIChannel } from "./channel";
import {
	CONNECT_WINDOW_PATH,
	CWI_CHANNEL_NAME,
	CWI_MAX_PAYLOAD_BYTES,
	CWI_MAX_PENDING_PER_SESSION,
	CWI_MAX_REQUEST_IDS_PER_SESSION,
	CWI_WINDOW_MAX_PAYLOAD_BYTES,
	type CWIChannelAssetPermissionRequestMessage,
	type CWIChannelBaseMessage,
	type CWIChannelCounterpartyPermissionRequestMessage,
	type CWIChannelGroupedPermissionRequestMessage,
	type CWIChannelPermissionRequestMessage,
	type CWIChannelRequestMessage,
	type CWIChannelResponseMessage,
	type CWIChannelSessionAcceptMessage,
	type CWIChannelStatusMessage,
	type CWIHandshakeReason,
	type CWIIndividualGrant,
	type CWIRequest,
	type CWIResponse,
	type CWIWalletStatus,
	createSessionBase,
	createSessionEnvelope,
	isCWIStandardMethod,
	isSessionBaseMessage,
	isSessionEnvelope,
	isWalletOriginator,
	isWithinCWIPayloadLimit,
	parseBrowserOrigin,
} from "./types";

export type WalletStatus = "checking" | "locked" | "unlocked" | "no-wallet";

interface HandshakePolicy {
	maxAttempts: number;
	baseDelayMs: number;
	maxDelayMs: number;
}

const DESKTOP_HANDSHAKE_POLICY: HandshakePolicy = {
	maxAttempts: 4,
	baseDelayMs: 350,
	maxDelayMs: 2_500,
};
const MOBILE_HANDSHAKE_POLICY: HandshakePolicy = {
	maxAttempts: 3,
	baseDelayMs: 220,
	maxDelayMs: 1_000,
};
const SESSION_REFRESH_MS = 4_000;
const LEADER_LEASE_MS = 10_000;

type HandshakeState = "idle" | "probing" | "connected" | "fallback-required";

/** The wallet's own site is the admin; it never connects as an app. */
const WALLET_SITE_REFUSED = "The wallet's own site cannot connect as an app.";

/** An app's identity from its origin: null when invalid or the wallet's own. */
const appIdentity = (origin: string) => {
	const identity = parseBrowserOrigin(origin);
	return identity &&
		!isWalletOriginator(identity.originator, window.location.host)
		? identity
		: null;
};

export const getCWIClient = (): {
	window: WindowProxy;
	identity: ReturnType<typeof parseBrowserOrigin>;
} | null => {
	if (typeof window === "undefined") return null;
	const embedded = window.parent !== window;
	const clientWindow = embedded ? window.parent : window.opener;
	if (!clientWindow) return null;
	const declaredOrigin =
		typeof document === "undefined"
			? null
			: embedded
				? document.referrer
				: new URLSearchParams(window.location?.search ?? "").get("origin") ||
					document.referrer;
	return {
		window: clientWindow,
		identity: declaredOrigin ? appIdentity(declaredOrigin) : null,
	};
};

/** That window for the app that opened this one. */
export const connectWindowHref = (): string => {
	const origin = getCWIClient()?.identity?.browserOrigin;
	return origin
		? `${CONNECT_WINDOW_PATH}?origin=${encodeURIComponent(origin)}`
		: CONNECT_WINDOW_PATH;
};

const isObjectRecord = (value: unknown): value is Record<string, unknown> =>
	typeof value === "object" && value !== null;

const randomCapability = (): string => {
	const bytes = new Uint8Array(32);
	globalThis.crypto.getRandomValues(bytes);
	return btoa(String.fromCharCode(...bytes))
		.replaceAll("+", "-")
		.replaceAll("/", "_")
		.replace(/=+$/, "");
};

const isLikelyMobileRuntime = (): boolean => {
	if (typeof navigator === "undefined") return false;
	const data = "userAgentData" in navigator ? navigator.userAgentData : null;
	if (typeof data === "object" && data && "mobile" in data) {
		const mobile = (data as { mobile?: unknown }).mobile;
		if (typeof mobile === "boolean") return mobile;
	}
	return /Android|iPhone|iPad|iPod|Mobile/i.test(navigator.userAgent ?? "");
};

const isChannelResponseMessage = (
	data: unknown,
): data is CWIChannelResponseMessage =>
	isObjectRecord(data) &&
	isSessionEnvelope(data) &&
	data.type === "cwi-response" &&
	typeof data.id === "string" &&
	(data.status === "success" ||
		(data.status === "error" &&
			typeof data.description === "string" &&
			typeof data.code === "number" &&
			Number.isSafeInteger(data.code) &&
			(data.stack === undefined || typeof data.stack === "string")));

const isStatusMessage = (data: unknown): data is CWIChannelStatusMessage =>
	isObjectRecord(data) &&
	isSessionEnvelope(data) &&
	data.type === "cwi-status" &&
	(data.status === "locked" ||
		data.status === "unlocked" ||
		data.status === "no-wallet");

const isPermissionRequest = (
	data: unknown,
): data is CWIChannelPermissionRequestMessage =>
	isObjectRecord(data) &&
	isSessionEnvelope(data) &&
	data.type === "cwi-permission-request" &&
	typeof data.requestID === "string" &&
	typeof data.permissionType === "string";

const isGroupedPermissionRequest = (
	data: unknown,
): data is CWIChannelGroupedPermissionRequestMessage =>
	isObjectRecord(data) &&
	isSessionEnvelope(data) &&
	data.type === "cwi-grouped-permission-request" &&
	typeof data.requestID === "string";

const isCounterpartyPermissionRequest = (
	data: unknown,
): data is CWIChannelCounterpartyPermissionRequestMessage =>
	isObjectRecord(data) &&
	isSessionEnvelope(data) &&
	data.type === "cwi-counterparty-permission-request" &&
	typeof data.requestID === "string" &&
	typeof data.counterparty === "string";

const isAssetPermissionRequest = (
	data: unknown,
): data is CWIChannelAssetPermissionRequestMessage =>
	isObjectRecord(data) &&
	isSessionEnvelope(data) &&
	data.type === "cwi-asset-permission-request" &&
	typeof data.requestID === "string" &&
	(data.chain === "main" || data.chain === "test") &&
	isObjectRecord(data.request) &&
	data.request.originator === data.originator &&
	(data.request.kind === "transaction" ||
		data.request.kind === "signature" ||
		data.request.kind === "protocol" ||
		data.request.kind === "basketAccess") &&
	isObjectRecord(data.request.payload) &&
	typeof data.request.summary === "string";

export interface BridgePermissionRequest {
	requestID: string;
	permissionType: string;
	originator: string;
	details: unknown;
}
export interface BridgeGroupedPermissionRequest {
	requestID: string;
	originator: string;
	permissions: GroupedPermissions;
}
export interface BridgeCounterpartyPermissionRequest {
	requestID: string;
	originator: string;
	counterparty: string;
	permissions: CounterpartyPermissions;
}
export interface BridgeAssetPermissionRequest {
	requestID: string;
	chain: "main" | "test";
	request: PromptRequest;
}
export interface BridgeTransportState {
	transport: "embed" | "window";
	fallbackRecommended: boolean;
	reason?: CWIHandshakeReason;
}
export interface CWIBridgeCallbacks {
	onStatusChange: (status: WalletStatus) => void;
	onPermissionRequest: (request: BridgePermissionRequest) => void;
	onGroupedPermissionRequest?: (
		request: BridgeGroupedPermissionRequest,
	) => void;
	onCounterpartyPermissionRequest?: (
		request: BridgeCounterpartyPermissionRequest,
	) => void;
	onAssetPermissionRequest?: (request: BridgeAssetPermissionRequest) => void;
	onTransportStateChange?: (state: BridgeTransportState) => void;
	onStorageAccessRequired?: () => void;
	onSessionReset?: () => void;
	/** Connect window: the opener's first message, from the expected origin. */
	onAppConnected?: () => void;
	/** Connect window: the app's page asks for the wallet's current state. */
	onAppHello?: () => void;
}

export interface CWIBridgeOptions {
	/**
	 * Set in the connect window: the private channel to the wallet that runs in
	 * this same page. Without it the bridge relays to another wallet tab.
	 */
	channel?: CWIChannel;
	/**
	 * The window to serve, as `getCWIClient` read it when the page loaded. Read
	 * later, `window.opener` may be another tab of the site: finding this window
	 * by its name makes that tab its opener.
	 */
	client?: ReturnType<typeof getCWIClient>;
}

interface PendingDAppRequest {
	request: CWIRequest;
	source: WindowProxy;
	origin: string;
	sent: boolean;
}

/**
 * Keyless transport between one app window and the wallet: the elected wallet
 * tab, or the wallet in this same page when it runs in the connect window.
 */
export class CWIBridge {
	private channel: CWIChannel | null = null;
	private messageHandler: ((event: MessageEvent) => void) | null = null;
	private channelHandler: ((event: MessageEvent) => void) | null = null;
	private pendingRequests = new Map<string, PendingDAppRequest>();
	private readonly callbacks: CWIBridgeCallbacks;
	private statusTimeout: ReturnType<typeof setTimeout> | null = null;
	private refreshTimer: ReturnType<typeof setInterval> | null = null;
	private leaderLeaseTimer: ReturnType<typeof setTimeout> | null = null;
	private handshakeState: HandshakeState = "idle";
	private handshakeAttempt = 0;
	private isStopped = false;
	private sessionId = crypto.randomUUID();
	private sessionToken = randomCapability();
	private leaderId: string | null = null;
	private browserOrigin: string | null = null;
	private originator: string | null = null;
	private readonly handshakePolicy: HandshakePolicy;
	private readonly windowChannel: CWIChannel | null;
	private readonly readClient: typeof getCWIClient;
	private readonly transport: BridgeTransportState["transport"];
	/** The app page that said hello; another one means the app reloaded. */
	private appPageId: string | null = null;
	/** Connect window: every id served, so none runs twice across reloads. */
	private readonly seenIds = new Set<string>();

	constructor(callbacks: CWIBridgeCallbacks, options: CWIBridgeOptions = {}) {
		this.callbacks = callbacks;
		this.windowChannel = options.channel ?? null;
		this.transport = options.channel ? "window" : "embed";
		this.handshakePolicy = isLikelyMobileRuntime()
			? MOBILE_HANDSHAKE_POLICY
			: DESKTOP_HANDSHAKE_POLICY;
		const { client } = options;
		this.readClient = client === undefined ? getCWIClient : () => client;
		const identity = this.readClient()?.identity;
		if (identity) {
			this.browserOrigin = identity.browserOrigin;
			this.originator = identity.originator;
		}
	}

	start(): void {
		if (this.messageHandler) return;
		this.isStopped = false;
		this.messageHandler = (event) => this.handleDAppMessage(event);
		window.addEventListener("message", this.messageHandler);
		void this.acquireChannel();
	}

	async retryWithGesture(): Promise<boolean> {
		const channel = await this.tryStorageAccess();
		if (!channel) {
			this.callbacks.onStatusChange("no-wallet");
			this.markFallback("channel_unavailable");
			return false;
		}
		this.attachChannel(channel);
		this.requestStatus();
		return true;
	}

	stop(): void {
		if (this.leaderId) this.postOwned("cwi-session-close");
		this.failPending(
			this.windowChannel
				? "The wallet window was closed before this finished. It may still have gone through: check the wallet's activity before trying again."
				: "Wallet bridge stopped; retry the request",
			this.windowChannel !== null,
		);
		if (this.messageHandler)
			window.removeEventListener("message", this.messageHandler);
		if (this.channelHandler)
			this.channel?.removeEventListener("message", this.channelHandler);
		this.messageHandler = null;
		this.channelHandler = null;
		this.isStopped = true;
		this.clearTimers();
		this.channel?.close();
		this.channel = null;
		this.leaderId = null;
		this.handshakeState = "idle";
		this.handshakeAttempt = 0;
	}

	requestStatus(): void {
		if (this.isStopped || !this.channel) {
			this.callbacks.onStatusChange("no-wallet");
			this.markFallback("channel_unavailable");
			return;
		}
		if (!this.browserOrigin || !this.originator) {
			this.callbacks.onStatusChange("checking");
			return;
		}
		this.handshakeState = "probing";
		this.handshakeAttempt = 0;
		this.callbacks.onStatusChange("checking");
		this.emitTransportState({
			transport: this.transport,
			fallbackRecommended: false,
		});
		this.runHandshakeAttempt();
	}

	grantPermission(requestID: string, grant?: CWIIndividualGrant): boolean {
		return this.postOwned("cwi-permission-grant", { requestID, grant });
	}
	denyPermission(requestID: string): boolean {
		return this.postOwned("cwi-permission-deny", { requestID });
	}
	grantGroupedPermission(
		requestID: string,
		granted: Partial<GroupedPermissions>,
		expiry?: number,
	): boolean {
		return this.postOwned("cwi-grouped-permission-grant", {
			requestID,
			granted,
			expiry,
		});
	}
	denyGroupedPermission(requestID: string): boolean {
		return this.postOwned("cwi-grouped-permission-deny", { requestID });
	}
	grantCounterpartyPermission(
		requestID: string,
		granted: Partial<CounterpartyPermissions>,
		expiry?: number,
	): boolean {
		return this.postOwned("cwi-counterparty-permission-grant", {
			requestID,
			granted,
			expiry,
		});
	}
	denyCounterpartyPermission(requestID: string): boolean {
		return this.postOwned("cwi-counterparty-permission-deny", { requestID });
	}
	respondToAssetPermission(requestID: string, approved: boolean): boolean {
		return this.postOwned("cwi-asset-permission-response", {
			requestID,
			approved,
		});
	}

	private attachChannel(channel: CWIChannel): void {
		this.channel = channel;
		this.channelHandler = (event) => this.handleChannelMessage(event);
		this.channel.addEventListener("message", this.channelHandler);
		// The wallet is in this page: it can't go away without us, and a hidden
		// tab's slowed timers would only make it look as if it had.
		if (this.windowChannel) return;
		this.refreshTimer = setInterval(
			() => this.postSessionOpen(),
			SESSION_REFRESH_MS,
		);
	}

	private async acquireChannel(): Promise<void> {
		if (this.windowChannel) {
			this.attachChannel(this.windowChannel);
			this.requestStatus();
			return;
		}
		if (this.isThirdPartyContext()) {
			if (!this.supportsStorageAccess()) {
				this.callbacks.onStatusChange("no-wallet");
				this.markFallback("channel_unavailable");
				return;
			}
			const channel = await this.tryStorageAccess();
			if (channel) {
				this.attachChannel(channel);
				this.requestStatus();
				return;
			}
			this.callbacks.onStorageAccessRequired?.();
			return;
		}
		if (typeof BroadcastChannel !== "undefined") {
			this.attachChannel(new BroadcastChannel(CWI_CHANNEL_NAME));
			this.requestStatus();
			return;
		}
		this.callbacks.onStatusChange("no-wallet");
		this.markFallback("channel_unavailable");
	}

	private async tryStorageAccess(): Promise<BroadcastChannel | null> {
		if (!this.supportsStorageAccess()) return null;
		try {
			const request = document.requestStorageAccess.bind(
				document,
			) as unknown as (types: {
				BroadcastChannel: boolean;
			}) => Promise<{ BroadcastChannel: (name: string) => BroadcastChannel }>;
			const handle = await request({ BroadcastChannel: true });
			return handle.BroadcastChannel(CWI_CHANNEL_NAME);
		} catch {
			return null;
		}
	}

	private supportsStorageAccess(): boolean {
		return typeof document.requestStorageAccess === "function";
	}

	private isThirdPartyContext(): boolean {
		try {
			if (window.self === window.top) return false;
			const parentOrigin = document.referrer
				? new URL(document.referrer).origin
				: null;
			return parentOrigin !== window.location.origin;
		} catch {
			return true;
		}
	}

	private handleDAppMessage(event: MessageEvent): void {
		const dAppWindow = this.readClient()?.window;
		if (!event.isTrusted || !dAppWindow || event.origin === "null") return;
		if (event.source !== dAppWindow) {
			if (this.windowChannel) this.turnAwayOtherTab(event);
			return;
		}
		const identity = parseBrowserOrigin(event.origin);
		if (!identity) return;
		if (isWalletOriginator(identity.originator, window.location.host)) {
			this.refuseWalletSite(event);
			return;
		}
		if (!this.browserOrigin) {
			this.browserOrigin = identity.browserOrigin;
			this.originator = identity.originator;
			this.requestStatus();
		}
		if (
			identity.browserOrigin !== this.browserOrigin ||
			identity.originator !== this.originator
		)
			return;

		const data = event.data;
		if (this.windowChannel) {
			this.callbacks.onAppConnected?.();
			if (this.handleHello(data)) return;
		}
		if (
			!isObjectRecord(data) ||
			data.type !== "CWI" ||
			data.isInvocation !== true ||
			typeof data.id !== "string" ||
			data.id.length === 0 ||
			data.id.length > 128 ||
			typeof data.call !== "string"
		)
			return;
		const request = data as unknown as CWIRequest;
		const source = event.source as WindowProxy;
		if (!isCWIStandardMethod(request.call)) {
			this.respondError(
				source,
				event.origin,
				request.id,
				2,
				`Unknown method: ${request.call}`,
			);
			return;
		}
		const limit = this.windowChannel
			? CWI_WINDOW_MAX_PAYLOAD_BYTES
			: CWI_MAX_PAYLOAD_BYTES;
		if (!isWithinCWIPayloadLimit(request, limit)) {
			this.respondError(
				source,
				event.origin,
				request.id,
				2,
				"Request payload exceeds bridge limit",
			);
			return;
		}
		if (this.pendingRequests.has(request.id)) {
			this.respondError(
				source,
				event.origin,
				request.id,
				2,
				"Duplicate request id",
			);
			return;
		}
		if (this.pendingRequests.size >= CWI_MAX_PENDING_PER_SESSION) {
			this.respondError(
				source,
				event.origin,
				request.id,
				1,
				"Bridge request limit reached",
			);
			return;
		}
		if (this.windowChannel) {
			// The relay's own list starts over when the site reloads.
			if (this.seenIds.has(request.id)) {
				this.respondError(
					source,
					event.origin,
					request.id,
					2,
					"Duplicate request id",
				);
				return;
			}
			this.seenIds.add(request.id);
			if (this.seenIds.size > CWI_MAX_REQUEST_IDS_PER_SESSION) {
				const [oldest] = this.seenIds;
				this.seenIds.delete(oldest);
			}
		}
		this.pendingRequests.set(request.id, {
			request,
			source,
			origin: event.origin,
			sent: false,
		});
		if (this.leaderId) this.forwardPending(request.id);
		else this.postSessionOpen();
	}

	/**
	 * Another tab of the site this window serves. It gets an answer, so that it
	 * opens a window of its own, and nothing else: one window serves one tab.
	 */
	private turnAwayOtherTab(event: MessageEvent): void {
		const { data } = event;
		if (
			event.origin !== this.browserOrigin ||
			!event.source ||
			!isObjectRecord(data) ||
			data.type !== "CWI"
		)
			return;
		const source = event.source as WindowProxy;
		if (typeof data.cwiHello === "string") {
			source.postMessage(
				{ type: "CWI", cwiState: { status: "in-use", hasPermission: false } },
				event.origin,
			);
		} else if (
			data.isInvocation === true &&
			typeof data.id === "string" &&
			data.id.length > 0 &&
			data.id.length <= 128
		) {
			this.respondError(
				source,
				event.origin,
				data.id,
				1,
				"This wallet window is in use by another tab of this site",
			);
		}
	}

	/**
	 * The app's page says which page it is, so the wallet can tell a reload. A
	 * new page can't answer for what the old one asked: prompts it left open are
	 * closed, and it gets a fresh session. The old calls are answered as cut off,
	 * in case their page comes back from the back-forward cache.
	 */
	private handleHello(data: unknown): boolean {
		if (
			!isObjectRecord(data) ||
			data.type !== "CWI" ||
			typeof data.cwiHello !== "string" ||
			data.cwiHello.length === 0 ||
			data.cwiHello.length > 128
		)
			return false;
		if (this.appPageId !== null && this.appPageId !== data.cwiHello) {
			this.postOwned("cwi-session-close");
			this.failPending(
				"The site's page changed before this finished. It may still have gone through: check the wallet's activity before trying again.",
				true,
			);
			this.callbacks.onSessionReset?.();
			this.leaderId = null;
			this.sessionId = crypto.randomUUID();
			this.sessionToken = randomCapability();
			this.requestStatus();
		}
		this.appPageId = data.cwiHello;
		this.callbacks.onAppHello?.();
		return true;
	}

	private handleChannelMessage(event: MessageEvent): void {
		const data = event.data;
		if (!isSessionBaseMessage(data) || !this.matchesSession(data)) return;
		if (data.type === "cwi-session-accept") {
			if (isSessionEnvelope(data))
				this.acceptLeader(data as CWIChannelSessionAcceptMessage);
			return;
		}
		if (!isSessionEnvelope(data) || data.leaderId !== this.leaderId) return;
		this.resetLeaderLease();
		switch (data.type) {
			case "cwi-leader-lost":
				this.leaderId = null;
				this.failPending("Wallet tab leader changed; retry the request");
				this.callbacks.onSessionReset?.();
				this.requestStatus();
				break;
			case "cwi-response":
				if (isChannelResponseMessage(data)) this.forwardResponse(data);
				break;
			case "cwi-status":
				if (isStatusMessage(data)) this.onStatusReceived(data.status);
				break;
			case "cwi-permission-request":
				if (isPermissionRequest(data)) {
					this.callbacks.onPermissionRequest({
						requestID: data.requestID,
						permissionType: data.permissionType,
						originator: data.originator,
						details: data.details,
					});
				}
				break;
			case "cwi-grouped-permission-request":
				if (isGroupedPermissionRequest(data)) {
					this.callbacks.onGroupedPermissionRequest?.({
						requestID: data.requestID,
						originator: data.originator,
						permissions: data.permissions,
					});
				}
				break;
			case "cwi-counterparty-permission-request":
				if (isCounterpartyPermissionRequest(data)) {
					this.callbacks.onCounterpartyPermissionRequest?.({
						requestID: data.requestID,
						originator: data.originator,
						counterparty: data.counterparty,
						permissions: data.permissions,
					});
				}
				break;
			case "cwi-asset-permission-request":
				if (isAssetPermissionRequest(data)) {
					this.callbacks.onAssetPermissionRequest?.({
						requestID: data.requestID,
						chain: data.chain,
						request: data.request,
					});
				}
				break;
		}
	}

	private acceptLeader(message: CWIChannelSessionAcceptMessage): void {
		this.leaderId = message.leaderId;
		this.resetLeaderLease();
		for (const id of this.pendingRequests.keys()) this.forwardPending(id);
		this.postOwned("cwi-status-request");
	}

	private forwardPending(id: string): void {
		const pending = this.pendingRequests.get(id);
		if (!pending || pending.sent || !this.leaderId) return;
		const message: CWIChannelRequestMessage = {
			...this.ownedEnvelope(),
			type: "cwi-request",
			id,
			call: pending.request.call,
			args: pending.request.args,
		};
		pending.sent = this.postToChannel(message);
		if (!pending.sent) {
			this.pendingRequests.delete(id);
			this.respondError(
				pending.source,
				pending.origin,
				id,
				1,
				"Bridge channel unavailable",
			);
		}
	}

	private forwardResponse(data: CWIChannelResponseMessage): void {
		const pending = this.pendingRequests.get(data.id);
		if (!pending) return;
		this.pendingRequests.delete(data.id);
		const response: CWIResponse =
			data.status === "error"
				? {
						type: "CWI",
						isInvocation: false,
						id: data.id,
						status: "error",
						description: data.description,
						code: data.code,
						...(data.stack ? { stack: data.stack } : {}),
						...(data.outcomeUnknown === true ? { outcomeUnknown: true } : {}),
					}
				: {
						type: "CWI",
						isInvocation: false,
						id: data.id,
						status: "success",
						...(data.result !== undefined ? { result: data.result } : {}),
					};
		pending.source.postMessage(response, pending.origin);
	}

	private runHandshakeAttempt(): void {
		if (this.isStopped || !this.channel) return;
		this.handshakeAttempt += 1;
		this.postSessionOpen();
		const delay = Math.min(
			this.handshakePolicy.baseDelayMs * 2 ** (this.handshakeAttempt - 1),
			this.handshakePolicy.maxDelayMs,
		);
		if (this.statusTimeout) clearTimeout(this.statusTimeout);
		this.statusTimeout = setTimeout(() => {
			this.statusTimeout = null;
			if (this.isStopped || this.handshakeState !== "probing") return;
			if (this.handshakeAttempt >= this.handshakePolicy.maxAttempts) {
				this.callbacks.onStatusChange("no-wallet");
				this.markFallback("wallet_tab_unreachable");
				return;
			}
			this.runHandshakeAttempt();
		}, delay);
	}

	private postSessionOpen(): boolean {
		if (!this.browserOrigin || !this.originator) return false;
		return this.postToChannel({
			...createSessionBase({
				sessionId: this.sessionId,
				sessionToken: this.sessionToken,
				browserOrigin: this.browserOrigin,
				originator: this.originator,
			}),
			type: "cwi-session-open",
		});
	}

	private postOwned(
		type: string,
		extra: Record<string, unknown> = {},
	): boolean {
		if (!this.leaderId || !isWithinCWIPayloadLimit(extra)) return false;
		return this.postToChannel({ ...this.ownedEnvelope(), type, ...extra });
	}

	private ownedEnvelope() {
		if (!this.browserOrigin || !this.originator || !this.leaderId)
			throw new Error("CWI session is not owned");
		return createSessionEnvelope({
			sessionId: this.sessionId,
			sessionToken: this.sessionToken,
			browserOrigin: this.browserOrigin,
			originator: this.originator,
			leaderId: this.leaderId,
		});
	}

	private matchesSession(message: CWIChannelBaseMessage): boolean {
		return (
			message.sessionId === this.sessionId &&
			message.sessionToken === this.sessionToken &&
			message.browserOrigin === this.browserOrigin &&
			message.originator === this.originator
		);
	}

	private onStatusReceived(status: CWIWalletStatus): void {
		if (this.statusTimeout) clearTimeout(this.statusTimeout);
		this.statusTimeout = null;
		this.handshakeState = "connected";
		this.callbacks.onStatusChange(status);
		if (this.windowChannel && status !== "unlocked")
			this.callbacks.onSessionReset?.();
		// The connect window unlocks here; only a relay needs another way in.
		if (status === "locked" && !this.windowChannel)
			this.markFallback("wallet_locked");
		else
			this.emitTransportState({
				transport: this.transport,
				fallbackRecommended: false,
			});
	}

	private resetLeaderLease(): void {
		if (this.windowChannel) return;
		if (this.leaderLeaseTimer) clearTimeout(this.leaderLeaseTimer);
		this.leaderLeaseTimer = setTimeout(() => {
			this.leaderId = null;
			this.failPending(
				"Wallet tab leader became unreachable; retry the request",
			);
			this.callbacks.onSessionReset?.();
			this.requestStatus();
		}, LEADER_LEASE_MS);
	}

	private failPending(description: string, outcomeUnknown = false): void {
		for (const [id, pending] of this.pendingRequests) {
			this.respondError(
				pending.source,
				pending.origin,
				id,
				1,
				description,
				outcomeUnknown,
			);
		}
		this.pendingRequests.clear();
	}

	private refuseWalletSite(event: MessageEvent): void {
		const diagnostic = reportDiagnostic({
			category: "action",
			code: "action.failed",
			operation: "cwi.bridge.session-open",
			recoverable: false,
			context: { provider: "cwi-bridge" },
		});
		console.error("[cwi] refused a connection from the wallet's own site", {
			correlationId: diagnostic.correlationId,
			origin: clipForLog(event.origin),
		});
		const data = event.data;
		if (
			isObjectRecord(data) &&
			data.type === "CWI" &&
			data.isInvocation === true &&
			typeof data.id === "string" &&
			data.id.length > 0 &&
			data.id.length <= 128
		)
			this.respondError(
				event.source as WindowProxy,
				event.origin,
				data.id,
				1,
				WALLET_SITE_REFUSED,
			);
	}

	private respondError(
		source: WindowProxy,
		origin: string,
		id: string,
		code: number,
		description: string,
		outcomeUnknown = false,
	): void {
		source.postMessage(
			{
				type: "CWI",
				isInvocation: false,
				id,
				status: "error",
				code,
				description,
				...(outcomeUnknown ? { outcomeUnknown: true } : {}),
			},
			origin,
		);
	}
	private markFallback(reason: CWIHandshakeReason): void {
		this.handshakeState = "fallback-required";
		this.emitTransportState({
			transport: this.transport,
			fallbackRecommended: true,
			reason,
		});
	}
	private emitTransportState(state: BridgeTransportState): void {
		this.callbacks.onTransportStateChange?.(state);
	}
	private clearTimers(): void {
		if (this.statusTimeout) clearTimeout(this.statusTimeout);
		if (this.refreshTimer) clearInterval(this.refreshTimer);
		if (this.leaderLeaseTimer) clearTimeout(this.leaderLeaseTimer);
		this.statusTimeout = null;
		this.refreshTimer = null;
		this.leaderLeaseTimer = null;
	}
	private postToChannel(message: CWIChannelBaseMessage): boolean {
		if (this.isStopped || !this.channel) return false;
		try {
			this.channel.postMessage(message);
			return true;
		} catch {
			return false;
		}
	}
}
