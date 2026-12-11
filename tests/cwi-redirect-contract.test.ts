import assert from "node:assert/strict";
import { describe, it } from "node:test";
import WalletWireCalls from "@bsv/sdk/wallet/substrates/WalletWireCalls";
import { ConvexHttpClient } from "convex/browser";
import { NextRequest } from "next/server";
import { POST as authorizeInit } from "../app/api/cwi/authorize/init/route";
import { POST as tokenExchange } from "../app/api/cwi/token/route";
import { exchangeAuthCode } from "../convex/cwiAuth";
import {
	computePKCEChallenge,
	encryptResultPayload,
	MAX_CWI_ARGS_BYTES,
} from "../lib/cwi/redirect-utils";

const APP = "https://app.example";
const VERIFIER = "v".repeat(43);
let ip = 0;

const post = (
	handler: (request: NextRequest) => Promise<Response>,
	path: string,
	body: unknown,
	origin = APP,
) =>
	handler(
		new NextRequest(`https://1satwallet.com${path}`, {
			method: "POST",
			headers: {
				origin,
				"content-type": "application/json",
				// A fresh client per call, so the rate limiter never answers first.
				"x-forwarded-for": `10.0.0.${++ip}`,
			},
			body: JSON.stringify(body),
		}),
	);

const initBody = (overrides: Record<string, unknown> = {}) => ({
	call: "getNetwork",
	args: {},
	redirect_uri: `${APP}/cwi/callback`,
	state: "state-123456",
	nonce: "nonce-123456",
	code_challenge: computePKCEChallenge(VERIFIER),
	code_challenge_method: "S256",
	...overrides,
});

const initError = async (body: unknown, origin = APP) => {
	const response = await post(
		authorizeInit,
		"/api/cwi/authorize/init",
		body,
		origin,
	);
	return { status: response.status, ...(await response.json()) };
};

describe("redirect authorize init", () => {
	it("accepts only S256 PKCE with a well-formed challenge", async () => {
		assert.deepEqual(
			await initError(initBody({ code_challenge_method: "plain" })),
			{ status: 400, error: "only_s256_code_challenge_method_allowed" },
		);
		assert.deepEqual(await initError(initBody({ code_challenge: "short" })), {
			status: 400,
			error: "invalid_code_challenge",
		});
		assert.deepEqual(
			await initError(initBody({ code_challenge: `${"a".repeat(42)}+=` })),
			{ status: 400, error: "invalid_code_challenge" },
		);
	});

	it("caps the args payload", async () => {
		assert.deepEqual(
			await initError(
				initBody({ args: { data: "x".repeat(MAX_CWI_ARGS_BYTES + 1) } }),
			),
			{ status: 413, error: "args_too_large" },
		);
	});

	it("takes only standard BRC-100 methods", async () => {
		assert.deepEqual(await initError(initBody({ call: "getBalance" })), {
			status: 400,
			error: "unknown_method",
		});
	});

	it("binds the redirect to the calling origin over https", async () => {
		assert.deepEqual(
			await initError(
				initBody({ redirect_uri: "https://other.example/cwi/callback" }),
			),
			{ status: 400, error: "redirect_uri_origin_mismatch" },
		);
		assert.deepEqual(await initError(initBody(), "http://app.example"), {
			status: 400,
			error: "origin_must_be_https_or_loopback_http",
		});
	});
});

describe("redirect token exchange", () => {
	it("rejects a malformed verifier and a foreign redirect before any lookup", async () => {
		const call = async (body: unknown) => {
			const response = await post(tokenExchange, "/api/cwi/token", body);
			return { status: response.status, ...(await response.json()) };
		};
		const good = {
			code: "c".repeat(24),
			code_verifier: VERIFIER,
			redirect_uri: `${APP}/cwi/callback`,
		};
		assert.deepEqual(await call({ ...good, code_verifier: "short" }), {
			status: 400,
			error: "invalid_code_verifier",
		});
		assert.deepEqual(
			await call({ ...good, redirect_uri: "https://other.example/cb" }),
			{ status: 400, error: "redirect_uri_origin_mismatch" },
		);
	});
});

type Row = Record<string, unknown> & { _id: number };

function memoryDb(tables: Record<string, Row[]>) {
	return {
		query: (table: string) => ({
			withIndex: (
				_index: string,
				build: (q: { eq: (f: string, v: unknown) => unknown }) => unknown,
			) => {
				let field = "";
				let value: unknown;
				build({
					eq: (f, v) => {
						field = f;
						value = v;
						return null;
					},
				});
				return {
					first: async () =>
						tables[table]?.find((row) => row[field] === value) ?? null,
				};
			},
		}),
		patch: async (id: unknown, patch: Record<string, unknown>) => {
			for (const rows of Object.values(tables)) {
				const row = rows.find((r) => r._id === id);
				if (row) Object.assign(row, patch);
			}
		},
	};
}

describe("redirect code exchange (convex)", () => {
	const now = 1_000_000;
	const setup = (code: Partial<Row> = {}) => {
		const db = memoryDb({
			cwiAuthRequests: [
				{
					_id: 1,
					requestId: "req",
					codeChallenge: computePKCEChallenge(VERIFIER),
					status: "approved",
				},
			],
			cwiAuthCodes: [
				{
					_id: 2,
					codeId: "code",
					requestId: "req",
					origin: APP,
					redirectUri: `${APP}/cwi/callback`,
					resultCiphertext: "ciphertext",
					expiresAt: now + 60_000,
					...code,
				},
			],
		});
		const exchange = (args: Record<string, unknown> = {}) =>
			(
				exchangeAuthCode as unknown as {
					_handler: (
						ctx: { db: unknown },
						a: unknown,
					) => Promise<{ ok: boolean; errorDescription?: string }>;
				}
			)._handler(
				{ db },
				{
					codeId: "code",
					now,
					origin: APP,
					redirectUri: `${APP}/cwi/callback`,
					codeVerifier: VERIFIER,
					codeVerifierS256: computePKCEChallenge(VERIFIER),
					...args,
				},
			);
		return exchange;
	};

	it("hands out a result once", async () => {
		const exchange = setup();
		assert.equal((await exchange()).ok, true);
		assert.equal(
			(await exchange()).errorDescription,
			"authorization_code_already_consumed",
		);
	});

	it("refuses absent, expired, rebound and wrong-verifier codes", async () => {
		assert.equal(
			(await setup()({ codeId: "nope" })).errorDescription,
			"authorization_code_not_found",
		);
		assert.equal(
			(await setup({ expiresAt: now })()).errorDescription,
			"authorization_code_expired",
		);
		assert.equal(
			(await setup()({ origin: "https://evil.example" })).errorDescription,
			"origin_or_redirect_mismatch",
		);
		assert.equal(
			(await setup()({ redirectUri: `${APP}/other` })).errorDescription,
			"origin_or_redirect_mismatch",
		);
		assert.equal(
			(
				await setup()({
					codeVerifierS256: computePKCEChallenge("w".repeat(43)),
				})
			).errorDescription,
			"pkce_verifier_mismatch",
		);
	});
});

/** Runs `body` with the Convex client's mutation answered by `answer`. */
async function withConvex<T>(
	answer: (name: string, args: Record<string, unknown>) => unknown,
	body: () => Promise<T>,
): Promise<{ result: T; calls: Array<[string, Record<string, unknown>]> }> {
	const calls: Array<[string, Record<string, unknown>]> = [];
	const proto = ConvexHttpClient.prototype as unknown as {
		mutation: (name: string, args: Record<string, unknown>) => unknown;
	};
	const original = proto.mutation;
	const url = process.env.NEXT_PUBLIC_CONVEX_URL;
	process.env.NEXT_PUBLIC_CONVEX_URL = "https://test.convex.cloud";
	proto.mutation = async (name, args) => {
		calls.push([name, args]);
		return answer(name, args);
	};
	try {
		return { result: await body(), calls };
	} finally {
		proto.mutation = original;
		if (url === undefined) delete process.env.NEXT_PUBLIC_CONVEX_URL;
		else process.env.NEXT_PUBLIC_CONVEX_URL = url;
	}
}

describe("redirect round trip with a stubbed store", () => {
	it("starts a request and advertises exactly the BRC-100 methods", async () => {
		const { result, calls } = await withConvex(
			() => ({ ok: true }),
			() => post(authorizeInit, "/api/cwi/authorize/init", initBody()),
		);
		assert.equal(result.status, 200);
		const body = await result.json();
		const registry = Object.keys(WalletWireCalls).filter(
			(k) =>
				typeof WalletWireCalls[k as keyof typeof WalletWireCalls] === "number",
		);
		assert.deepEqual([...body.supportedMethods].sort(), registry.sort());
		assert.equal(calls[0][0], "cwiAuth:createAuthRequest");
		assert.equal(calls[0][1].origin, APP);
		assert.equal(calls[0][1].codeChallenge, computePKCEChallenge(VERIFIER));
	});

	it("refuses a redirect on the same host but another port", async () => {
		assert.deepEqual(
			await initError(
				initBody({ redirect_uri: "https://app.example:8443/cwi/callback" }),
			),
			{ status: 400, error: "redirect_uri_origin_mismatch" },
		);
	});

	it("returns the decrypted result once, then the store's refusal", async () => {
		process.env.CWI_REDIRECT_SECRET ??= "cwi-redirect-contract-secret";
		const ciphertext = encryptResultPayload({ network: "testnet" });
		let used = false;
		const exchange = () =>
			post(tokenExchange, "/api/cwi/token", {
				code: "c".repeat(24),
				code_verifier: VERIFIER,
				redirect_uri: `${APP}/cwi/callback`,
			});
		const { result, calls } = await withConvex(
			(_name, args) => {
				// The store checks the S256 of the verifier against the challenge.
				assert.equal(args.codeVerifierS256, computePKCEChallenge(VERIFIER));
				if (used) {
					return {
						ok: false,
						error: "invalid_grant",
						errorDescription: "authorization_code_already_consumed",
					};
				}
				used = true;
				return { ok: true, resultCiphertext: ciphertext };
			},
			async () => [await exchange(), await exchange()],
		);
		assert.equal(calls.length, 2);
		assert.equal(result[0].status, 200);
		assert.deepEqual(await result[0].json(), {
			result: { network: "testnet" },
		});
		assert.equal(result[1].status, 400);
		assert.deepEqual(await result[1].json(), {
			error: "invalid_grant",
			error_description: "authorization_code_already_consumed",
		});
	});
});
