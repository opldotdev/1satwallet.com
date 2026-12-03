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
import {
	type HandleResolution,
	parseHandle,
	resolveHandle,
	TxoClient,
} from "@1sat/client";
import { HANDLE_CERT_TYPE, normalizeOutpoint } from "@1sat/types";
import {
	Certificate,
	MasterCertificate,
	Utils,
	type WalletInterface,
} from "@bsv/sdk";
import { type Chain, endpointsOf } from "@/lib/chain-endpoints";
import { reportDiagnostic } from "@/lib/runtime-diagnostics";
import { messageboxBaseUrl } from "./messagebox-url";

/** A BRC-169 handle certificate held in the wallet, with its fields decrypted. */
export interface HeldHandle {
	handle: string;
	domain: string;
	certifier: string;
	serialNumber: string;
	certificate?: Certificate;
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

const PRIMARY_TYPE = "myjPvkwiyYPEpN5LrLLePQFYA7R6ES8TqTFGOAYg/V0=";
const DISABLED_REVOCATION = `${"0".repeat(64)}.0`;
const CERTIFICATE_PAGE_SIZE = 10;

type HandleWallet = Pick<WalletInterface, "listCertificates" | "decrypt">;

function certificateOf(raw: Record<string, unknown>): Certificate {
	const { type, serialNumber, subject, certifier, signature, fields } = raw;
	const revocation = raw.revocationOutpoint;
	const outpoint =
		typeof revocation === "object" &&
		revocation !== null &&
		"txid" in revocation &&
		"vout" in revocation
			? `${revocation.txid}.${revocation.vout}`
			: revocation === "0".repeat(64)
				? DISABLED_REVOCATION
				: revocation;
	if (
		typeof type !== "string" ||
		typeof serialNumber !== "string" ||
		typeof subject !== "string" ||
		typeof certifier !== "string" ||
		typeof signature !== "string" ||
		typeof outpoint !== "string" ||
		!/^[0-9a-f]{64}\.\d+$/i.test(outpoint) ||
		!fields ||
		typeof fields !== "object" ||
		Object.values(fields).some((field) => typeof field !== "string")
	)
		throw new Error("Invalid handle certificate");
	return new Certificate(
		type,
		serialNumber,
		subject,
		certifier,
		outpoint,
		fields as Record<string, string>,
		signature,
	);
}

async function readHandleCertificates(wallet: HandleWallet, types: string[]) {
	const handles: HeldHandle[] = [];
	const designations: HeldHandle[] = [];
	const failures: Error[] = [];
	for (let offset = 0; ; ) {
		const { certificates, totalCertificates } = await wallet.listCertificates({
			types,
			certifiers: [],
			offset,
			limit: CERTIFICATE_PAGE_SIZE,
		});
		for (const raw of certificates) {
			try {
				const certificate = certificateOf({ ...raw });
				if (
					!types.includes(certificate.type) ||
					!(await certificate.verify())
				) {
					throw new Error("The certificate signature or type is invalid");
				}
				const fields = await MasterCertificate.decryptFields(
					wallet as WalletInterface,
					raw.keyring ?? {},
					certificate.fields,
					certificate.certifier,
				);
				if (!fields.handle || !fields.domain) {
					throw new Error("The certificate has no handle or domain field");
				}
				const binding = {
					handle: fields.handle.toLowerCase(),
					domain: fields.domain.toLowerCase(),
					certifier: certificate.certifier,
					serialNumber: certificate.serialNumber,
					certificate,
				};
				(certificate.type === PRIMARY_TYPE ? designations : handles).push(
					binding,
				);
			} catch (error) {
				logFailure(
					"read-certificate",
					{ serialNumber: raw.serialNumber },
					error,
				);
				failures.push(
					new Error(`Could not read handle certificate ${raw.serialNumber}`, {
						cause: error,
					}),
				);
			}
		}
		offset += certificates.length;
		if (certificates.length === 0 && offset < totalCertificates) {
			throw new Error("The wallet returned an incomplete certificate list");
		}
		// Some older storage providers report only the size of a full page.
		if (
			certificates.length < CERTIFICATE_PAGE_SIZE &&
			offset >= totalCertificates
		)
			break;
	}
	return { handles, designations, failures };
}

/** Callers that require a complete handle list get an error for a partial read. */
export async function listHandles(wallet: HandleWallet): Promise<HeldHandle[]> {
	const { handles, failures } = await readHandleCertificates(wallet, [
		HANDLE_CERT_TYPE,
	]);
	if (failures.length)
		throw new AggregateError(
			failures,
			"Some handle certificates could not be read",
		);
	return handles;
}

/** Resolves one of the account's own handles. */
export type OwnHandleResolver = (
	handle: string,
	held?: HeldHandle,
) => Promise<HandleResolution>;

function assertRequestedHandle(
	requested: string,
	resolution: HandleResolution,
): void {
	const { handle, domain } = parseHandle(requested);
	if (
		resolution.handle?.toLowerCase() !== handle ||
		resolution.domain?.toLowerCase() !== domain
	) {
		throw new Error(
			`The resolver returned a different handle than ${requested}`,
		);
	}
	if (resolution.revoked !== false)
		throw new Error(
			`The handle ${requested} is revoked or its status is unknown`,
		);
}

async function hasUnspentRevocationOutput(
	outpoint: string,
	chain: Chain,
): Promise<boolean> {
	const output = await new TxoClient(endpointsOf(chain).services).get(
		outpoint,
		{ spend: true },
	);
	if (normalizeOutpoint(output.outpoint) !== normalizeOutpoint(outpoint)) {
		throw new Error("The certificate revocation output could not be verified");
	}
	return !output.spend;
}

async function checkRevocation(outpoint: string, chain: Chain): Promise<void> {
	if (!(await hasUnspentRevocationOutput(outpoint, chain))) {
		throw new Error("The handle certificate is revoked");
	}
}

export async function resolveVerifiedHandle(
	requested: string,
	chain: Chain,
	held?: HeldHandle,
	deps: { fetch?: typeof fetch; checkRevocation?: typeof checkRevocation } = {},
): Promise<HandleResolution> {
	const { handle, domain } = parseHandle(requested);
	if (
		!/^[a-z0-9](?:[a-z0-9._-]{0,62}[a-z0-9])?$/.test(handle) ||
		domain.length > 253 ||
		domain
			.split(".")
			.some((label) => !/^[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?$/.test(label))
	)
		throw new Error("Invalid fully qualified handle");
	const manifestUrl = `https://${domain}/manifest.json`;
	let certifier: unknown;
	const response = await resolveHandle(requested, {
		fetch: async (input, init) => {
			const url = new URL(input instanceof Request ? input.url : input);
			if (url.protocol !== "https:" || url.username || url.password) {
				throw new Error(
					"The handle resolver requires HTTPS without credentials",
				);
			}
			const result = await (deps.fetch ?? fetch)(input, {
				...init,
				redirect: "error",
				signal: AbortSignal.timeout(10_000),
			});
			if (url.href === manifestUrl && result.ok) {
				certifier = (await result.clone().json())?.metanet?.trust?.publicKey;
			}
			return result;
		},
	});
	assertRequestedHandle(requested, response);
	const cert = certificateOf(response.certificate);
	if (
		cert.type !== HANDLE_CERT_TYPE ||
		cert.subject.toLowerCase() !== response.identityKey.toLowerCase() ||
		typeof certifier !== "string" ||
		certifier.toLowerCase() !== cert.certifier.toLowerCase() ||
		(held && held.certifier.toLowerCase() !== cert.certifier.toLowerCase()) ||
		!(await cert.verify())
	)
		throw new Error(
			"The handle certificate could not be verified against the manifest",
		);
	// A held certificate can bind encrypted fields. Its verified signature
	// matches the resolution only when the signed certificate is the same.
	const heldCert = held?.certificate;
	const heldMatches =
		heldCert &&
		heldCert.signature === cert.signature &&
		heldCert.serialNumber === cert.serialNumber &&
		heldCert.subject === cert.subject &&
		heldCert.revocationOutpoint === cert.revocationOutpoint &&
		heldCert.fields.handle === cert.fields.handle &&
		heldCert.fields.domain === cert.fields.domain;
	const publicMatches =
		cert.fields.handle === Utils.toBase64(Utils.toArray(handle, "utf8")) &&
		cert.fields.domain === Utils.toBase64(Utils.toArray(domain, "utf8"));
	if (!heldMatches && !publicMatches)
		throw new Error("The certificate names a different or unverifiable handle");
	const messagebox = messageboxBaseUrl(response.messagebox);
	await (deps.checkRevocation ?? checkRevocation)(
		cert.revocationOutpoint,
		chain,
	);
	return { ...response, messagebox };
}

/** Keep verified lookups for at most their TTL and the 60-second revocation window. */
export function createOwnHandleResolver(
	opts: {
		resolveHandle?: OwnHandleResolver;
		now?: () => number;
		chain?: Chain;
	} = {},
): OwnHandleResolver {
	const resolve: OwnHandleResolver =
		opts.resolveHandle ??
		((handle, held) => {
			if (!opts.chain) throw new Error("Handle resolution requires a chain");
			return resolveVerifiedHandle(handle, opts.chain, held);
		});
	const now = opts.now ?? Date.now;
	const cache = new Map<
		string,
		{ resolution: HandleResolution; expiresAt: number }
	>();
	return async (handle, held) => {
		const key = `${handle}:${held?.certificate?.signature ?? ""}`;
		const cached = cache.get(key);
		if (cached && now() < cached.expiresAt) return cached.resolution;
		cache.delete(key);
		const resolution = await resolve(handle, held);
		if (resolution.ttl > 0) {
			cache.set(key, {
				resolution,
				expiresAt: now() + Math.min(resolution.ttl, 60) * 1000,
			});
		}
		return resolution;
	};
}

const ownResolvers = {
	main: createOwnHandleResolver({ chain: "main" }),
	test: createOwnHandleResolver({ chain: "test" }),
};

const excludedDomain = (chain: Chain) =>
	endpointsOf(chain === "main" ? "test" : "main").handleDomain;

export function primaryFirst(
	held: readonly Pick<HeldHandle, "handle" | "domain">[],
	chain: Chain,
	primary: string | null = null,
): string[] {
	const handles = [
		...new Set(
			held
				.filter((h) => h.domain.toLowerCase() !== excludedDomain(chain))
				.map((h) => formatHandle(h).toLowerCase()),
		),
	];
	if (!primary || !handles.includes(primary)) return handles;
	return [primary, ...handles.filter((h) => h !== primary)];
}

export interface AccountMessageboxes {
	handles: string[];
	own: string | null;
	hosts: string[];
	unresolved: string[];
	/** Certificate read failures are distinct from unresolvable handles. */
	certificateFailures?: Error[];
	/** Verified handles the holder can choose between in this wallet. */
	choices?: string[];
	selectedChoice?: string;
}

export const receivingHandleKey = (chain: Chain, identityKey: string) =>
	`wallet-receiving-handle:${chain}:${identityKey}`;

export async function messageboxesOf(
	held: readonly HeldHandle[],
	chain: Chain,
	identityKey: string,
	resolve: OwnHandleResolver = ownResolvers[chain],
	options: {
		designations?: readonly string[];
		choice?: string | null;
		certificateFailures?: Error[];
	} = {},
): Promise<AccountMessageboxes> {
	const handles = primaryFirst(held, chain);
	const unresolved: string[] = [];
	const boxes = new Map<string, string>();
	for (const handle of handles) {
		try {
			const binding = held.find(
				(h) => formatHandle(h).toLowerCase() === handle,
			);
			if (
				binding?.certificate &&
				binding.certificate.subject.toLowerCase() !== identityKey.toLowerCase()
			) {
				throw new Error("The held certificate belongs to another identity key");
			}
			const resolution = await resolve(handle, binding);
			assertRequestedHandle(handle, resolution);
			if (resolution.identityKey?.toLowerCase() !== identityKey.toLowerCase()) {
				throw new Error("The handle resolves to another identity key");
			}
			boxes.set(handle, messageboxBaseUrl(resolution.messagebox));
		} catch (error) {
			logFailure("resolve", { handle }, error);
			unresolved.push(handle);
		}
	}
	const failures = options.certificateFailures ?? [];
	const designated = [
		...new Set(
			options.designations?.filter((handle) => handles.includes(handle)),
		),
	];
	const chosen =
		options.choice && boxes.has(options.choice) ? options.choice : null;
	const primary =
		failures.length > 0
			? null
			: designated.length === 1
				? designated[0]
				: (chosen ?? (handles.length === 1 ? handles[0] : null));
	const ordered = primaryFirst(held, chain, primary);
	return {
		handles: ordered,
		own: primary ? (boxes.get(primary) ?? null) : null,
		hosts: [
			...new Set(
				ordered.flatMap((h) => {
					const box = boxes.get(h);
					return box ? [box] : [];
				}),
			),
		],
		unresolved,
		...(failures.length > 0 && { certificateFailures: failures }),
		...(designated.length !== 1 &&
			!failures.length &&
			handles.length > 1 &&
			boxes.size > 0 && {
				choices: [...boxes.keys()],
				...(chosen && { selectedChoice: chosen }),
			}),
	};
}

export async function accountMessageboxes<
	W extends HandleWallet & Pick<WalletInterface, "getPublicKey">,
>(
	wallet: W,
	chain: Chain,
	opts: {
		listHandles?: (wallet: W) => Promise<HeldHandle[]>;
		resolve?: OwnHandleResolver;
	} = {},
): Promise<AccountMessageboxes> {
	const { handles, designations, failures } = opts.listHandles
		? {
				handles: await opts.listHandles(wallet),
				designations: [],
				failures: [],
			}
		: await readHandleCertificates(wallet, [HANDLE_CERT_TYPE, PRIMARY_TYPE]);
	if (handles.length === 0) {
		return {
			handles: [],
			own: null,
			hosts: [],
			unresolved: [],
			...(failures.length && { certificateFailures: failures }),
		};
	}
	const { publicKey } = await wallet.getPublicKey({ identityKey: true });
	const eligible = new Set(primaryFirst(handles, chain));
	const verifiedDesignations: string[] = [];
	for (const designation of designations) {
		const handle = formatHandle(designation);
		if (!eligible.has(handle)) continue;
		const cert = designation.certificate;
		if (
			cert?.subject.toLowerCase() !== publicKey.toLowerCase() ||
			cert.certifier.toLowerCase() !== publicKey.toLowerCase()
		) {
			const error = new Error(
				"The primary designation is not self-issued by this wallet",
			);
			logFailure("primary-designation", { handle }, error);
			failures.push(error);
			continue;
		}
		try {
			if (
				cert.revocationOutpoint !== DISABLED_REVOCATION &&
				!(await hasUnspentRevocationOutput(cert.revocationOutpoint, chain))
			)
				continue;
			verifiedDesignations.push(handle);
		} catch (error) {
			logFailure("primary-designation", { handle }, error);
			failures.push(
				new Error("Could not verify the primary designation", { cause: error }),
			);
		}
	}
	return messageboxesOf(handles, chain, publicKey, opts.resolve, {
		designations: verifiedDesignations,
		choice:
			typeof localStorage === "undefined"
				? null
				: localStorage.getItem(receivingHandleKey(chain, publicKey)),
		certificateFailures: failures,
	});
}

/** Read each verified box in receiving order, keeping per-box failures visible. */
export async function syncResolvedInboxes(
	boxes: AccountMessageboxes,
	inbox: "paymail" | "cosign",
	read: (url: string) => Promise<{ processed: number; failed: number }>,
) {
	let processed = 0;
	let failed =
		boxes.unresolved.length + (boxes.certificateFailures?.length ?? 0);
	for (const url of boxes.hosts) {
		try {
			const result = await read(url);
			processed += result.processed;
			failed += result.failed;
		} catch (error) {
			logFailure(`inbox.${inbox}`, { messageboxUrl: url }, error);
			failed += 1;
		}
	}
	return { processed, failed };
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
					chain: ctx.chain,
				})
			: ownResolvers[ctx.chain];
	let running: Promise<HandleInboxSyncResult> | null = null;

	const run = async (): Promise<HandleInboxSyncResult> => {
		const boxes = await accountMessageboxes(ctx.wallet, ctx.chain, {
			listHandles: opts.listHandles,
			resolve,
		});
		const result: HandleInboxSyncResult = {
			processed: 0,
			failed:
				boxes.unresolved.length + (boxes.certificateFailures?.length ?? 0),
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
