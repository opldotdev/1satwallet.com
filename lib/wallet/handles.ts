/**
 * BRC-169 handles held by the wallet, the messageboxes they resolve to, and
 * the `transaction-delivery` inbox at each of them. Port of Yours (1color
 * branch) `src/services/handles.ts`; the inbox is `@1sat/actions`
 * `syncTransactionInbox` (BRC-232 deliveries such as 1Color tokens, and
 * BRC-169 payments to a handle).
 *
 * The account's messageboxes are never configured: each comes from resolving
 * a handle certificate the wallet holds (BRC-169 §5.2 `messagebox`, §5.8). An
 * account with no handle has no messagebox.
 */

import {
	type OneSatContext,
	type OverlayFor,
	type SyncTransactionInboxResult,
	syncTransactionInbox,
} from "@1sat/actions";
import { type HandleResolution, resolveHandle } from "@1sat/client";
import { HANDLE_CERT_TYPE } from "@1sat/types";
import { MasterCertificate, type WalletInterface } from "@bsv/sdk";
import { type Chain, endpointsOf } from "@/lib/chain-endpoints";
import { reportDiagnostic } from "@/lib/runtime-diagnostics";

/** A BRC-169 handle certificate held in the wallet, with its fields decrypted. */
export interface HeldHandle {
	handle: string;
	domain: string;
	certifier: string;
	serialNumber: string;
}

/** `@handle@domain`, the form senders type and `resolveHandle` takes. */
export const formatHandle = (h: Pick<HeldHandle, "handle" | "domain">) =>
	`@${h.handle}@${h.domain}`;

/**
 * Messages already logged as waiting in a box, so one that stays there is
 * logged once, not every run. Its own set, capped: past the cap the oldest
 * is forgotten.
 */
const loggedWaiting = new Set<string>();
const LOGGED_WAITING_CAP = 500;

function firstTimeWaiting(key: string): boolean {
	if (loggedWaiting.has(key)) return false;
	if (loggedWaiting.size >= LOGGED_WAITING_CAP) {
		const oldest = loggedWaiting.values().next();
		if (!oldest.done) loggedWaiting.delete(oldest.value);
	}
	loggedWaiting.add(key);
	return true;
}

function logFailure(
	operation: string,
	detail: Record<string, unknown>,
	error: unknown,
): void {
	reportDiagnostic({
		category: "action",
		code: "action.failed",
		operation: `wallet.handles.${operation}`,
		recoverable: true,
	});
	console.error(`[handles] ${operation} failed`, { ...detail, error });
}

/**
 * The BRC-169 handle certificates the wallet holds, with `handle` and
 * `domain` decrypted (BRC-52). `listCertificates` returns the master keyring
 * the certifier encrypted for this wallet, so the wallet decrypts it with the
 * certifier as counterparty. A certificate whose fields can't be decrypted is
 * logged and left out.
 */
export async function listHandles(
	wallet: Pick<WalletInterface, "listCertificates" | "decrypt">,
): Promise<HeldHandle[]> {
	const { certificates } = await wallet.listCertificates({
		types: [HANDLE_CERT_TYPE],
		certifiers: [],
	});
	const handles: HeldHandle[] = [];
	for (const cert of certificates) {
		try {
			const fields = await MasterCertificate.decryptFields(
				wallet as WalletInterface,
				cert.keyring ?? {},
				cert.fields,
				cert.certifier,
			);
			if (!fields.handle || !fields.domain) {
				throw new Error("The certificate has no handle or domain field");
			}
			handles.push({
				handle: fields.handle,
				domain: fields.domain,
				certifier: cert.certifier,
				serialNumber: cert.serialNumber,
			});
		} catch (error) {
			logFailure(
				"decrypt-certificate",
				{ serialNumber: cert.serialNumber, certifier: cert.certifier },
				error,
			);
		}
	}
	return handles;
}

/** Resolves one of the account's own handles (BRC-169 §5.7). */
export type OwnHandleResolver = (handle: string) => Promise<HandleResolution>;

/**
 * `resolveHandle`, each resolution cached for its `ttl` seconds (BRC-169
 * §5.4; ttl 0 is never cached).
 */
export function createOwnHandleResolver(
	opts: {
		resolveHandle?: (handle: string) => Promise<HandleResolution>;
		now?: () => number;
	} = {},
): OwnHandleResolver {
	const resolve = opts.resolveHandle ?? ((handle) => resolveHandle(handle));
	const now = opts.now ?? Date.now;
	const cache = new Map<
		string,
		{ resolution: HandleResolution; expiresAt: number }
	>();
	return async (handle) => {
		const cached = cache.get(handle);
		if (cached && now() < cached.expiresAt) return cached.resolution;
		cache.delete(handle);
		const resolution = await resolve(handle);
		if (resolution.ttl > 0) {
			cache.set(handle, {
				resolution,
				expiresAt: now() + resolution.ttl * 1000,
			});
		}
		return resolution;
	};
}

/** One resolver for the page, so every reader shares each handle's ttl. */
const sharedOwnHandleResolver = createOwnHandleResolver();

/**
 * The held handles, primary first: the one at the chain's handle domain,
 * then the rest in the wallet's order, each once.
 */
export function primaryFirst(
	held: readonly Pick<HeldHandle, "handle" | "domain">[],
	chain: Chain,
): string[] {
	const { handleDomain } = endpointsOf(chain);
	const primary = held.find((h) => h.domain === handleDomain);
	return [
		...new Set([
			...(primary ? [formatHandle(primary)] : []),
			...held.map(formatHandle),
		]),
	];
}

/** Where the account receives, derived from the handles it holds. */
export interface AccountMessageboxes {
	/** The held handles, primary first. */
	handles: string[];
	/**
	 * The primary handle's messagebox: the one advertised for the identity
	 * key, listened on, and where paymail and cosign deliveries are read.
	 * Null with no handle, or when the primary handle didn't resolve.
	 */
	own: string | null;
	/** Every distinct messagebox the handles resolve to, `own` first. */
	hosts: string[];
	/** Handles that didn't resolve to this account (each logged). */
	unresolved: string[];
}

/** A messagebox that is an https URL (BRC-169 §5.2), else null. */
function httpsMessagebox(value: unknown): string | null {
	if (typeof value !== "string") return null;
	try {
		return new URL(value).protocol === "https:" ? value : null;
	} catch {
		return null;
	}
}

/**
 * Resolves each held handle and keeps the messageboxes of those that still
 * name this identity key, unrevoked, at an https messagebox. A handle that
 * doesn't is logged and listed in `unresolved`; the others still count.
 */
export async function messageboxesOf(
	held: readonly Pick<HeldHandle, "handle" | "domain">[],
	chain: Chain,
	identityKey: string,
	resolve: OwnHandleResolver = sharedOwnHandleResolver,
): Promise<AccountMessageboxes> {
	const handles = primaryFirst(held, chain);
	const unresolved: string[] = [];
	const boxes = new Map<string, string>();
	for (const handle of handles) {
		let resolution: HandleResolution;
		try {
			resolution = await resolve(handle);
		} catch (error) {
			logFailure("resolve", { handle }, error);
			unresolved.push(handle);
			continue;
		}
		const messagebox = httpsMessagebox(resolution.messagebox);
		const problem = resolution.revoked
			? "The handle is revoked"
			: resolution.identityKey?.toLowerCase() !== identityKey.toLowerCase()
				? "The handle resolves to another identity key"
				: messagebox === null
					? "The handle's messagebox isn't an https URL"
					: null;
		if (problem || messagebox === null) {
			logFailure(
				"resolve",
				{
					handle,
					identityKey,
					resolvedKey: resolution.identityKey,
					messagebox: resolution.messagebox,
					revoked: resolution.revoked,
				},
				new Error(problem ?? "The handle has no messagebox"),
			);
			unresolved.push(handle);
			continue;
		}
		boxes.set(handle, messagebox);
	}
	const own = handles[0] ? (boxes.get(handles[0]) ?? null) : null;
	return {
		handles,
		own,
		hosts: [...new Set(boxes.values())],
		unresolved,
	};
}

/**
 * The account's messageboxes: its handle certificates listed, then resolved.
 * Throws when the certificates or the identity key can't be read, since then
 * nothing is known.
 */
export async function accountMessageboxes<
	W extends Pick<
		WalletInterface,
		"listCertificates" | "decrypt" | "getPublicKey"
	>,
>(
	wallet: W,
	chain: Chain,
	opts: {
		listHandles?: (wallet: W) => Promise<HeldHandle[]>;
		resolve?: OwnHandleResolver;
	} = {},
): Promise<AccountMessageboxes> {
	let held: HeldHandle[];
	try {
		held = await (opts.listHandles ?? listHandles)(wallet);
	} catch (error) {
		throw new Error("Listing the wallet's handle certificates failed", {
			cause: error,
		});
	}
	if (held.length === 0) {
		return { handles: [], own: null, hosts: [], unresolved: [] };
	}
	const { publicKey } = await wallet.getPublicKey({ identityKey: true });
	return messageboxesOf(held, chain, publicKey, opts.resolve);
}

/** What one inbox run did, as the sync coordinator counts it. */
export interface HandleInboxSyncResult {
	/** Messages internalized and acknowledged. */
	processed: number;
	/** Handles not resolved, boxes not read, acknowledgements refused. */
	failed: number;
	/**
	 * Messages left in a box (the SDK's `skipped`): logged once each, never a
	 * task failure, since a message the wallet can't take stays until removed.
	 */
	waiting: number;
	/** 1Color assets received this run. */
	assetIds: string[];
}

type InboxSync = (
	ctx: OneSatContext,
	input: { messageboxUrl: string; overlayFor?: OverlayFor },
) => Promise<SyncTransactionInboxResult>;

export interface HandleInboxSyncOptions {
	/**
	 * The 1Color overlay for one asset, which its receipts are submitted to
	 * before they are internalized. Without it (mainnet) 1Color deliveries stay
	 * in the box with `overlay-required`; handle payments are still taken.
	 */
	overlayFor?: OverlayFor;
	/** For tests: stand-ins for the listing, BRC-169 resolution and the inbox action. */
	listHandles?: (wallet: OneSatContext["wallet"]) => Promise<HeldHandle[]>;
	resolveHandle?: (handle: string) => Promise<HandleResolution>;
	syncInbox?: InboxSync;
	now?: () => number;
}

/** The SDK's reason for a 1Color delivery read without an overlay. */
export const OVERLAY_REQUIRED = "overlay-required";

/**
 * Collects the `transaction-delivery` box at each of the account's
 * messageboxes (`accountMessageboxes`), once per distinct messagebox. Each
 * handle's resolution is cached for its `ttl` seconds. A call made while a
 * run is in flight gets that run. A handle that doesn't resolve to this
 * account or a box that can't be read is logged and counted; the others
 * still run. Listing the certificates failing throws, since then nothing ran.
 */
export function createHandleInboxSync(
	ctx: OneSatContext,
	opts: HandleInboxSyncOptions = {},
): () => Promise<HandleInboxSyncResult> {
	const sync: InboxSync =
		opts.syncInbox ?? ((c, input) => syncTransactionInbox.execute(c, input));
	const resolve =
		opts.resolveHandle || opts.now
			? createOwnHandleResolver({
					resolveHandle: opts.resolveHandle,
					now: opts.now,
				})
			: sharedOwnHandleResolver;
	let running: Promise<HandleInboxSyncResult> | null = null;

	const run = async (): Promise<HandleInboxSyncResult> => {
		const boxes = await accountMessageboxes(ctx.wallet, ctx.chain, {
			listHandles: opts.listHandles,
			resolve,
		});
		const result: HandleInboxSyncResult = {
			processed: 0,
			failed: boxes.unresolved.length,
			waiting: 0,
			assetIds: [],
		};

		for (const messageboxUrl of boxes.hosts) {
			let synced: SyncTransactionInboxResult;
			try {
				synced = await sync(ctx, {
					messageboxUrl,
					...(opts.overlayFor ? { overlayFor: opts.overlayFor } : {}),
				});
			} catch (error) {
				logFailure("inbox", { messageboxUrl }, error);
				result.failed += 1;
				continue;
			}
			if (synced.error) {
				// A listing that failed, or acknowledgements refused after the
				// messages were taken (they merge and are acknowledged next run).
				logFailure(
					"inbox",
					{
						messageboxUrl,
						received: synced.received.length,
						skipped: synced.skipped.length,
					},
					new Error(synced.error),
				);
				result.failed += 1;
			}
			result.processed += synced.received.length;
			for (const receipt of synced.received) {
				result.assetIds.push(...receipt.assetIds);
			}
			for (const skip of synced.skipped) {
				result.waiting += 1;
				// A message waits in its box until it can be taken: logged once.
				if (!firstTimeWaiting(`${messageboxUrl}:${skip.messageId}`)) continue;
				if (!opts.overlayFor && skip.reason === OVERLAY_REQUIRED) {
					console.warn(
						"[handles] 1Color delivery left in the box: this chain has no 1Color overlay",
						{ messageboxUrl, messageId: skip.messageId },
					);
				} else {
					logFailure(
						"message",
						{ messageboxUrl, messageId: skip.messageId },
						new Error(skip.reason),
					);
				}
			}
		}
		result.assetIds = [...new Set(result.assetIds)];
		return result;
	};

	return () => {
		if (running) return running;
		const current = run().finally(() => {
			if (running === current) running = null;
		});
		running = current;
		return current;
	};
}
