import assert from "node:assert/strict";
import { afterEach, beforeEach, describe, it } from "node:test";
import { HANDLE_CERT_TYPE } from "@1sat/types";
import {
	type AcquireCertificateArgs,
	type CreateSignatureArgs,
	MasterCertificate,
	PrivateKey,
	ProtoWallet,
	Utils,
} from "@bsv/sdk";
import {
	accountHandleState,
	allowsRegistration,
	checkHandleAvailability,
	type DirectCertificate,
	HANDLE_USERNAME_RULES,
	type HandleHostKind,
	HandleRegistrationError,
	HOST_TEXT_MAX,
	handleHostKindOf,
	handleHostOf,
	normalizeHandleUsername,
	normalizeOwnHandle,
	REGISTRATION_REFUSED_NAME,
	REGISTRATION_TAKEN,
	registerHandle,
	skeinRegistrationSignature,
} from "@/lib/wallet/handle-registration";
import type { HeldHandle } from "@/lib/wallet/handles";

const quiet = { error: console.error };
beforeEach(() => {
	console.error = () => {};
});
afterEach(() => {
	console.error = quiet.error;
});

const certifierKey = PrivateKey.fromRandom();
const certifier = new ProtoWallet(certifierKey);
const certifierPub = certifierKey.toPublicKey().toString();
const subjectKey = PrivateKey.fromRandom();
const subject = subjectKey.toPublicKey().toString();

const json = (body: unknown, status = 200) =>
	new Response(JSON.stringify(body), {
		status,
		headers: { "Content-Type": "application/json" },
	});

/**
 * The handle host for `domain` (testnet.1sat.app), as fetch answers it. Its
 * certifier manifest is at `manifestOrigin`: the domain itself, or for
 * mainnet the wallet-server's accounts host.
 */
function host(
	resolveStatus: number,
	identityKey = subject,
	domain = "testnet.1sat.app",
	manifestOrigin = `https://${domain}`,
) {
	const urls: string[] = [];
	const answer = (async (input: string | URL | Request) => {
		const url = String(input);
		urls.push(url);
		if (url === `${manifestOrigin}/manifest.json`) {
			return json({
				metanet: {
					handles: { version: "1.0" },
					trust: { publicKey: certifierPub },
				},
			});
		}
		if (resolveStatus !== 200) return json({}, resolveStatus);
		return json({
			metanetHandles: "1.0",
			handle: "alice",
			domain: "testnet.1sat.app",
			identityKey,
			certificate: { subject: identityKey },
			messagebox: "https://accounts.testnet.1sat.app/messagebox",
			ttl: 60,
			revoked: false,
		});
	}) as typeof fetch;
	return { fetch: answer, urls };
}

async function directCertificate(
	fields: Record<string, string>,
	over: Partial<DirectCertificate> = {},
	by: ProtoWallet = certifier,
	to: string = subject,
): Promise<DirectCertificate> {
	const cert = await MasterCertificate.issueCertificateForSubject(
		by,
		to,
		fields,
		HANDLE_CERT_TYPE,
	);
	return {
		type: cert.type,
		certifier: cert.certifier,
		acquisitionProtocol: "direct",
		fields: cert.fields,
		serialNumber: cert.serialNumber,
		revocationOutpoint: cert.revocationOutpoint,
		signature: cert.signature as string,
		keyringRevealer: "certifier",
		keyringForSubject: cert.masterKeyring,
		subject: to,
		...over,
	};
}

function subjectWallet(key: PrivateKey = subjectKey) {
	const proto = new ProtoWallet(key);
	const acquired: AcquireCertificateArgs[] = [];
	const signed: CreateSignatureArgs[] = [];
	return {
		acquired,
		signed,
		wallet: {
			decrypt: proto.decrypt.bind(proto),
			createSignature: async (args: CreateSignatureArgs) => {
				signed.push(args);
				return proto.createSignature(args);
			},
			listCertificates: async () => ({
				totalCertificates: 0,
				certificates: [],
			}),
			acquireCertificate: async (args: AcquireCertificateArgs) => {
				acquired.push(args);
				return {} as never;
			},
		},
	};
}

describe("handle usernames", () => {
	it("follows the host's rules: 4 to 63 characters for a new name", () => {
		assert.equal(normalizeHandleUsername("  Alice-1 "), "alice-1");
		assert.equal(normalizeHandleUsername(" ABCD "), "abcd");
		assert.equal(normalizeHandleUsername("abcd"), "abcd");
		assert.equal(normalizeHandleUsername("a".repeat(63)), "a".repeat(63));
		for (const bad of [
			"abc",
			"ab",
			"a",
			"",
			"-abc",
			"abc-",
			"ab_c",
			"a".repeat(64),
		]) {
			assert.equal(normalizeHandleUsername(bad), null, bad);
		}
		assert.match(HANDLE_USERNAME_RULES, /4 to 63/);
	});

	it("checks only the grammar for the account's own name", () => {
		assert.equal(normalizeOwnHandle("abc"), "abc");
		assert.equal(normalizeOwnHandle(" A "), "a");
		for (const bad of ["", "-ab", "ab-", "a_b", "a".repeat(64)]) {
			assert.equal(normalizeOwnHandle(bad), null, bad);
		}
	});
});

describe("accountHandleState", () => {
	it("holds a handle only at the chain's domain", () => {
		assert.deepEqual(accountHandleState([], "1sat.app"), { kind: "none" });
		assert.deepEqual(
			accountHandleState(
				[
					{ handle: "bob", domain: "testnet.1sat.app" },
					{ handle: "dave", domain: "1sat.app" },
				],
				"1sat.app",
			),
			{ kind: "holds", handle: "@dave@1sat.app" },
		);
		assert.deepEqual(
			accountHandleState(
				[{ handle: "bob", domain: "testnet.1sat.app" }],
				"1sat.app",
			),
			{ kind: "none" },
		);
	});
});

describe("handleHostKindOf", () => {
	it("registers both chains at a skein host", () => {
		assert.deepEqual(handleHostKindOf("main"), {
			kind: "skein",
			domain: "1sat.app",
		});
		assert.deepEqual(handleHostKindOf("test"), {
			kind: "skein",
			domain: "testnet.1sat.app",
		});
	});
});

describe("checkHandleAvailability", () => {
	it("reads a 404 from the resolver as available", async () => {
		const a = await checkHandleAvailability(
			"alice",
			"test",
			subject,
			host(404),
		);
		assert.deepEqual(a, {
			kind: "available",
			handle: "@alice@testnet.1sat.app",
		});
		assert.equal(allowsRegistration(a), true);
	});

	it("tells this account's handle from someone else's", async () => {
		assert.equal(
			(await checkHandleAvailability("alice", "test", subject, host(200))).kind,
			"yours",
		);
		const other = PrivateKey.fromRandom().toPublicKey().toString();
		const taken = await checkHandleAvailability(
			"alice",
			"test",
			subject,
			host(200, other),
		);
		assert.equal(taken.kind, "taken");
		assert.equal(allowsRegistration(taken), false);
	});

	it("leaves a host that failed as unknown, still registrable", async () => {
		const a = await checkHandleAvailability(
			"alice",
			"test",
			subject,
			host(500),
		);
		assert.equal(a.kind, "unknown");
		assert.equal(allowsRegistration(a), true);
		assert.equal(
			(await checkHandleAvailability("x", "test", subject, host(404))).kind,
			"invalid",
		);
	});

	it("gives up on a host that never answers, as unknown", async () => {
		const hanging = ((_url: string, init?: RequestInit) =>
			new Promise<Response>((_resolve, reject) => {
				init?.signal?.addEventListener("abort", () =>
					reject(init.signal?.reason),
				);
			})) as unknown as typeof fetch;
		const started = Date.now();
		const a = await checkHandleAvailability("alice", "test", subject, {
			fetch: hanging,
			timeoutMs: 50,
		});
		assert.equal(a.kind, "unknown");
		assert.ok(Date.now() - started < 2_000);
	});
});

const mainHost = host(
	404,
	subject,
	"1sat.app",
	"https://accounts.1sat.app",
).fetch;

/** The wallet-server path, reachable only through `deps.host`. */
const walletServer: HandleHostKind = {
	kind: "walletServer",
	accounts: "https://accounts.1sat.app",
	domain: "1sat.app",
};

describe("registerHandle at a wallet-server (deps.host)", () => {
	it("posts to the chain's account host and files a certificate that checks out", async () => {
		const cert = await directCertificate({
			handle: "alice",
			domain: "1sat.app",
		});
		const posted: [string, string][] = [];
		const { wallet, acquired } = subjectWallet();
		const handle = await registerHandle(
			"Alice",
			{ wallet, chain: "main", identityKey: subject },
			{
				fetch: mainHost,
				host: walletServer,
				post: async (url, body) => {
					posted.push([url, body]);
					return json({
						username: "alice",
						identityKey: subject,
						certificate: cert,
					});
				},
			},
		);
		assert.equal(handle, "@alice@1sat.app");
		assert.deepEqual(posted, [
			[
				"https://accounts.1sat.app/account/register",
				JSON.stringify({ username: "alice" }),
			],
		]);
		assert.equal(acquired.length, 1);
		assert.equal(acquired[0].acquisitionProtocol, "direct");
		assert.equal(acquired[0].serialNumber, cert.serialNumber);
		assert.deepEqual(
			{ ...acquired[0].keyringForSubject },
			{ ...cert.keyringForSubject },
		);
	});

	it("refuses a certificate from the published certifier that was tampered with, or is for another subject", async () => {
		const refused = async (cert: DirectCertificate) => {
			const { wallet, acquired } = subjectWallet();
			await assert.rejects(
				registerHandle(
					"alice",
					{ wallet, chain: "main", identityKey: subject },
					{
						fetch: mainHost,
						host: walletServer,
						post: async () => json({ certificate: cert }),
					},
				),
				/didn't check out/,
			);
			assert.equal(acquired.length, 0);
		};
		const good = await directCertificate({
			handle: "alice",
			domain: "1sat.app",
		});
		// A flipped signature byte.
		const sig = good.signature;
		const flipped = (Number.parseInt(sig.slice(-2), 16) ^ 1)
			.toString(16)
			.padStart(2, "0");
		await refused({ ...good, signature: sig.slice(0, -2) + flipped });
		// A field swapped for another certificate's: the signature no longer covers it.
		const other = await directCertificate({
			handle: "mallory",
			domain: "1sat.app",
		});
		await refused({
			...good,
			fields: { ...good.fields, handle: other.fields.handle },
		});
		// A genuine certificate, for someone else.
		const stranger = PrivateKey.fromRandom().toPublicKey().toString();
		const theirs = await MasterCertificate.issueCertificateForSubject(
			certifier,
			stranger,
			{ handle: "alice", domain: "1sat.app" },
			HANDLE_CERT_TYPE,
		);
		await refused({
			...good,
			fields: theirs.fields,
			serialNumber: theirs.serialNumber,
			revocationOutpoint: theirs.revocationOutpoint,
			signature: theirs.signature as string,
			keyringForSubject: theirs.masterKeyring,
			subject: stranger,
		});
	});

	it("refuses a certificate for another handle, or from another certifier", async () => {
		const run = async (cert: DirectCertificate) => {
			const { wallet, acquired } = subjectWallet();
			await assert.rejects(
				registerHandle(
					"alice",
					{ wallet, chain: "main", identityKey: subject },
					{
						fetch: mainHost,
						host: walletServer,
						post: async () => json({ certificate: cert }),
					},
				),
				/didn't check out/,
			);
			assert.equal(acquired.length, 0);
		};
		await run(
			await directCertificate({
				handle: "mallory",
				domain: "1sat.app",
			}),
		);
		await run(
			await directCertificate(
				{ handle: "alice", domain: "1sat.app" },
				{ certifier: PrivateKey.fromRandom().toPublicKey().toString() },
			),
		);
	});

	it("shows fixed text for a refusal, caps any other host text, and posts nothing without a certifier key", async () => {
		const { wallet } = subjectWallet();
		const refusal = (status: number, error: string) =>
			registerHandle(
				"alice",
				{ wallet, chain: "main", identityKey: subject },
				{
					fetch: mainHost,
					host: walletServer,
					post: async () => json({ error }, status),
				},
			).then(
				() => assert.fail("registered"),
				(e: Error) => e.message,
			);
		assert.equal(
			await refusal(409, "<b>username taken</b>"),
			REGISTRATION_TAKEN,
		);
		assert.equal(
			await refusal(400, "invalid username: lowercase letters..."),
			REGISTRATION_REFUSED_NAME,
		);
		const long = await refusal(503, "x".repeat(500));
		assert.equal(long.length, HOST_TEXT_MAX);
		assert.ok(long.endsWith("…"));
		let posted = false;
		await assert.rejects(
			registerHandle(
				"alice",
				{ wallet, chain: "main", identityKey: subject },
				{
					fetch: (async () => json({}, 404)) as typeof fetch,
					host: walletServer,
					post: async () => {
						posted = true;
						return json({});
					},
				},
			),
			/doesn't say which key certifies its handles/,
		);
		assert.equal(posted, false);
	});
});

/** iOS `HandleRegistrationTests.key`: 31 zero bytes, then `byte`. */
const keyOf = (byte: number) =>
	new PrivateKey([...new Array(31).fill(0), byte]);

/**
 * A handle domain's BRC-169 manifest (section 5.1): the certifier, and the
 * handle endpoints at `origin` (testnet.1sat.app is its own host).
 */
const skeinManifest = (key: string, origin = "https://testnet.1sat.app") => ({
	metanet: {
		trust: { name: "testnet.1sat.app", publicKey: key },
		handles: {
			version: "1.0",
			resolve: `${origin}/.well-known/metanet-handles/resolve`,
			search: `${origin}/.well-known/metanet-handles/search`,
		},
	},
});

/**
 * A handle domain: `https://<domain>/manifest.json` is `manifest` (with
 * `manifestStatus`; an Error: the read throws); nothing else answers.
 */
function skein(
	opts: {
		manifest?: unknown;
		manifestStatus?: number;
		manifestError?: Error;
		/** The handle domain whose manifest is read. */
		domain?: string;
	} = {},
) {
	const domain = opts.domain ?? "testnet.1sat.app";
	const urls: string[] = [];
	const answer = (async (input: string | URL | Request) => {
		const url = String(input);
		urls.push(url);
		if (url === `https://${domain}/manifest.json`) {
			if (opts.manifestError) throw opts.manifestError;
			return json(
				opts.manifest ?? skeinManifest(certifierPub),
				opts.manifestStatus ?? 200,
			);
		}
		return json({}, 404);
	}) as typeof fetch;
	return { fetch: answer, urls };
}

/**
 * What skein-onboard's `/onboard/register` answers (1sat-accounts
 * `Registration`): the certificate with its BRC-52 encrypted fields, and the
 * keyring beside it.
 */
async function skeinAnswer(
	opts: {
		handle?: string;
		domain?: string;
		bodyDomain?: string;
		by?: ProtoWallet;
		to?: string;
	} = {},
) {
	const handle = opts.handle ?? "alice";
	const domain = opts.domain ?? "testnet.1sat.app";
	const to = opts.to ?? subject;
	const { keyringForSubject, ...direct } = await directCertificate(
		{ handle, domain },
		{},
		opts.by ?? certifier,
		to,
	);
	const {
		acquisitionProtocol: _a,
		keyringRevealer: _k,
		...certificate
	} = direct;
	return {
		handle,
		domain: opts.bodyDomain ?? domain,
		identityKey: to,
		messagebox: "https://accounts.testnet.1sat.app/messagebox",
		certificate,
		keyringForSubject,
	};
}

/** Registers `alice` on testnet against `host`, the post answering `answer`. */
async function skeinRegister(
	host: ReturnType<typeof skein>,
	answer: () => Response | Promise<Response>,
	opts: {
		key?: PrivateKey;
		input?: string;
		held?: HeldHandle[];
		chain?: "main" | "test";
		ownName?: boolean;
	} = {},
) {
	const key = opts.key ?? subjectKey;
	const identityKey = key.toPublicKey().toString();
	const { wallet, acquired, signed } = subjectWallet(key);
	const posted: [string, Record<string, string>][] = [];
	const result = registerHandle(
		opts.input ?? "alice",
		{ wallet, chain: opts.chain ?? "test", identityKey },
		{
			ownName: opts.ownName,
			fetch: host.fetch,
			post: async (url, body) => {
				posted.push([url, JSON.parse(body)]);
				return answer();
			},
			listHandles: async () => opts.held ?? [],
		},
	);
	return { result, acquired, signed, posted, identityKey };
}

describe("registerHandle on testnet (skein)", () => {
	it("makes the signature @bsv/sdk makes (skein-onboard's and iOS's vectors)", async () => {
		const dave = new PrivateKey(new Array(32).fill(0x11));
		assert.equal(
			dave.toPublicKey().toString(),
			"034f355bdcb7cc0af728ef3cceb9615d90684bb5b2ca5f859ab0f0b704075871aa",
		);
		assert.equal(
			await skeinRegistrationSignature(
				new ProtoWallet(dave),
				"dave",
				"skein.nexus",
			),
			"304402200a82728a4f38ed26e2cf8bda5503ad0b4ca90bbae6dce612031f8929f7fc905402202ed3ba1742934ed23cb232ff907e667040ea77b171f0b8e0fe3eb814bf0622a5",
		);
		assert.equal(
			await skeinRegistrationSignature(
				new ProtoWallet(keyOf(7)),
				"alice",
				"testnet.1sat.app",
			),
			"3044022061e2f0d1b6b0214e591f3ef11ad0bb898799b993634661956e6fafd9046cfc3902207a643e929671642c30f4abd9acfbc06ad724f1dc0143d1f9f8ab592058508d85",
		);
	});

	it("signs the post with the account's key and files the certificate", async () => {
		const account = keyOf(7);
		const host = skein();
		const answer = await skeinAnswer({
			to: account.toPublicKey().toString(),
		});
		const { result, acquired, signed, posted } = await skeinRegister(
			host,
			() => json(answer),
			{ key: account, input: " Alice " },
		);
		assert.equal(await result, "@alice@testnet.1sat.app");
		assert.deepEqual(host.urls, ["https://testnet.1sat.app/manifest.json"]);
		assert.deepEqual(posted, [
			[
				"https://testnet.1sat.app/account/register",
				{
					username: "alice",
					identityKey:
						"025cbdf0646e5db4eaa398f365f2ea7a0e3d419b7e0330e39ce92bddedcac4f9bc",
					signature:
						"3044022061e2f0d1b6b0214e591f3ef11ad0bb898799b993634661956e6fafd9046cfc3902207a643e929671642c30f4abd9acfbc06ad724f1dc0143d1f9f8ab592058508d85",
				},
			],
		]);
		assert.equal(signed.length, 1);
		assert.deepEqual(signed[0].protocolID, [2, "skein register"]);
		assert.equal(signed[0].keyID, "alice");
		assert.equal(signed[0].counterparty, "anyone");
		assert.equal(
			Utils.toUTF8(signed[0].data ?? []),
			"register alice@testnet.1sat.app",
		);
		assert.equal(acquired.length, 1);
		assert.equal(acquired[0].acquisitionProtocol, "direct");
		assert.equal(acquired[0].keyringRevealer, "certifier");
		assert.equal(acquired[0].certifier, certifierPub);
		assert.equal(acquired[0].serialNumber, answer.certificate.serialNumber);
		assert.deepEqual(
			{ ...acquired[0].keyringForSubject },
			{ ...answer.keyringForSubject },
		);
	});

	it("posts to the origin of the manifest's resolver, port included, and signs for the handle domain", async () => {
		const host = skein({
			manifest: skeinManifest(certifierPub, "https://router.example:8443/x"),
		});
		const { result, posted, signed } = await skeinRegister(host, async () =>
			json(await skeinAnswer()),
		);
		assert.equal(await result, "@alice@testnet.1sat.app");
		assert.deepEqual(host.urls, ["https://testnet.1sat.app/manifest.json"]);
		assert.equal(posted[0][0], "https://router.example:8443/account/register");
		assert.equal(
			Utils.toUTF8(signed[0].data ?? []),
			"register alice@testnet.1sat.app",
		);
	});

	it("registers at the handle domain itself when the manifest names no resolver", async () => {
		const manifest = {
			metanet: {
				trust: { publicKey: certifierPub },
				handles: { version: "1.0" },
			},
		};
		const { result, posted } = await skeinRegister(
			skein({ manifest }),
			async () => json(await skeinAnswer()),
		);
		assert.equal(await result, "@alice@testnet.1sat.app");
		assert.equal(posted[0][0], "https://testnet.1sat.app/account/register");
	});

	it("posts nothing when the manifest's resolver isn't an absolute https address", async () => {
		for (const resolve of [
			"http://testnet.1sat.app/.well-known/metanet-handles/resolve",
			"/.well-known/metanet-handles/resolve",
			"not a url",
			42,
		]) {
			const manifest = {
				metanet: {
					trust: { publicKey: certifierPub },
					handles: { version: "1.0", resolve },
				},
			};
			const { result, posted } = await skeinRegister(skein({ manifest }), () =>
				json({}),
			);
			await assert.rejects(result, {
				message:
					"testnet.1sat.app's manifest names a handle resolver that isn't an https address, so nothing was registered.",
			});
			assert.equal(posted.length, 0);
		}
	});

	it("posts nothing when the domain offers no handles, another version, or no certifier", async () => {
		const trustOnly = { metanet: { trust: { publicKey: certifierPub } } };
		const none = await skeinRegister(skein({ manifest: trustOnly }), () =>
			json({}),
		);
		await assert.rejects(none.result, {
			message:
				"testnet.1sat.app doesn't offer handles, so nothing was registered.",
		});
		assert.equal(none.posted.length, 0);

		const v2 = skeinManifest(certifierPub);
		v2.metanet.handles.version = "2.0";
		const later = await skeinRegister(skein({ manifest: v2 }), () => json({}));
		await assert.rejects(later.result, {
			message:
				"testnet.1sat.app offers handles in a version this wallet doesn't support (2.0), so nothing was registered.",
		});
		assert.equal(later.posted.length, 0);

		// A numeric version is not one the resolver reads, so it is refused too.
		const numeric = skeinManifest(certifierPub);
		(numeric.metanet.handles as { version: unknown }).version = 1;
		const one = await skeinRegister(skein({ manifest: numeric }), () =>
			json({}),
		);
		await assert.rejects(one.result, {
			message:
				"testnet.1sat.app offers handles in a version this wallet doesn't support (1), so nothing was registered.",
		});
		assert.equal(one.posted.length, 0);

		const unnamed = skeinManifest(certifierPub);
		delete (unnamed.metanet.handles as { version?: unknown }).version;
		const noVersion = await skeinRegister(skein({ manifest: unnamed }), () =>
			json({}),
		);
		await assert.rejects(noVersion.result, {
			message:
				"testnet.1sat.app offers handles in a version this wallet doesn't support (none), so nothing was registered.",
		});
		assert.equal(noVersion.posted.length, 0);

		for (const publicKey of [
			undefined,
			"not a key",
			// Uncompressed: BRC-169 names a 33-byte compressed key.
			certifierKey.toPublicKey().encode(false, "hex") as string,
		]) {
			const manifest = skeinManifest(certifierPub);
			(manifest.metanet.trust as { publicKey?: unknown }).publicKey = publicKey;
			const unknown = await skeinRegister(skein({ manifest }), () => json({}));
			await assert.rejects(
				unknown.result,
				/^HandleRegistrationError: testnet\.1sat\.app doesn't say which key certifies its handles/,
			);
			assert.equal(unknown.posted.length, 0);
		}
	});

	it("reads a manifest that can't be fetched or a 5xx as unreachable, not as no handles", async () => {
		const down = await skeinRegister(skein({ manifestStatus: 503 }), () =>
			json({}),
		);
		await assert.rejects(down.result, {
			message:
				"Couldn't reach testnet.1sat.app to find where its handles are registered (it answered HTTP 503), so nothing was registered. Try again later.",
		});
		assert.equal(down.posted.length, 0);
		const offline = await skeinRegister(
			skein({ manifestError: new TypeError("fetch failed") }),
			() => json({}),
		);
		await assert.rejects(offline.result, {
			message:
				"Couldn't reach testnet.1sat.app to find where its handles are registered (the request failed), so nothing was registered. Try again later.",
		});
		assert.equal(offline.posted.length, 0);
		const missing = await skeinRegister(skein({ manifestStatus: 404 }), () =>
			json({}),
		);
		await assert.rejects(missing.result, {
			message:
				"testnet.1sat.app publishes no handle manifest (HTTP 404), so nothing was registered.",
		});
		assert.equal(missing.posted.length, 0);
		const limited = await skeinRegister(skein({ manifestStatus: 429 }), () =>
			json({}),
		);
		await assert.rejects(limited.result, {
			message:
				"Couldn't reach testnet.1sat.app to find where its handles are registered (it answered HTTP 429), so nothing was registered. Try again later.",
		});
		assert.equal(limited.posted.length, 0);
	});

	it("refuses a certificate from another certifier, for another key, or for another domain", async () => {
		const impostor = new ProtoWallet(PrivateKey.fromRandom());
		const stranger = PrivateKey.fromRandom().toPublicKey().toString();
		for (const answer of [
			await skeinAnswer({ by: impostor }),
			await skeinAnswer({ to: stranger, bodyDomain: "testnet.1sat.app" }),
			await skeinAnswer({ domain: "other.example" }),
			// The certificate's own domain field must be the host's domain.
			await skeinAnswer({
				domain: "other.example",
				bodyDomain: "testnet.1sat.app",
			}),
		]) {
			const { result, acquired } = await skeinRegister(skein(), () =>
				json(answer),
			);
			await assert.rejects(result, /didn't check out/);
			assert.equal(acquired.length, 0);
		}
	});

	it("refuses an answer for another name, and one it can't read", async () => {
		const mallory = await skeinRegister(skein(), async () =>
			json(await skeinAnswer({ handle: "mallory" })),
		);
		await assert.rejects(mallory.result, {
			message:
				"The host answered for mallory instead of alice, so nothing was kept.",
		});
		const { keyringForSubject: _, ...noKeyring } = await skeinAnswer();
		const unread = await skeinRegister(skein(), () => json(noKeyring));
		await assert.rejects(unread.result, /can't read/);
		assert.equal(unread.acquired.length, 0);
		const notJson = await skeinRegister(
			skein(),
			() => new Response("<html>", { status: 200 }),
		);
		await assert.rejects(notJson.result, /can't read/);
		const { certificate: __, ...noCert } = await skeinAnswer();
		const none = await skeinRegister(skein(), () => json(noCert));
		await assert.rejects(none.result, {
			message:
				"The host registered alice but issued no handle certificate for it.",
		});
	});

	it("reads a refusal, or any answer but 200, in the host's words", async () => {
		const refused = await skeinRegister(skein(), () =>
			json({ error: "handle alice is another key's" }, 409),
		);
		await assert.rejects(refused.result, {
			message:
				"The handle host refused the registration: handle alice is another key's",
		});
		const created = await skeinRegister(skein(), async () =>
			json(await skeinAnswer(), 201),
		);
		await assert.rejects(created.result, /refused the registration/);
		assert.equal(created.acquired.length, 0);
		const empty = await skeinRegister(
			skein(),
			() => new Response("", { status: 502 }),
		);
		await assert.rejects(empty.result, {
			message:
				"The handle host refused the registration: /account/register 502",
		});
	});

	it("posts nothing for a handle the wallet holds from this host, under any serial", async () => {
		const held: HeldHandle = {
			handle: "alice",
			domain: "testnet.1sat.app",
			certifier: certifierPub,
			serialNumber: Utils.toBase64(new Array(32).fill(7)),
		};
		const { result, posted, acquired } = await skeinRegister(
			skein(),
			() => json({}),
			{ held: [held] },
		);
		assert.equal(await result, "@alice@testnet.1sat.app");
		assert.equal(posted.length, 0);
		assert.equal(acquired.length, 0);
		// One from another certifier or at another domain doesn't stop it.
		const elsewhere = await skeinRegister(
			skein(),
			async () => json(await skeinAnswer()),
			{
				held: [
					{
						...held,
						certifier: PrivateKey.fromRandom().toPublicKey().toString(),
					},
					{ ...held, domain: "other.example" },
				],
			},
		);
		assert.equal(await elsewhere.result, "@alice@testnet.1sat.app");
		assert.equal(elsewhere.posted.length, 1);
		assert.equal(elsewhere.acquired.length, 1);
	});
});

/** https://1sat.app/manifest.json, as served. */
const MAINNET_MANIFEST = {
	metanet: {
		trust: {
			name: "1sat.app",
			publicKey:
				"030e95ac0b7d11ba94bd5297dd5b3f68023c5f91d726df29b85cdaaa83465053ef",
		},
		handles: {
			version: "1.0",
			resolve: "https://id.1sat.app/.well-known/metanet-handles/resolve",
			search: "https://id.1sat.app/.well-known/metanet-handles/search",
		},
	},
};

/** https://testnet.1sat.app/manifest.json, as served. */
const TESTNET_MANIFEST = {
	metanet: {
		trust: {
			name: "testnet.1sat.app",
			note: "handles and mailboxes for testnet.1sat.app (testnet)",
			publicKey:
				"021a948d4df1a0de8a5b1c57a039da3e8162265119d05b3f9e4eabadb4367c504e",
		},
		handles: {
			version: "1.0",
			resolve: "https://testnet.1sat.app/.well-known/metanet-handles/resolve",
			search: "https://testnet.1sat.app/.well-known/metanet-handles/search",
		},
	},
};

describe("handleHostOf (BRC-169 discovery)", () => {
	it("finds id.1sat.app for 1sat.app and testnet.1sat.app for itself, with their certifiers", async () => {
		assert.deepEqual(
			await handleHostOf("1sat.app", {
				fetch: skein({ domain: "1sat.app", manifest: MAINNET_MANIFEST }).fetch,
			}),
			{
				origin: "https://id.1sat.app",
				certifier:
					"030e95ac0b7d11ba94bd5297dd5b3f68023c5f91d726df29b85cdaaa83465053ef",
			},
		);
		assert.deepEqual(
			await handleHostOf("testnet.1sat.app", {
				fetch: skein({ manifest: TESTNET_MANIFEST }).fetch,
			}),
			{
				origin: "https://testnet.1sat.app",
				certifier:
					"021a948d4df1a0de8a5b1c57a039da3e8162265119d05b3f9e4eabadb4367c504e",
			},
		);
	});
});

describe("registerHandle on mainnet (skein)", () => {
	it("posts {username, identityKey, signature} to the origin of 1sat.app's resolver", async () => {
		const host = skein({
			domain: "1sat.app",
			manifest: skeinManifest(certifierPub, "https://id.1sat.app"),
		});
		const { result, posted, signed, acquired, identityKey } =
			await skeinRegister(
				host,
				async () => json(await skeinAnswer({ domain: "1sat.app" })),
				{ chain: "main" },
			);
		assert.equal(await result, "@alice@1sat.app");
		assert.deepEqual(host.urls, ["https://1sat.app/manifest.json"]);
		assert.equal(posted.length, 1);
		assert.equal(posted[0][0], "https://id.1sat.app/account/register");
		assert.deepEqual(Object.keys(posted[0][1]).sort(), [
			"identityKey",
			"signature",
			"username",
		]);
		assert.equal(posted[0][1].username, "alice");
		assert.equal(posted[0][1].identityKey, identityKey);
		assert.equal(Utils.toUTF8(signed[0].data ?? []), "register alice@1sat.app");
		assert.equal(acquired.length, 1);
	});

	it("refuses a certificate whose certifier isn't the manifest's trust key", async () => {
		const host = skein({
			domain: "1sat.app",
			manifest: MAINNET_MANIFEST,
		});
		const { result, acquired, posted } = await skeinRegister(
			host,
			async () => json(await skeinAnswer({ domain: "1sat.app" })),
			{ chain: "main" },
		);
		await assert.rejects(result, /didn't check out/);
		assert.equal(posted[0][0], "https://id.1sat.app/account/register");
		assert.equal(acquired.length, 0);
	});
});

describe("one handle per account (skein refusals)", () => {
	const refusal = async (error: string, input = "alice") => {
		const { result } = await skeinRegister(
			skein(),
			() => json({ error }, 409),
			{ input },
		);
		return result.then(
			() => assert.fail("registered"),
			(e: unknown) => {
				assert.ok(e instanceof HandleRegistrationError);
				return e;
			},
		);
	};

	it("reads 'already registered as' as this account's one handle", async () => {
		const e = await refusal("already registered as dave");
		assert.equal(e.code, "accountHasHandle");
		assert.equal(e.existing, "dave");
		assert.equal(
			e.message,
			"This account already has @dave@testnet.1sat.app. Each account gets one handle.",
		);
	});

	it("reads a taken or reserved name, and leaves any other 409 in the host's words", async () => {
		const taken = await refusal("username alice is taken");
		assert.equal(taken.code, undefined);
		assert.equal(
			taken.message,
			"@alice@testnet.1sat.app is taken. Try another name.",
		);
		assert.equal(
			(await refusal("username admin is reserved", "admin")).message,
			"@admin@testnet.1sat.app isn't available. Try another name.",
		);
		const { result } = await skeinRegister(
			skein(),
			() =>
				json(
					{
						error:
							"username abc is reserved: handles here are at least 4 characters",
					},
					409,
				),
			{ input: "abc", ownName: true },
		);
		await assert.rejects(result, {
			message:
				"@abc@testnet.1sat.app isn't available. Handles are at least 4 characters.",
		});
		const other = await refusal("handle alice is another key's");
		assert.equal(other.code, undefined);
		assert.equal(
			other.message,
			"The handle host refused the registration: handle alice is another key's",
		);
	});

	it("re-registers the account's own short name with ownName, and refuses it before any fetch without", async () => {
		const own = await skeinRegister(
			skein(),
			async () => json(await skeinAnswer({ handle: "abc" })),
			{ input: "abc", ownName: true },
		);
		assert.equal(await own.result, "@abc@testnet.1sat.app");
		assert.equal(own.posted.length, 1);
		assert.equal(own.posted[0][1].username, "abc");
		assert.equal(own.acquired.length, 1);

		const fresh = skein();
		const refused = await skeinRegister(fresh, () => json({}), {
			input: "abc",
		});
		await assert.rejects(refused.result, { message: HANDLE_USERNAME_RULES });
		assert.equal(fresh.urls.length, 0);
		assert.equal(refused.posted.length, 0);
	});
});
