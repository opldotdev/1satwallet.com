import type { PromptRequest } from "@1sat/permission-module";
import type {
	CounterpartyPermissions,
	GroupedPermissions,
	PermissionRequest,
	WalletPermissionsManager,
} from "@bsv/wallet-toolbox-client";
import { clipForLog, reportDiagnostic } from "../runtime-diagnostics";
import type { CWIChannel } from "./channel";
import {
	CWI_CHANNEL_NAME,
	CWI_MAX_PAYLOAD_BYTES,
	CWI_MAX_PENDING_GLOBAL,
	CWI_MAX_PENDING_PER_SESSION,
	CWI_MAX_REQUEST_IDS_PER_SESSION,
	type CWIChannelAssetPermissionRequestMessage,
	type CWIChannelBaseMessage,
	type CWIChannelCounterpartyPermissionRequestMessage,
	type CWIChannelGroupedPermissionRequestMessage,
	type CWIChannelPermissionRequestMessage,
	type CWIChannelRequestMessage,
	type CWIChannelResponseMessage,
	type CWIChannelSessionOpenMessage,
	type CWIChannelStatusMessage,
	type CWIResult,
	type CWISessionEnvelope,
	createSessionEnvelope,
	cwiPayloadSize,
	isCWIStandardMethod,
	isSessionBaseMessage,
	isSessionEnvelope,
	isWalletOriginator,
	isWithinCWIPayloadLimit,
	parseBrowserOrigin,
	toCWIErrorFields,
} from "./types";

export interface CWIRelayConfig {
	getWallet: () => WalletPermissionsManager | null;
	getStatus: () => "locked" | "unlocked" | "no-wallet";
	/** The wallet's own host (`window.location.host`); never an app. */
	walletHost: string;
	/**
	 * The connect window's private channel. Only this page is on it, so there is
	 * no other wallet tab to elect a leader with.
	 */
	channel?: CWIChannel;
	/** Defaults to the shared channel's limit. */
	maxPayloadBytes?: number;
	/** Whether the wallet is working on a call, one that was cut off included. */
	onBusyChange?: (busy: boolean) => void;
}

/** What a request may measure over the bridge's limit once in its envelope. */
const ENVELOPE_ROOM_BYTES = 64 * 1024;

/**
 * Wallet errors that rule out a broadcast. Other codes don't for a send: the
 * toolbox checks a transaction's scripts after the storage server has acted on
 * it, and reports a bad one as an invalid parameter.
 */
const NOT_SENT_CODES = new Set(["WERR_INSUFFICIENT_FUNDS"]);
/** For receiving, a refused parameter is refused before anything happens. */
const NOT_RECEIVED_CODES = new Set([
	...NOT_SENT_CODES,
	"WERR_BAD_REQUEST",
	"WERR_INVALID_PARAMETER",
	"WERR_MISSING_PARAMETER",
	"WERR_UNAUTHORIZED",
]);
const NOT_SENT_MESSAGE =
	/^(Permission denied|The user has denied|1Sat permission module: user rejected)/;

/**
 * Whether a call that threw may still have broadcast: the reply to a send can
 * get lost after the storage server acted on it. Unknown unless the error, or
 * what was asked for, rules it out.
 */
const mayHaveSent = (call: string, args: unknown, error: unknown): boolean => {
	if (isObjectRecord(error)) {
		if (error.outcomeUnknown === true) return true;
		const ruledOut =
			call === "internalizeAction" ? NOT_RECEIVED_CODES : NOT_SENT_CODES;
		for (const code of [error.code, error.name])
			if (typeof code === "string" && ruledOut.has(code)) return false;
		if (NOT_SENT_MESSAGE.test(String(error.message ?? ""))) return false;
	}
	if (call === "signAction" || call === "internalizeAction") return true;
	if (call !== "createAction") return false;
	const options = isObjectRecord(args) ? args.options : undefined;
	if (!isObjectRecord(options)) return true;
	// `sendWith` broadcasts earlier transactions even when this one waits.
	if (Array.isArray(options.sendWith) && options.sendWith.length > 0)
		return true;
	return options.signAndProcess !== false && options.noSend !== true;
};

interface RelaySession {
	sessionId: string;
	sessionToken: string;
	browserOrigin: string;
	originator: string;
	seenIds: Set<string>;
	active: number;
	lifecycle: AbortController;
}

type DecisionKind = "individual" | "grouped" | "counterparty";
interface PendingDecision {
	sessionId: string;
	kind: DecisionKind;
	permissionType?: PermissionRequest["type"];
	requestedSpendingAmount?: number;
}

const LEADER_LOCK_NAME = "1sat-cwi-wallet-leader-v3";

const lifecycleError = (description: string) =>
	Object.assign(new Error(description), { code: 1, description });

const isObjectRecord = (value: unknown): value is Record<string, unknown> =>
	typeof value === "object" && value !== null;

const isRequest = (data: unknown): data is CWIChannelRequestMessage =>
	isObjectRecord(data) &&
	isSessionEnvelope(data) &&
	data.type === "cwi-request" &&
	typeof data.id === "string" &&
	data.id.length > 0 &&
	data.id.length <= 128 &&
	typeof data.call === "string";

const hasRequestID = (
	data: unknown,
	type: string,
): data is CWISessionEnvelope & {
	type: string;
	requestID: string;
	granted?: unknown;
	grant?: unknown;
	expiry?: unknown;
} =>
	isObjectRecord(data) &&
	isSessionEnvelope(data) &&
	data.type === type &&
	typeof data.requestID === "string" &&
	data.requestID.length > 0 &&
	data.requestID.length <= 128;

const parseExpiry = (value: unknown): number | undefined => {
	if (value === undefined) return undefined;
	if (!Number.isSafeInteger(value) || (value as number) < 0) {
		throw new Error("Invalid permission expiry.");
	}
	const expiry = value as number;
	if (expiry !== 0 && expiry <= Math.floor(Date.now() / 1000)) {
		throw new Error("Permission expiry must be in the future.");
	}
	return expiry;
};

const parseIndividualGrant = (
	pending: PendingDecision,
	value: unknown,
): { ephemeral: boolean; amount?: number; expiry?: number } => {
	if (value === undefined) {
		return { ephemeral: pending.permissionType === "spending" };
	}
	if (!isObjectRecord(value) || typeof value.ephemeral !== "boolean") {
		throw new Error("Invalid individual permission decision.");
	}
	const expiry = parseExpiry(value.expiry);
	if (pending.permissionType !== "spending") {
		if (value.amount !== undefined) {
			throw new Error("Amount is only valid for spending permission.");
		}
		return {
			ephemeral: value.ephemeral,
			...(expiry !== undefined ? { expiry } : {}),
		};
	}
	if (value.ephemeral) return { ephemeral: true };
	if (
		!Number.isSafeInteger(value.amount) ||
		value.amount !== pending.requestedSpendingAmount
	) {
		throw new Error("Standing spending amount must match the request.");
	}
	return { ephemeral: false, amount: value.amount as number };
};

/** Wallet-tab side of the hosted CWI transport. */
export class CWIRelay {
	private channel: CWIChannel | null = null;
	private readonly ownsChannel: boolean;
	private readonly maxPayloadBytes: number;
	private handler: ((event: MessageEvent) => void) | null = null;
	private readonly getWallet: () => WalletPermissionsManager | null;
	private readonly getStatus: () => "locked" | "unlocked" | "no-wallet";
	private readonly walletHost: string;
	private readonly relayId = crypto.randomUUID();
	private readonly sessions = new Map<string, RelaySession>();
	private readonly pendingDecisions = new Map<string, PendingDecision>();
	private readonly pendingAssetDecisions = new Map<
		string,
		{ sessionId: string; resolve: (approved: boolean) => void }
	>();
	private currentContext: RelaySession | null = null;
	private activeGlobal = 0;
	/** Size of every request not yet finished with, counted by the guard. */
	private openBytes = 0;
	/** Wallet calls that haven't settled; a cut-off one can outlast its session. */
	private running = 0;
	private readonly onBusyChange: (busy: boolean) => void;
	/** Ends the wait for a cut-off call when the wallet that runs it is gone. */
	private abandonCutOff: () => void = () => {};
	private dispatchTail: Promise<void> = Promise.resolve();
	private releaseLeadership: (() => void) | null = null;
	private isLeader = false;
	private isStopped = false;

	constructor(config: CWIRelayConfig) {
		this.getWallet = config.getWallet;
		this.getStatus = config.getStatus;
		this.walletHost = config.walletHost;
		this.ownsChannel = config.channel !== undefined;
		this.maxPayloadBytes =
			(config.maxPayloadBytes ?? CWI_MAX_PAYLOAD_BYTES) + ENVELOPE_ROOM_BYTES;
		this.onBusyChange = config.onBusyChange ?? (() => {});
		if (config.channel) {
			this.channel = config.channel;
		} else if (typeof BroadcastChannel !== "undefined") {
			this.channel = new BroadcastChannel(CWI_CHANNEL_NAME);
		}
	}

	start(): void {
		if (this.handler || !this.channel) return;
		this.isStopped = false;
		this.handler = (event) => this.handleMessage(event.data);
		this.channel.addEventListener("message", this.handler);
		this.acquireLeadership();
	}

	stop(): void {
		if (this.isLeader) {
			for (const session of this.sessions.values()) {
				this.postOwned(session, "cwi-leader-lost");
			}
		}
		this.isStopped = true;
		this.isLeader = false;
		this.releaseLeadership?.();
		this.releaseLeadership = null;
		for (const session of this.sessions.values()) {
			session.lifecycle.abort(
				lifecycleError("Wallet relay stopped; retry the request"),
			);
			this.cancelPendingDecisions(session.sessionId);
		}
		if (this.handler && this.channel) {
			this.channel.removeEventListener("message", this.handler);
		}
		this.handler = null;
		this.sessions.clear();
		this.pendingDecisions.clear();
		for (const pending of this.pendingAssetDecisions.values()) {
			pending.resolve(false);
		}
		this.pendingAssetDecisions.clear();
		this.currentContext = null;
		this.activeGlobal = 0;
		this.abandonCutOff();
		this.channel?.close();
		this.channel = null;
	}

	/**
	 * Ends what the app is waiting for because the wallet locked. `wallet` is
	 * the manager that was serving it, or null while it was still opening: its
	 * open prompts are denied, and a call already running is answered as cut
	 * off, since it may still go through.
	 */
	endForLock(wallet: WalletPermissionsManager | null): void {
		this.abandonCutOff();
		for (const session of this.sessions.values()) {
			this.cancelPendingDecisions(session.sessionId, wallet);
			this.cancelPendingAssetDecisions(session.sessionId);
			const { lifecycle } = session;
			session.lifecycle = new AbortController();
			lifecycle.abort(
				Object.assign(
					lifecycleError(
						"The wallet was locked before this finished. It may still have gone through: check the wallet's activity before trying again.",
					),
					{ outcomeUnknown: true },
				),
			);
		}
	}

	sendStatus(): void {
		if (!this.isLeader) return;
		for (const session of this.sessions.values()) {
			const message: CWIChannelStatusMessage = {
				...this.envelope(session),
				type: "cwi-status",
				status: this.getStatus(),
			};
			this.postToChannel(message);
		}
	}

	sendPermissionRequest(
		requestID: string,
		permissionType: string,
		originator: string,
		details: PermissionRequest & { requestID: string },
	): void {
		const session = this.contextFor(originator);
		if (!session) {
			this.denyOrphan("individual", requestID);
			return;
		}
		if (this.pendingDecisions.has(requestID)) return;
		this.pendingDecisions.set(requestID, {
			sessionId: session.sessionId,
			kind: "individual",
			permissionType: details.type,
			...(details.type === "spending" &&
			Number.isSafeInteger(details.spending?.satoshis)
				? { requestedSpendingAmount: details.spending?.satoshis }
				: {}),
		});
		const message: CWIChannelPermissionRequestMessage = {
			...this.envelope(session),
			type: "cwi-permission-request",
			requestID,
			permissionType,
			details,
		};
		this.postToChannel(message);
	}

	sendGroupedPermissionRequest(
		requestID: string,
		originator: string,
		permissions: GroupedPermissions,
	): void {
		const session = this.contextFor(originator);
		if (!session) {
			this.denyOrphan("grouped", requestID);
			return;
		}
		if (this.pendingDecisions.has(requestID)) return;
		this.pendingDecisions.set(requestID, {
			sessionId: session.sessionId,
			kind: "grouped",
		});
		const message: CWIChannelGroupedPermissionRequestMessage = {
			...this.envelope(session),
			type: "cwi-grouped-permission-request",
			requestID,
			permissions,
		};
		this.postToChannel(message);
	}

	sendCounterpartyPermissionRequest(
		requestID: string,
		originator: string,
		counterparty: string,
		permissions: CounterpartyPermissions,
	): void {
		const session = this.contextFor(originator);
		if (!session) {
			this.denyOrphan("counterparty", requestID);
			return;
		}
		if (this.pendingDecisions.has(requestID)) return;
		this.pendingDecisions.set(requestID, {
			sessionId: session.sessionId,
			kind: "counterparty",
		});
		const message: CWIChannelCounterpartyPermissionRequestMessage = {
			...this.envelope(session),
			type: "cwi-counterparty-permission-request",
			requestID,
			counterparty,
			permissions,
		};
		this.postToChannel(message);
	}

	/**
	 * A prompt with no app waiting for it, such as from a call its site
	 * abandoned by reloading. Left open it would swallow the next request for
	 * the same permission. On the shared channel another tab may be asking.
	 */
	private denyOrphan(kind: DecisionKind, requestID: string): void {
		const wallet = this.getWallet();
		if (!this.ownsChannel || !wallet) return;
		// The wallet announces a request before it is ready for the answer.
		setTimeout(() => this.deny(wallet, kind, requestID), 0);
	}

	private deny(
		wallet: WalletPermissionsManager,
		kind: DecisionKind,
		requestID: string,
	): void {
		const denial =
			kind === "individual"
				? wallet.denyPermission(requestID)
				: kind === "grouped"
					? wallet.denyGroupedPermission(requestID)
					: wallet.denyCounterpartyPermission(requestID);
		void denial.catch(() => {
			reportDiagnostic({
				category: "provider",
				code: "provider.failed",
				operation: "cwi.permission.cancel",
				recoverable: false,
				context: { provider: "hosted-cwi", retryable: false },
			});
		});
	}

	requestAssetPermission(
		request: PromptRequest,
		chain: "main" | "test",
	): Promise<boolean> {
		const session = this.contextFor(request.originator);
		const sessionPending = [
			...this.pendingDecisions.values(),
			...this.pendingAssetDecisions.values(),
		].filter((pending) => pending.sessionId === session?.sessionId).length;
		const globalPending =
			this.pendingDecisions.size + this.pendingAssetDecisions.size;
		if (
			!session ||
			!isWithinCWIPayloadLimit(request, this.maxPayloadBytes) ||
			sessionPending >= CWI_MAX_PENDING_PER_SESSION ||
			globalPending >= CWI_MAX_PENDING_GLOBAL
		) {
			return Promise.resolve(false);
		}
		const requestID = crypto.randomUUID();
		return new Promise((resolve) => {
			this.pendingAssetDecisions.set(requestID, {
				sessionId: session.sessionId,
				resolve,
			});
			const message: CWIChannelAssetPermissionRequestMessage = {
				...this.envelope(session),
				type: "cwi-asset-permission-request",
				requestID,
				chain,
				request,
			};
			if (!this.postToChannel(message)) {
				this.pendingAssetDecisions.delete(requestID);
				resolve(false);
			}
		});
	}

	private handleMessage(data: unknown): void {
		if (
			this.isStopped ||
			!isObjectRecord(data) ||
			!isWithinCWIPayloadLimit(data, this.maxPayloadBytes)
		)
			return;
		if (data.type === "cwi-session-open") {
			if (isSessionBaseMessage(data))
				this.openSession(data as CWIChannelSessionOpenMessage);
			return;
		}
		if (!this.isLeader || !isSessionEnvelope(data)) return;
		const session = this.ownedSession(data);
		if (!session) return;

		if (isRequest(data)) {
			this.acceptRequest(session, data);
			return;
		}
		if (data.type === "cwi-status-request") {
			const status: CWIChannelStatusMessage = {
				...this.envelope(session),
				type: "cwi-status",
				status: this.getStatus(),
			};
			this.postToChannel(status);
			return;
		}
		if (data.type === "cwi-session-close") {
			this.closeSession(session.sessionId);
			return;
		}

		if (hasRequestID(data, "cwi-permission-grant")) {
			void this.handleDecision(
				session,
				data.requestID,
				"individual",
				true,
				data.grant,
			);
		} else if (hasRequestID(data, "cwi-permission-deny")) {
			void this.handleDecision(session, data.requestID, "individual", false);
		} else if (hasRequestID(data, "cwi-grouped-permission-grant")) {
			void this.handleDecision(
				session,
				data.requestID,
				"grouped",
				true,
				data.granted,
				data.expiry,
			);
		} else if (hasRequestID(data, "cwi-grouped-permission-deny")) {
			void this.handleDecision(session, data.requestID, "grouped", false);
		} else if (hasRequestID(data, "cwi-counterparty-permission-grant")) {
			void this.handleDecision(
				session,
				data.requestID,
				"counterparty",
				true,
				data.granted,
				data.expiry,
			);
		} else if (hasRequestID(data, "cwi-counterparty-permission-deny")) {
			void this.handleDecision(session, data.requestID, "counterparty", false);
		} else if (
			hasRequestID(data, "cwi-asset-permission-response") &&
			typeof data.approved === "boolean"
		) {
			const pending = this.pendingAssetDecisions.get(data.requestID);
			if (pending?.sessionId === session.sessionId) {
				this.pendingAssetDecisions.delete(data.requestID);
				pending.resolve(data.approved);
			}
		}
	}

	private openSession(message: CWIChannelSessionOpenMessage): void {
		const identity = parseBrowserOrigin(message.browserOrigin);
		if (
			!identity ||
			identity.browserOrigin !== message.browserOrigin ||
			identity.originator !== message.originator ||
			message.sessionToken.length < 32
		)
			return;
		if (isWalletOriginator(identity.originator, this.walletHost)) {
			const event = reportDiagnostic({
				category: "action",
				code: "action.failed",
				operation: "cwi.relay.session-open",
				recoverable: false,
				context: { provider: "cwi-relay" },
			});
			console.error("[cwi] refused a session from the wallet's own site", {
				correlationId: event.correlationId,
				browserOrigin: clipForLog(message.browserOrigin),
			});
			return;
		}
		const existing = this.sessions.get(message.sessionId);
		if (existing && !this.sameSession(existing, message)) return;
		const session = existing ?? {
			sessionId: message.sessionId,
			sessionToken: message.sessionToken,
			browserOrigin: message.browserOrigin,
			originator: message.originator,
			seenIds: new Set<string>(),
			active: 0,
			lifecycle: new AbortController(),
		};
		this.sessions.set(session.sessionId, session);
		if (this.isLeader) this.acceptSession(session);
	}

	private acceptRequest(
		session: RelaySession,
		data: CWIChannelRequestMessage,
	): void {
		if (session.seenIds.has(data.id)) {
			this.sendResponse(session, {
				id: data.id,
				status: "error",
				code: 2,
				description: "Duplicate request id",
			});
			return;
		}
		if (
			this.ownsChannel &&
			session.seenIds.size >= CWI_MAX_REQUEST_IDS_PER_SESSION
		) {
			// This page can stay open for days with a site that polls. The bridge
			// remembers ids too, across the site's reloads.
			const [oldest] = session.seenIds;
			session.seenIds.delete(oldest);
		}
		if (session.seenIds.size >= CWI_MAX_REQUEST_IDS_PER_SESSION) {
			this.sendResponse(session, {
				id: data.id,
				status: "error",
				code: 1,
				description: "Session request limit reached",
			});
			return;
		}
		if (
			session.active >= CWI_MAX_PENDING_PER_SESSION ||
			this.activeGlobal >= CWI_MAX_PENDING_GLOBAL
		) {
			this.sendResponse(session, {
				id: data.id,
				status: "error",
				code: 1,
				description: "Wallet request limit reached",
			});
			return;
		}
		const size = cwiPayloadSize(data, this.maxPayloadBytes);
		if (this.ownsChannel && this.openBytes + size > this.maxPayloadBytes) {
			this.sendResponse(session, {
				id: data.id,
				status: "error",
				code: 1,
				description: "The wallet is still working on other large requests",
			});
			return;
		}
		session.seenIds.add(data.id);
		session.active += 1;
		this.activeGlobal += 1;
		this.openBytes += size;
		const { signal } = session.lifecycle;
		// ponytail: serialize wallet calls so permission callbacks always have one owner.
		this.dispatchTail = this.dispatchTail
			.then(() => this.handleCWIRequest(session, data, signal))
			.catch(() => undefined)
			.finally(() => {
				session.active = Math.max(0, session.active - 1);
				this.activeGlobal = Math.max(0, this.activeGlobal - 1);
				this.openBytes = Math.max(0, this.openBytes - size);
			});
	}

	private async handleCWIRequest(
		session: RelaySession,
		data: CWIChannelRequestMessage,
		/** The session's life when it asked: a lock since then ends the call. */
		asked: AbortSignal,
	): Promise<void> {
		if (!this.sessions.has(session.sessionId) || !this.isLeader) return;
		if (asked.aborted) {
			this.sendResponse(session, {
				id: data.id,
				status: "error",
				code: 1,
				description: "The wallet was locked before this started",
			});
			return;
		}
		if (!isCWIStandardMethod(data.call)) {
			this.sendResponse(session, {
				id: data.id,
				status: "error",
				code: 2,
				description: `Unknown method: ${data.call}`,
			});
			return;
		}
		const authExempt =
			data.call === "waitForAuthentication" || data.call === "isAuthenticated";
		let wallet = this.getWallet();
		if (!wallet && data.call === "isAuthenticated") {
			this.sendResponse(session, {
				id: data.id,
				status: "success",
				result: { authenticated: false },
			});
			return;
		}
		if (!wallet && data.call === "waitForAuthentication") {
			wallet = await this.waitForWallet(session);
		}
		if (!wallet && session.lifecycle.signal.aborted) {
			this.sendResponse(session, {
				id: data.id,
				status: "error",
				...toCWIErrorFields(
					session.lifecycle.signal.reason,
					process.env.NODE_ENV !== "production",
				),
			});
			return;
		}
		if (!wallet || (!authExempt && this.getStatus() !== "unlocked")) {
			this.sendResponse(session, {
				id: data.id,
				status: "error",
				code: 1,
				description:
					this.getStatus() === "locked"
						? "Wallet is locked"
						: "Wallet not available",
			});
			return;
		}

		this.currentContext = session;
		let operation: Promise<unknown> | undefined;
		try {
			const fn = wallet[data.call as keyof WalletPermissionsManager];
			if (typeof fn !== "function") {
				this.sendResponse(session, {
					id: data.id,
					status: "error",
					code: 2,
					description: `Method not callable: ${data.call}`,
				});
				return;
			}
			operation = Promise.resolve(
				(fn as (...args: unknown[]) => unknown).call(
					wallet,
					data.args ?? {},
					session.originator,
				),
			);
			this.track(operation);
			const result = await this.whileSessionLives(session, operation);
			this.sendResponse(session, { id: data.id, status: "success", result });
		} catch (error) {
			this.sendResponse(session, {
				id: data.id,
				status: "error",
				...toCWIErrorFields(error, process.env.NODE_ENV !== "production"),
				...(this.ownsChannel && mayHaveSent(data.call, data.args, error)
					? { outcomeUnknown: true }
					: {}),
			});
		} finally {
			// A site that reloaded left this call running. It can still ask for a
			// permission, which must not pass for the next call's.
			if (
				operation &&
				this.ownsChannel &&
				!this.isStopped &&
				!this.sessions.has(session.sessionId)
			) {
				await Promise.race([
					operation.catch(() => undefined),
					new Promise<void>((resolve) => {
						this.abandonCutOff = resolve;
					}),
				]);
				this.abandonCutOff = () => {};
			}
			this.currentContext = null;
		}
	}

	private track(operation: Promise<unknown>): void {
		this.running += 1;
		if (this.running === 1) this.onBusyChange(true);
		const settled = () => {
			this.running -= 1;
			if (this.running === 0) this.onBusyChange(false);
		};
		operation.then(settled, settled);
	}

	private async waitForWallet(
		session: RelaySession,
	): Promise<WalletPermissionsManager | null> {
		return new Promise((resolve) => {
			let timer: ReturnType<typeof setTimeout> | null = null;
			const finish = (wallet: WalletPermissionsManager | null): void => {
				if (timer !== null) clearTimeout(timer);
				session.lifecycle.signal.removeEventListener("abort", onAbort);
				resolve(wallet);
			};
			const onAbort = (): void => finish(null);
			const poll = (): void => {
				if (
					session.lifecycle.signal.aborted ||
					this.isStopped ||
					!this.isLeader ||
					!this.sessions.has(session.sessionId)
				) {
					finish(null);
					return;
				}
				const wallet = this.getWallet();
				if (wallet) {
					finish(wallet);
					return;
				}
				timer = setTimeout(() => {
					timer = null;
					poll();
				}, 500);
			};
			session.lifecycle.signal.addEventListener("abort", onAbort, {
				once: true,
			});
			poll();
		});
	}

	private whileSessionLives<T>(
		session: RelaySession,
		operation: Promise<T>,
	): Promise<T> {
		const { signal } = session.lifecycle;
		if (signal.aborted) return Promise.reject(signal.reason);
		return new Promise((resolve, reject) => {
			const onAbort = (): void => reject(signal.reason);
			signal.addEventListener("abort", onAbort, { once: true });
			operation.then(
				(result) => {
					signal.removeEventListener("abort", onAbort);
					resolve(result);
				},
				(error) => {
					signal.removeEventListener("abort", onAbort);
					reject(error);
				},
			);
		});
	}

	private async handleDecision(
		session: RelaySession,
		requestID: string,
		kind: DecisionKind,
		grant: boolean,
		granted?: unknown,
		expiryValue?: unknown,
	): Promise<void> {
		const pending = this.pendingDecisions.get(requestID);
		if (
			!pending ||
			pending.sessionId !== session.sessionId ||
			pending.kind !== kind
		)
			return;
		const wallet = this.getWallet();
		if (!wallet) return;
		let individualGrant:
			| { ephemeral: boolean; amount?: number; expiry?: number }
			| undefined;
		let expiry: number | undefined;
		try {
			if (grant && kind === "individual") {
				individualGrant = parseIndividualGrant(pending, granted);
			} else if (grant) {
				expiry = parseExpiry(expiryValue);
			}
		} catch {
			return;
		}
		if (grant && kind === "individual" && !individualGrant) return;
		this.pendingDecisions.delete(requestID);
		try {
			if (kind === "individual") {
				if (grant) {
					await wallet.grantPermission({
						requestID,
						...individualGrant,
					});
				} else await wallet.denyPermission(requestID);
			} else if (kind === "grouped") {
				if (grant) {
					await wallet.grantGroupedPermission({
						requestID,
						granted: granted as Partial<GroupedPermissions>,
						expiry,
					});
				} else await wallet.denyGroupedPermission(requestID);
			} else if (grant) {
				await wallet.grantCounterpartyPermission({
					requestID,
					granted: granted as Partial<CounterpartyPermissions>,
					expiry,
				});
			} else await wallet.denyCounterpartyPermission(requestID);
		} catch {
			reportDiagnostic({
				category: "provider",
				code: "provider.failed",
				operation: "cwi.permission.decision",
				recoverable: true,
				context: { provider: "hosted-cwi", retryable: true },
			});
		}
	}

	private contextFor(originator: string): RelaySession | null {
		const context = this.currentContext;
		if (context?.originator !== originator) return null;
		// Cut off by its site's reload: nobody is left to ask for it.
		if (this.ownsChannel && !this.sessions.has(context.sessionId)) return null;
		return context;
	}

	private sendResponse(
		session: RelaySession,
		response: { id: string } & CWIResult,
	): void {
		const message: CWIChannelResponseMessage = {
			...this.envelope(session),
			type: "cwi-response",
			...response,
		};
		this.postToChannel(message);
	}

	private openLeadership(): void {
		if (this.isStopped) return;
		this.isLeader = true;
		for (const session of this.sessions.values()) this.acceptSession(session);
	}

	private acquireLeadership(): void {
		if (this.ownsChannel) {
			this.openLeadership();
			return;
		}
		const locks =
			typeof navigator !== "undefined" ? navigator.locks : undefined;
		if (!locks) {
			// Tests and non-browser adapters have one relay. Browsers must provide
			// Web Locks; running multiple uncoordinated wallet leaders is unsafe.
			if (typeof window === "undefined") this.openLeadership();
			return;
		}
		void locks.request(LEADER_LOCK_NAME, async () => {
			if (this.isStopped) return;
			this.openLeadership();
			await new Promise<void>((resolve) => {
				this.releaseLeadership = resolve;
			});
			this.isLeader = false;
		});
	}

	private acceptSession(session: RelaySession): void {
		this.postOwned(session, "cwi-session-accept");
	}

	private closeSession(sessionId: string): void {
		const session = this.sessions.get(sessionId);
		session?.lifecycle.abort(
			lifecycleError("Wallet session closed; retry the request"),
		);
		this.cancelPendingDecisions(sessionId);
		this.cancelPendingAssetDecisions(sessionId);
		this.sessions.delete(sessionId);
	}

	private cancelPendingAssetDecisions(sessionId: string): void {
		for (const [requestID, pending] of this.pendingAssetDecisions) {
			if (pending.sessionId !== sessionId) continue;
			this.pendingAssetDecisions.delete(requestID);
			pending.resolve(false);
		}
	}

	private cancelPendingDecisions(
		sessionId: string,
		wallet = this.getWallet(),
	): void {
		for (const [requestID, pending] of this.pendingDecisions) {
			if (pending.sessionId !== sessionId) continue;
			this.pendingDecisions.delete(requestID);
			if (!wallet) continue;
			this.deny(wallet, pending.kind, requestID);
		}
	}

	private ownedSession(message: CWISessionEnvelope): RelaySession | null {
		const session = this.sessions.get(message.sessionId);
		return session &&
			message.leaderId === this.relayId &&
			this.sameSession(session, message)
			? session
			: null;
	}

	private sameSession(
		session: RelaySession,
		message: CWIChannelBaseMessage,
	): boolean {
		return (
			session.sessionToken === message.sessionToken &&
			session.browserOrigin === message.browserOrigin &&
			session.originator === message.originator
		);
	}

	private envelope(session: RelaySession) {
		return createSessionEnvelope({
			sessionId: session.sessionId,
			sessionToken: session.sessionToken,
			browserOrigin: session.browserOrigin,
			originator: session.originator,
			leaderId: this.relayId,
		});
	}

	private postOwned(session: RelaySession, type: string): void {
		this.postToChannel({ ...this.envelope(session), type });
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
