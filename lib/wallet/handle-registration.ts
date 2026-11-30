/**
 * In-app BRC-169 handle registration for the built-in wallet: a port of iOS
 * `HandleRegistration` and `HandleHost`, on the chain's handle host
 * (`handleHostKindOf`):
 *
 * - Both chains: a skein host (opldotdev/1sat-accounts `registerHandle` and
 *   `register`, with the signed text skein-onboard checks), found by BRC-169
 *   discovery from the handle domain's `manifest.json` (1sat.app on mainnet,
 *   registering at id.1sat.app; testnet.1sat.app on testnet, its own host):
 *   the registrar is the origin of `metanet.handles.resolve`, the certifier
 *   `metanet.trust.publicKey` (`handleHostOf`). `POST
 *   <origin>/account/register {username, identityKey, signature}`, answered
 *   with `{handle, domain, certificate, keyringForSubject}`. skein-onboard
 *   enforces the rules: one handle per account, names of at least
 *   `HANDLE_MIN_LENGTH` characters.
 * - The wallet-server path, TS `AccountClient.register` from 1sat-sdk
 *   `packages/wallet-server/src/accounts/client.ts` (`POST /account/register
 *   {username}` to an account host, answered with a direct certificate), is
 *   kept for a host passed in `deps.host`; no chain uses it by default.
 *
 * Either way: check a name with the handle host's resolver, read the
 * certifier from a BRC-169 manifest, post over BRC-103 authentication,
 * check the certificate in the answer against that certifier, and file it in the wallet with a direct
 * `acquireCertificate`. Registration is permanent and one per account.
 */

import { resolveHandle } from "@1sat/client";
import { HANDLE_CERT_TYPE } from "@1sat/types";
import {
	AuthFetch,
	Certificate,
	MasterCertificate,
	PublicKey,
	Utils,
	type WalletInterface,
} from "@bsv/sdk";
import { type Chain, endpointsOf } from "@/lib/chain-endpoints";
import { reportDiagnostic } from "@/lib/runtime-diagnostics";
import {
	formatHandle,
	type HeldHandle,
	listHandles,
} from "@/lib/wallet/handles";

/** The shortest new handle: skein-onboard reserves names of 3 or fewer. */
export const HANDLE_MIN_LENGTH = 4;
export const HANDLE_MAX_LENGTH = 63;

export const HANDLE_USERNAME_RULES = `A handle is ${HANDLE_MIN_LENGTH} to ${HANDLE_MAX_LENGTH} lowercase letters, digits and hyphens, and does not start or end with a hyphen.`;

const HANDLE_GRAMMAR = /^[a-z0-9]([a-z0-9-]*[a-z0-9])?$/;

function normalizeWithin(input: string, minimum: number): string | null {
	const name = input.trim().toLowerCase();
	return name.length >= minimum &&
		name.length <= HANDLE_MAX_LENGTH &&
		HANDLE_GRAMMAR.test(name)
		? name
		: null;
}

/**
 * A new handle as the user typed it: trimmed, lowercased, checked against the
 * host's grammar and `HANDLE_MIN_LENGTH` to `HANDLE_MAX_LENGTH` characters.
 */
export const normalizeHandleUsername = (input: string): string | null =>
	normalizeWithin(input, HANDLE_MIN_LENGTH);

/**
 * The grammar alone, 1 to `HANDLE_MAX_LENGTH` characters: only for
 * re-registering a name the host says is already this account's, which may
 * predate the length rule. New names always go through
 * `normalizeHandleUsername`.
 */
export const normalizeOwnHandle = (input: string): string | null =>
	normalizeWithin(input, 1);

/**
 * Whether the account already holds its one handle at the chain's handle
 * domain (iOS `accountHandleState`). A handle at another domain doesn't
 * count.
 */
export type AccountHandleState =
	| { kind: "none" }
	| { kind: "holds"; handle: string };

export function accountHandleState(
	held: readonly Pick<HeldHandle, "handle" | "domain">[],
	domain: string,
): AccountHandleState {
	const here = held.find((h) => h.domain === domain);
	return here
		? { kind: "holds", handle: formatHandle(here) }
		: { kind: "none" };
}

export type HandleAvailability =
	| { kind: "invalid" }
	| { kind: "available"; handle: string }
	| { kind: "yours"; handle: string }
	| { kind: "taken"; handle: string }
	| { kind: "unknown"; handle: string };

export function availabilityMessage(availability: HandleAvailability): string {
	switch (availability.kind) {
		case "invalid":
			return HANDLE_USERNAME_RULES;
		case "available":
			return `${availability.handle} is available.`;
		case "yours":
			return `${availability.handle} is already this account's. Registering again fetches its certificate.`;
		case "taken":
			return `${availability.handle} is taken.`;
		case "unknown":
			return `${availability.handle} couldn't be checked here. You can still register it: the host refuses a name that is taken.`;
	}
}

/** A name can be registered unless it is invalid or someone else holds it. */
export const allowsRegistration = (a: HandleAvailability | null): boolean =>
	a !== null && a.kind !== "invalid" && a.kind !== "taken";

type Fetch = typeof fetch;

/** How long one request to a handle host may take before it is abandoned. */
export const HANDLE_HOST_TIMEOUT_MS = 10_000;

/** `base`, with every request aborted after `ms` (on top of any caller signal). */
function timed(base: Fetch, ms: number): Fetch {
	return ((url, init) => {
		const deadline = AbortSignal.timeout(ms);
		const signal = init?.signal
			? AbortSignal.any([init.signal, deadline])
			: deadline;
		return base(url, { ...init, signal });
	}) as Fetch;
}

/**
 * Asks the handle host's BRC-169 resolver for `@name@<domain>`. The host
 * doesn't resolve a name nobody holds, so a 404 from its resolve endpoint
 * (not from the manifest) means available.
 */
export async function checkHandleAvailability(
	input: string,
	chain: Chain,
	identityKey: string,
	deps: { fetch?: Fetch; timeoutMs?: number } = {},
): Promise<HandleAvailability> {
	const username = normalizeHandleUsername(input);
	if (!username) return { kind: "invalid" };
	const handle = formatHandle({
		handle: username,
		domain: endpointsOf(chain).handleDomain,
	});
	const base = timed(
		deps.fetch ?? fetch,
		deps.timeoutMs ?? HANDLE_HOST_TIMEOUT_MS,
	);
	let last: { url: string; status: number } | null = null;
	const recording: Fetch = (async (url, init) => {
		const response = await base(url, init);
		last = { url: String(url), status: response.status };
		return response;
	}) as Fetch;
	try {
		const resolution = await resolveHandle(handle, { fetch: recording });
		return resolution.identityKey.toLowerCase() === identityKey.toLowerCase()
			? { kind: "yours", handle }
			: { kind: "taken", handle };
	} catch (error) {
		const final = last as { url: string; status: number } | null;
		if (
			final?.status === 404 &&
			!new URL(final.url).pathname.endsWith("/manifest.json")
		) {
			return { kind: "available", handle };
		}
		console.error("[handles] availability check failed", { chain, error });
		return { kind: "unknown", handle };
	}
}

export class HandleRegistrationError extends Error {
	/** `accountHasHandle`: the host says this account already has `existing`. */
	readonly code?: "accountHasHandle";
	/** The account's own handle name, with `accountHasHandle`. */
	readonly existing?: string;
	constructor(
		message: string,
		options?: {
			cause?: unknown;
			code?: "accountHasHandle";
			existing?: string;
		},
	) {
		super(message, options);
		this.name = "HandleRegistrationError";
		this.code = options?.code;
		this.existing = options?.existing;
	}
}

export const accountHasHandleMessage = (existing: string, domain: string) =>
	`This account already has ${formatHandle({ handle: existing, domain })}. Each account gets one handle.`;

/**
 * Which kind of host a chain's handles are registered on (iOS
 * `HandleHostKind.for`): both chains' handles (`@…@1sat.app`,
 * `@…@testnet.1sat.app`) come from a skein host, found from the domain's
 * BRC-169 `manifest.json` (`handleHostOf`). `walletServer` is the older
 * wallet-server account host, reachable only through `deps.host`.
 */
export type HandleHostKind =
	| { kind: "walletServer"; accounts: string; domain: string }
	| { kind: "skein"; domain: string };

export function handleHostKindOf(chain: Chain): HandleHostKind {
	return { kind: "skein", domain: endpointsOf(chain).handleDomain };
}

/**
 * `metanet.trust.publicKey` from a manifest, as a compressed key. Null when
 * it names none that parses.
 */
function manifestCertifier(body: unknown): string | null {
	const metanet = (body as { metanet?: unknown } | null)?.metanet as
		| { trust?: { publicKey?: unknown } }
		| undefined;
	const hex = metanet?.trust?.publicKey;
	if (typeof hex !== "string") return null;
	try {
		return PublicKey.fromString(hex).toString();
	} catch (error) {
		console.error("[handles] the manifest's certifier key doesn't parse", {
			error,
		});
		return null;
	}
}

const unknownCertifier = (name: string) =>
	`${name} doesn't say which key certifies its handles, so the certificate couldn't be checked. Try again later.`;

/**
 * The key that certifies the wallet-server's handles: the `manifest.json`
 * `metanet.trust.publicKey` of its accounts host (iOS `HandleHost.discover`,
 * `.walletServer`).
 */
export async function certifierKeyOf(
	accounts: string,
	deps: { fetch?: Fetch } = {},
): Promise<string> {
	const origin = accounts.replace(/\/$/, "");
	const name = new URL(origin).host;
	let body: unknown;
	try {
		const response = await (deps.fetch ?? fetch)(`${origin}/manifest.json`);
		if (!response.ok) throw new Error(`manifest ${response.status}`);
		body = await response.json();
	} catch (error) {
		throw new HandleRegistrationError(unknownCertifier(name), {
			cause: error,
		});
	}
	const key = manifestCertifier(body);
	if (!key) throw new HandleRegistrationError(unknownCertifier(name));
	return key;
}

/** Where BRC-169 (section 5.1) has a domain publish its manifest. */
export const HANDLE_MANIFEST_PATH = "/manifest.json";

/** The BRC-169 major version this wallet reads (`metanet.handles.version`). */
const HANDLES_MAJOR_VERSION = "1";

const COMPRESSED_KEY = /^0[23][0-9a-fA-F]{64}$/;

/** Where a handle domain's handles are registered, and who certifies them. */
export interface HandleHost {
	/** Scheme, host and port of the registrar: `POST <origin>/account/register`. */
	origin: string;
	/** `metanet.trust.publicKey`, compressed: the only key its certificates may be from. */
	certifier: string;
}

/**
 * The handle host of `domain`, from its BRC-169 manifest at
 * `https://<domain>/manifest.json` (section 5.1): the certifier is
 * `metanet.trust.publicKey` (a handle certificate's certifier MUST equal it),
 * and the registrar is the origin of `metanet.handles.resolve`, else of the
 * default resolver `https://<domain>/.well-known/metanet-handles/resolve`,
 * that is `https://<domain>`. A manifest without `metanet.handles` offers no
 * handles. Nothing is registered unless all of it reads.
 */
export async function handleHostOf(
	domain: string,
	deps: { fetch?: Fetch } = {},
): Promise<HandleHost> {
	const manifest = `https://${domain}${HANDLE_MANIFEST_PATH}`;
	const unreachable = (reason: string) =>
		`Couldn't reach ${domain} to find where its handles are registered (${reason}), so nothing was registered. Try again later.`;
	let response: Response;
	try {
		response = await timed(
			deps.fetch ?? fetch,
			HANDLE_HOST_TIMEOUT_MS,
		)(manifest);
	} catch (error) {
		console.error("[handles] reading the handle domain's manifest failed", {
			manifest,
			error,
		});
		throw new HandleRegistrationError(unreachable("the request failed"), {
			cause: error,
		});
	}
	if (!response.ok) {
		const text = await response.text().catch((error: unknown) => {
			console.error("[handles] reading a refused manifest failed", { error });
			return "";
		});
		console.error("[handles] the handle domain's manifest was refused", {
			manifest,
			status: response.status,
			body: text.slice(0, 2_000),
		});
		throw new HandleRegistrationError(
			// Only "not found" and "gone" say there is no manifest; a 403, 429
			// or 5xx is a host that can't be read right now.
			response.status === 404 || response.status === 410
				? `${domain} publishes no handle manifest (HTTP ${response.status}), so nothing was registered.`
				: unreachable(`it answered HTTP ${response.status}`),
		);
	}
	let body: unknown;
	try {
		body = await response.json();
	} catch (error) {
		console.error("[handles] the handle domain's manifest isn't JSON", {
			manifest,
			error,
		});
		throw new HandleRegistrationError(
			`${domain}'s manifest can't be read, so nothing was registered.`,
			{ cause: error },
		);
	}
	const metanet = (body as { metanet?: unknown } | null)?.metanet as
		| { trust?: { publicKey?: unknown }; handles?: unknown }
		| undefined;
	const handles = metanet?.handles;
	if (!handles || typeof handles !== "object" || Array.isArray(handles)) {
		console.error("[handles] the handle domain's manifest offers no handles", {
			manifest,
			body,
		});
		throw new HandleRegistrationError(
			`${domain} doesn't offer handles, so nothing was registered.`,
		);
	}
	const { version, resolve } = handles as {
		version?: unknown;
		resolve?: unknown;
	};
	// A string, as the resolver reads it: a domain whose handles can't resolve isn't registered at.
	const major = typeof version === "string" ? version.split(".")[0] : null;
	if (major !== HANDLES_MAJOR_VERSION) {
		console.error(
			"[handles] the handle domain's manifest has another version",
			{
				manifest,
				version,
			},
		);
		throw new HandleRegistrationError(
			`${domain} offers handles in a version this wallet doesn't support (${typeof version === "string" ? version : (JSON.stringify(version) ?? "none")}), so nothing was registered.`,
		);
	}
	const hex = metanet?.trust?.publicKey;
	let certifier: string | null = null;
	if (typeof hex === "string" && COMPRESSED_KEY.test(hex)) {
		try {
			certifier = PublicKey.fromString(hex).toString();
		} catch (error) {
			console.error("[handles] the manifest's certifier key doesn't parse", {
				manifest,
				error,
			});
		}
	}
	if (!certifier) {
		console.error("[handles] the manifest names no handle certifier", {
			manifest,
			publicKey: hex,
		});
		throw new HandleRegistrationError(unknownCertifier(domain));
	}
	if (resolve === undefined) return { origin: `https://${domain}`, certifier };
	let resolver: URL | null = null;
	try {
		resolver = typeof resolve === "string" ? new URL(resolve) : null;
	} catch {
		resolver = null;
	}
	if (resolver?.protocol !== "https:" || !resolver.hostname) {
		console.error("[handles] the manifest's handle resolver isn't https", {
			manifest,
			resolve,
		});
		throw new HandleRegistrationError(
			`${domain}'s manifest names a handle resolver that isn't an https address, so nothing was registered.`,
		);
	}
	return { origin: resolver.origin, certifier };
}

/** The host's `DirectCertificate`: the arguments of a direct `acquireCertificate`. */
export interface DirectCertificate {
	type: string;
	certifier: string;
	acquisitionProtocol: "direct";
	fields: Record<string, string>;
	serialNumber: string;
	revocationOutpoint: string;
	signature: string;
	keyringRevealer: "certifier";
	keyringForSubject: Record<string, string>;
	subject: string;
}

type RegistrationWallet = Pick<
	WalletInterface,
	"acquireCertificate" | "listCertificates" | "decrypt" | "createSignature"
>;

export interface HandleRegistrationDeps {
	fetch?: Fetch;
	/** `POST /account/register` over BRC-103; answers the raw Response. */
	post?: (url: string, body: string) => Promise<Response>;
	listHandles?: typeof listHandles;
	/** The host to register on, in place of the chain's (`handleHostKindOf`). */
	host?: HandleHostKind;
}

export interface RegisterHandleOptions extends HandleRegistrationDeps {
	/**
	 * The name is one the host says is already this account's (its
	 * `accountHasHandle` refusal): only its grammar is checked, not the
	 * minimum length, so a short handle registered before the rule can still
	 * fetch its certificate.
	 */
	ownName?: boolean;
}

const BAD_CERTIFICATE =
	"The handle certificate from the host didn't check out, so it wasn't kept.";

function isDirectCertificate(value: unknown): value is DirectCertificate {
	if (!value || typeof value !== "object") return false;
	const c = value as Record<string, unknown>;
	const record = (v: unknown) =>
		!!v &&
		typeof v === "object" &&
		Object.values(v).every((x) => typeof x === "string");
	return (
		typeof c.type === "string" &&
		typeof c.certifier === "string" &&
		c.acquisitionProtocol === "direct" &&
		record(c.fields) &&
		typeof c.serialNumber === "string" &&
		typeof c.revocationOutpoint === "string" &&
		typeof c.signature === "string" &&
		c.keyringRevealer === "certifier" &&
		record(c.keyringForSubject) &&
		typeof c.subject === "string"
	);
}

export const REGISTRATION_TAKEN =
	"That handle is taken, or this account already has one. Nothing was registered.";
export const REGISTRATION_REFUSED_NAME = `The host refused that name. ${HANDLE_USERNAME_RULES}`;
/** The most of a host's own text shown to the user. */
export const HOST_TEXT_MAX = 120;

const UNREADABLE = "The handle host sent an answer this wallet can't read.";
const UNREACHABLE =
	"The handle host couldn't be reached. Nothing was registered. Try again.";

const nameMismatch = (requested: string, answered: string) =>
	`The host answered for ${answered} instead of ${requested}, so nothing was kept.`;
const noCertificate = (username: string) =>
	`The host registered ${username} but issued no handle certificate for it.`;

/**
 * A short message for a refused registration. Known statuses get fixed text;
 * any other host text (`AccountClient.send`'s `error`, else the body) is
 * shown cut to `HOST_TEXT_MAX` characters. The full body is logged.
 */
async function hostError(response: Response, chain: Chain): Promise<string> {
	const text = await response.text().catch((error: unknown) => {
		console.error("[handles] reading a refused registration failed", {
			chain,
			error,
		});
		return "";
	});
	console.error("[handles] registration refused", {
		chain,
		status: response.status,
		body: text,
	});
	if (response.status === 409) return REGISTRATION_TAKEN;
	if (response.status === 400) return REGISTRATION_REFUSED_NAME;
	let message = text;
	try {
		const parsed = JSON.parse(text) as { error?: unknown };
		if (typeof parsed.error === "string") message = parsed.error;
	} catch {}
	message = message.replace(/\s+/g, " ").trim();
	if (!message)
		return `The handle host refused the registration (${response.status}). Nothing was registered.`;
	return message.length > HOST_TEXT_MAX
		? `${message.slice(0, HOST_TEXT_MAX - 1)}…`
		: message;
}

/**
 * A skein host's refusal (iOS `rejected`). skein-onboard's 409s get fixed
 * text: `already registered as <name>` is this account's one handle
 * (`accountHasHandle`, with the name), `username <name> is taken` and
 * `username <name> is reserved…` refuse the name. Any other refusal is shown
 * in the host's own words (`AccountClient.send`'s `error`, else the body,
 * else `<path> <status>`), cut to `HOST_TEXT_MAX` characters. The full body
 * is logged.
 */
async function skeinRefusal(
	response: Response,
	context: { chain: Chain; origin: string; username: string; domain: string },
): Promise<HandleRegistrationError> {
	const { chain, origin, username, domain } = context;
	const text = await response.text().catch((error: unknown) => {
		console.error("[handles] reading a refused registration failed", {
			error,
		});
		return "";
	});
	console.error("[handles] registration refused", {
		chain,
		host: origin,
		status: response.status,
		body: text.slice(0, 2_000),
	});
	let message = text;
	try {
		const parsed = JSON.parse(text) as { error?: unknown };
		if (typeof parsed.error === "string") message = parsed.error;
	} catch {}
	message = message.replace(/\s+/g, " ").trim();
	if (response.status === 409) {
		const handle = formatHandle({ handle: username, domain });
		const held = /^already registered as ([a-z0-9-]{1,63})$/.exec(message);
		if (held) {
			return new HandleRegistrationError(
				accountHasHandleMessage(held[1], domain),
				{ code: "accountHasHandle", existing: held[1] },
			);
		}
		if (/^username .* is taken$/.test(message)) {
			return new HandleRegistrationError(
				`${handle} is taken. Try another name.`,
			);
		}
		if (/reserved/.test(message)) {
			return new HandleRegistrationError(
				username.length < HANDLE_MIN_LENGTH
					? `${handle} isn't available. Handles are at least ${HANDLE_MIN_LENGTH} characters.`
					: `${handle} isn't available. Try another name.`,
			);
		}
	}
	if (!message) message = `/account/register ${response.status}`;
	if (message.length > HOST_TEXT_MAX) {
		message = `${message.slice(0, HOST_TEXT_MAX - 1)}…`;
	}
	return new HandleRegistrationError(
		`The handle host refused the registration: ${message}`,
	);
}

const authPost =
	(wallet: RegistrationWallet) => (target: string, body: string) =>
		new AuthFetch(wallet as unknown as WalletInterface).fetch(target, {
			method: "POST",
			headers: { "Content-Type": "application/json" },
			body,
		});

/** The POST, with a host that can't be reached as a short message. */
async function postRegistration(
	url: string,
	body: string,
	wallet: RegistrationWallet,
	deps: HandleRegistrationDeps,
): Promise<Response> {
	try {
		return await (deps.post ?? authPost(wallet))(url, body);
	} catch (error) {
		console.error("[handles] posting the registration failed", { url, error });
		throw new HandleRegistrationError(UNREACHABLE, { cause: error });
	}
}

/**
 * Registers `input` at the chain's handle domain (or `deps.host`) and files
 * its certificate. The host's certifier key is read before anything is
 * posted, so nothing is registered whose certificate couldn't then be
 * checked. A certificate the wallet already holds is not filed again. With
 * `ownName`, `input` is the account's own handle, which may be shorter than
 * `HANDLE_MIN_LENGTH` (`normalizeOwnHandle`).
 */
export async function registerHandle(
	input: string,
	account: { wallet: RegistrationWallet; chain: Chain; identityKey: string },
	deps: RegisterHandleOptions = {},
): Promise<string> {
	const username = deps.ownName
		? normalizeOwnHandle(input)
		: normalizeHandleUsername(input);
	if (!username) throw new HandleRegistrationError(HANDLE_USERNAME_RULES);
	const host = deps.host ?? handleHostKindOf(account.chain);
	return host.kind === "skein"
		? registerAtSkeinHost(username, host.domain, account, deps)
		: registerAtWalletServer(username, host, account, deps);
}

/** `AccountClient.register({ username })` on a wallet-server (`deps.host`). */
async function registerAtWalletServer(
	username: string,
	host: { accounts: string; domain: string },
	account: { wallet: RegistrationWallet; chain: Chain; identityKey: string },
	deps: HandleRegistrationDeps,
): Promise<string> {
	const { chain, wallet } = account;
	const { domain } = host;
	const certifier = await certifierKeyOf(host.accounts, deps);

	const url = `${host.accounts.replace(/\/$/, "")}/account/register`;
	const response = await postRegistration(
		url,
		JSON.stringify({ username }),
		wallet,
		deps,
	);
	if (!response.ok) {
		throw new HandleRegistrationError(await hostError(response, chain));
	}
	let answer: Record<string, unknown>;
	try {
		answer = (await response.json()) as Record<string, unknown>;
	} catch (error) {
		throw new HandleRegistrationError(UNREADABLE, { cause: error });
	}
	if (typeof answer.username === "string" && answer.username !== username) {
		throw new HandleRegistrationError(nameMismatch(username, answer.username));
	}
	const cert = answer.certificate;
	if (cert === undefined) {
		throw new HandleRegistrationError(noCertificate(username));
	}
	if (!isDirectCertificate(cert)) {
		throw new HandleRegistrationError(UNREADABLE);
	}
	return verifyAndFile(cert, { username, domain, certifier }, account, deps);
}

/**
 * skein-onboard's registration signature: `createSignature` under
 * `[2, "skein register"]`, key ID the username, counterparty anyone, over the
 * UTF-8 text `register <username>@<domain>` (skein-onboard `registerText`,
 * skein `docs/MESSAGES.md` "Registering a handle"), with the account's own
 * key. DER bytes as hex.
 */
export async function skeinRegistrationSignature(
	wallet: Pick<WalletInterface, "createSignature">,
	username: string,
	domain: string,
): Promise<string> {
	const { signature } = await wallet.createSignature({
		protocolID: [2, "skein register"],
		keyID: username,
		counterparty: "anyone",
		data: Utils.toArray(`register ${username}@${domain}`, "utf8"),
	});
	return Utils.toHex(signature);
}

/**
 * The skein host's answer, `certificate` (the BRC-52 certificate with its
 * encrypted fields) and `keyringForSubject` beside it, as the direct
 * `acquireCertificate` 1sat-accounts `registerHandle` makes from it (iOS
 * `acquireRequest(fromSkeinCertificate:)`). It must be a handle certificate
 * whose subject is this account; its certifier is checked in `verifyAndFile`.
 */
export function directFromSkeinCertificate(
	certificate: Record<string, unknown>,
	keyringForSubject: unknown,
	identityKey: string,
): DirectCertificate {
	const subject = certificate.subject;
	if (
		certificate.type !== HANDLE_CERT_TYPE ||
		typeof subject !== "string" ||
		subject.toLowerCase() !== identityKey.toLowerCase()
	) {
		console.error("[handles] the skein certificate's type or subject differs", {
			type: certificate.type,
			subjectIsThisWallet:
				typeof subject === "string" &&
				subject.toLowerCase() === identityKey.toLowerCase(),
		});
		throw new HandleRegistrationError(BAD_CERTIFICATE);
	}
	const direct = {
		type: certificate.type,
		certifier: certificate.certifier,
		acquisitionProtocol: "direct",
		fields: certificate.fields,
		serialNumber: certificate.serialNumber,
		revocationOutpoint: certificate.revocationOutpoint,
		signature: certificate.signature,
		keyringRevealer: "certifier",
		keyringForSubject,
		subject,
	};
	if (!isDirectCertificate(direct)) {
		console.error("[handles] the skein certificate is missing parts", {
			certificate,
			hasKeyring: keyringForSubject !== undefined && keyringForSubject !== null,
		});
		throw new HandleRegistrationError(UNREADABLE);
	}
	return direct;
}

/**
 * The signed registration at the handle domain's skein host, under the
 * handle domain itself. A wallet that already holds a certificate for this
 * handle at that domain from the manifest's certifier, whatever its serial, has it registered: nothing is posted. A
 * skein host issues a new serial on every registration of the same key and
 * name, so posting again would file a second certificate for one handle.
 */
async function registerAtSkeinHost(
	username: string,
	handleDomain: string,
	account: { wallet: RegistrationWallet; chain: Chain; identityKey: string },
	deps: HandleRegistrationDeps,
): Promise<string> {
	const { chain, identityKey, wallet } = account;
	const { origin, certifier } = await handleHostOf(handleDomain, deps);
	const domain = handleDomain;
	const handle = formatHandle({ handle: username, domain });

	try {
		const held = await (deps.listHandles ?? listHandles)(wallet);
		if (
			held.some(
				(h) =>
					h.handle === username &&
					h.domain === domain &&
					h.certifier.toLowerCase() === certifier,
			)
		) {
			return handle;
		}
	} catch (error) {
		// A listing that fails reads as none, so the host is asked.
		console.error(
			"[handles] listing this account's handles before registering failed",
			{
				chain,
				error,
			},
		);
	}

	let signature: string;
	try {
		signature = await skeinRegistrationSignature(wallet, username, domain);
	} catch (error) {
		console.error("[handles] signing the registration failed", {
			chain,
			error,
		});
		throw new HandleRegistrationError(
			"This wallet couldn't sign the registration. Nothing was registered.",
			{ cause: error },
		);
	}
	const response = await postRegistration(
		`${origin}/account/register`,
		JSON.stringify({ username, identityKey, signature }),
		wallet,
		deps,
	);
	// 1sat-accounts `register` takes 200 only.
	if (response.status !== 200) {
		throw await skeinRefusal(response, { chain, origin, username, domain });
	}
	const text = await response.text().catch((error: unknown) => {
		console.error("[handles] reading the registration answer failed", {
			error,
		});
		return "";
	});
	let parsed: unknown;
	try {
		parsed = JSON.parse(text);
	} catch {
		parsed = null;
	}
	if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) {
		console.error("[handles] the registration answer is not a JSON object", {
			chain,
			host: origin,
			body: text.slice(0, 2_000),
		});
		throw new HandleRegistrationError(UNREADABLE);
	}
	const answer = parsed as Record<string, unknown>;
	if (typeof answer.handle === "string" && answer.handle !== username) {
		throw new HandleRegistrationError(nameMismatch(username, answer.handle));
	}
	if (typeof answer.domain === "string" && answer.domain !== domain) {
		console.error("[handles] the registration answer names another domain", {
			chain,
			expected: domain,
			answered: answer.domain,
		});
		throw new HandleRegistrationError(BAD_CERTIFICATE);
	}
	const certificate = answer.certificate;
	if (
		!certificate ||
		typeof certificate !== "object" ||
		Array.isArray(certificate)
	) {
		throw new HandleRegistrationError(noCertificate(username));
	}
	const cert = directFromSkeinCertificate(
		certificate as Record<string, unknown>,
		answer.keyringForSubject,
		identityKey,
	);
	return verifyAndFile(cert, { username, domain, certifier }, account, deps);
}

/**
 * What the toolbox's direct acquire checks, plus: from the host's published
 * certifier, naming the handle just asked for at the host's domain. Then the
 * certificate is filed, unless the wallet already holds it.
 */
async function verifyAndFile(
	cert: DirectCertificate,
	expected: { username: string; domain: string; certifier: string },
	account: { wallet: RegistrationWallet; chain: Chain; identityKey: string },
	deps: HandleRegistrationDeps,
): Promise<string> {
	const { chain, identityKey, wallet } = account;
	const { username, domain, certifier } = expected;
	const handle = formatHandle({ handle: username, domain });
	try {
		if (
			cert.type !== HANDLE_CERT_TYPE ||
			cert.certifier.toLowerCase() !== certifier.toLowerCase() ||
			cert.subject.toLowerCase() !== identityKey.toLowerCase()
		) {
			throw new Error("type, certifier or subject differs");
		}
		const verified = await new Certificate(
			cert.type,
			cert.serialNumber,
			cert.subject,
			cert.certifier,
			cert.revocationOutpoint,
			cert.fields,
			cert.signature,
		).verify();
		if (!verified) throw new Error("signature does not verify");
		const fields = await MasterCertificate.decryptFields(
			wallet as unknown as WalletInterface,
			cert.keyringForSubject,
			cert.fields,
			cert.certifier,
		);
		if (fields.handle !== username || fields.domain !== domain) {
			throw new Error("the certificate names another handle");
		}
	} catch (error) {
		reportDiagnostic({
			category: "action",
			code: "action.failed",
			operation: "wallet.handles.register-verify",
			recoverable: true,
		});
		console.error("[handles] registration certificate refused", {
			chain,
			serialNumber: cert.serialNumber,
			error,
		});
		throw new HandleRegistrationError(BAD_CERTIFICATE, { cause: error });
	}

	const list = deps.listHandles ?? listHandles;
	const isHeld = async () => {
		try {
			return (await list(wallet)).some(
				(h) =>
					h.serialNumber === cert.serialNumber &&
					h.certifier.toLowerCase() === cert.certifier.toLowerCase(),
			);
		} catch (error) {
			// A listing that fails reads as not held; storage has the last word.
			console.error("[handles] listing this account's handles failed", {
				chain,
				error,
			});
			return false;
		}
	};
	if (await isHeld()) return handle;
	try {
		await wallet.acquireCertificate({
			type: cert.type,
			certifier: cert.certifier,
			acquisitionProtocol: "direct",
			fields: cert.fields,
			serialNumber: cert.serialNumber,
			revocationOutpoint: cert.revocationOutpoint,
			signature: cert.signature,
			keyringRevealer: "certifier",
			keyringForSubject: cert.keyringForSubject,
		});
	} catch (error) {
		if (await isHeld()) return handle;
		console.error("[handles] filing the registered certificate failed", {
			chain,
			serialNumber: cert.serialNumber,
			error,
		});
		throw new HandleRegistrationError(
			`${handle} is registered to this account, but this wallet couldn't keep its certificate. Try again; if it keeps failing, this handle may have been removed from this wallet before.`,
			{ cause: error },
		);
	}
	return handle;
}
