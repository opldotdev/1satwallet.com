import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { join } from "node:path";
import { afterEach, beforeEach, describe, it } from "node:test";
import type { OneSatContext, SyncTransactionInboxResult } from "@1sat/actions";
import { type HandleResolution, parseHandle } from "@1sat/client";
import { HANDLE_CERT_TYPE } from "@1sat/types";
import {
	Certificate,
	MasterCertificate,
	PrivateKey,
	ProtoWallet,
	Utils,
	type WalletInterface,
} from "@bsv/sdk";
import {
	accountMessageboxes,
	createHandleInboxSync,
	createOwnHandleResolver,
	type HeldHandle,
	listHandles,
	messageboxesOf,
	primaryFirst,
	resolveVerifiedHandle,
	syncResolvedInboxes,
} from "@/lib/wallet/handles";

/** The account's identity key: its handles resolve to it. */
const OWN_KEY = `02${"1f".repeat(32)}`;
const ownWallet = { getPublicKey: async () => ({ publicKey: OWN_KEY }) };
const ctx = { chain: "test", wallet: ownWallet } as unknown as OneSatContext;
const held = (handle: string, domain: string): HeldHandle => ({
	handle,
	domain,
	certifier: "c",
	serialNumber: handle,
});
const resolution = (
	messagebox: string,
	ttl = 60,
	over: Partial<HandleResolution> = {},
) =>
	({
		messagebox,
		ttl,
		identityKey: OWN_KEY,
		revoked: false,
		...over,
	}) as unknown as HandleResolution;
const responseFor = (handle: string, url: string, identityKey = OWN_KEY) =>
	resolution(url, 60, { ...parseHandle(handle), identityKey });
const empty = (): SyncTransactionInboxResult => ({ received: [], skipped: [] });

// Failures are logged; keep the test output to the assertions.
const quiet = { error: console.error, warn: console.warn };
const logged: unknown[][] = [];
beforeEach(() => {
	logged.length = 0;
	console.error = (...args: unknown[]) => {
		logged.push(args);
	};
	console.warn = (...args: unknown[]) => {
		logged.push(args);
	};
});
/** What this module logged, without the diagnostics feed's own lines. */
const handleLogs = () =>
	logged.filter((args) => String(args[0]).startsWith("[handles]"));
afterEach(() => {
	console.error = quiet.error;
	console.warn = quiet.warn;
});

describe("listHandles", () => {
	it("paginates held certificates and reports a decryption failure separately", async () => {
		const certifier = new ProtoWallet(PrivateKey.fromRandom());
		const subject = new ProtoWallet(PrivateKey.fromRandom());
		const { publicKey: subjectKey } = await subject.getPublicKey({
			identityKey: true,
		});
		const issued = await MasterCertificate.issueCertificateForSubject(
			certifier,
			subjectKey,
			{ handle: "alice", domain: "testnet.1sat.app" },
			HANDLE_CERT_TYPE,
		);
		const other = new ProtoWallet(PrivateKey.fromRandom());
		const foreign = await MasterCertificate.issueCertificateForSubject(
			certifier,
			(await other.getPublicKey({ identityKey: true })).publicKey,
			{ handle: "mallory", domain: "testnet.1sat.app" },
			HANDLE_CERT_TYPE,
		);
		const late = await MasterCertificate.issueCertificateForSubject(
			certifier,
			subjectKey,
			{ handle: "work", domain: "custom.example" },
			HANDLE_CERT_TYPE,
		);
		const asWalletResult = (cert: MasterCertificate) => ({
			...cert,
			signature: cert.signature ?? "",
			keyring: cert.masterKeyring,
		});
		const certificates = [
			asWalletResult(foreign),
			...Array.from({ length: 9 }, () => asWalletResult(issued)),
			asWalletResult(late),
		];
		const offsets: number[] = [];
		const wallet = {
			listCertificates: async ({ offset = 0, limit = 10 }) => {
				offsets.push(offset);
				return {
					totalCertificates: certificates.length,
					certificates: certificates.slice(offset, offset + limit),
				};
			},
			decrypt: subject.decrypt.bind(subject),
			getPublicKey: subject.getPublicKey.bind(subject),
		} satisfies Pick<
			WalletInterface,
			"listCertificates" | "decrypt" | "getPublicKey"
		>;

		const boxes = await accountMessageboxes(wallet, "test", {
			resolve: async (h) =>
				responseFor(
					h,
					`https://box.example/${parseHandle(h).handle}`,
					subjectKey,
				),
		});
		assert.deepEqual(offsets, [0, 10]);
		assert.deepEqual(boxes.handles, [
			"@alice@testnet.1sat.app",
			"@work@custom.example",
		]);
		assert.deepEqual(boxes.hosts, [
			"https://box.example/alice",
			"https://box.example/work",
		]);
		assert.equal(boxes.own, null);
		assert.equal(boxes.certificateFailures?.length, 1);
		await assert.rejects(listHandles(wallet), AggregateError);

		const onlyUnreadable = {
			...wallet,
			listCertificates: async () => ({
				totalCertificates: 1,
				certificates: [certificates[0]],
			}),
		};
		const failed = await accountMessageboxes(onlyUnreadable, "test");
		assert.equal(failed.certificateFailures?.length, 1);
		const sync = createHandleInboxSync({
			...ctx,
			wallet: onlyUnreadable,
		} as unknown as OneSatContext);
		assert.equal((await sync()).failed, 1);
	});
});

describe("createHandleInboxSync", () => {
	it("syncs once per distinct messagebox, passing the overlay resolver through", async () => {
		const boxes: Record<string, string> = {
			"@alice@testnet.1sat.app": "https://alice.testnet.1sat.app",
			"@bob@testnet.1sat.app": "https://bob.testnet.1sat.app",
			"@carol@other.example": "https://alice.testnet.1sat.app",
		};
		const calls: { messageboxUrl: string; overlayFor?: unknown }[] = [];
		const overlayFor = async (_assetId: string) => "https://testnet.openex.dev";
		const sync = createHandleInboxSync(ctx, {
			overlayFor,
			listHandles: async () => [
				held("alice", "testnet.1sat.app"),
				held("bob", "testnet.1sat.app"),
				held("carol", "other.example"),
				held("alice", "testnet.1sat.app"),
			],
			resolveHandle: async (h) => responseFor(h, boxes[h]),
			syncInbox: async (_c, input) => {
				calls.push(input);
				return empty();
			},
		});
		assert.deepEqual(await sync(), {
			processed: 0,
			failed: 0,
			waiting: 0,
			assetIds: [],
		});
		assert.deepEqual(calls, [
			{ messageboxUrl: "https://alice.testnet.1sat.app", overlayFor },
			{ messageboxUrl: "https://bob.testnet.1sat.app", overlayFor },
		]);
		assert.equal(calls[0].overlayFor, overlayFor);
	});

	it("passes no resolver without one, and caches a resolution until its ttl", async () => {
		const calls: unknown[] = [];
		let resolves = 0;
		let clock = 1_000;
		const sync = createHandleInboxSync(ctx, {
			now: () => clock,
			listHandles: async () => [held("alice", "a.example")],
			resolveHandle: async (h) => {
				resolves += 1;
				return responseFor(h, "https://alice.a.example");
			},
			syncInbox: async (_c, input) => {
				calls.push(input);
				return empty();
			},
		});
		await sync();
		clock += 59_999;
		await sync();
		assert.equal(resolves, 1);
		clock += 1;
		await sync();
		assert.equal(resolves, 2);
		assert.deepEqual(calls[0], { messageboxUrl: "https://alice.a.example" });
		assert.equal(calls.length, 3);
	});

	it("never caches a resolution with ttl 0", async () => {
		let resolves = 0;
		const sync = createHandleInboxSync(ctx, {
			listHandles: async () => [held("alice", "a.example")],
			resolveHandle: async (h) => {
				resolves += 1;
				return { ...responseFor(h, "https://alice.a.example"), ttl: 0 };
			},
			syncInbox: async () => empty(),
		});
		await sync();
		await sync();
		assert.equal(resolves, 2);
	});

	it("counts a handle that doesn't resolve and still syncs the others", async () => {
		const calls: unknown[] = [];
		const sync = createHandleInboxSync(ctx, {
			listHandles: async () => [
				held("gone", "a.example"),
				held("bob", "a.example"),
			],
			resolveHandle: async (h) => {
				if (h.startsWith("@gone")) throw new Error("404");
				return responseFor(h, "https://bob.a.example");
			},
			syncInbox: async (_c, input) => {
				calls.push(input);
				return empty();
			},
		});
		assert.deepEqual(await sync(), {
			processed: 0,
			failed: 1,
			waiting: 0,
			assetIds: [],
		});
		assert.deepEqual(calls, [{ messageboxUrl: "https://bob.a.example" }]);
		assert.deepEqual(
			(handleLogs()[0][1] as { handle: string }).handle,
			"@gone@a.example",
		);
	});

	it("one failing messagebox does not stop the others", async () => {
		const boxes: Record<string, string> = {
			"@a@x.example": "https://throws.example",
			"@b@x.example": "https://errors.example",
			"@c@x.example": "https://works.example",
		};
		const visited: string[] = [];
		const sync = createHandleInboxSync(ctx, {
			listHandles: async () => [
				held("a", "x.example"),
				held("b", "x.example"),
				held("c", "x.example"),
			],
			resolveHandle: async (h) => responseFor(h, boxes[h]),
			syncInbox: async (_c, { messageboxUrl }) => {
				visited.push(messageboxUrl);
				if (messageboxUrl === "https://throws.example") {
					throw new Error("network down");
				}
				if (messageboxUrl === "https://errors.example") {
					return { received: [], skipped: [], error: "HTTP 500" };
				}
				return {
					received: [
						{
							messageId: "m1",
							txid: "aa",
							sender: "02",
							assetIds: ["aa_0", "bb_1"],
						},
						{ messageId: "m2", txid: "cc", sender: "02", assetIds: ["aa_0"] },
					],
					skipped: [],
				};
			},
		});
		assert.deepEqual(await sync(), {
			processed: 2,
			failed: 2,
			waiting: 0,
			assetIds: ["aa_0", "bb_1"],
		});
		assert.deepEqual(visited, [
			"https://throws.example",
			"https://errors.example",
			"https://works.example",
		]);
		const detail = handleLogs().map((args) => args[1]);
		assert.deepEqual(
			detail.map((d) => (d as { messageboxUrl: string }).messageboxUrl),
			["https://throws.example", "https://errors.example"],
		);
	});

	it("counts messages left in a box as waiting, never as failed, and logs each once", async () => {
		const sync = createHandleInboxSync(ctx, {
			listHandles: async () => [held("a", "main.example")],
			resolveHandle: async (h) => responseFor(h, "https://main.example"),
			syncInbox: async () => ({
				received: [],
				skipped: [
					{ messageId: "token-1", reason: "overlay-required" },
					{ messageId: "bad-1", reason: "envelope signature does not verify" },
				],
			}),
		});
		assert.deepEqual(await sync(), {
			processed: 0,
			failed: 0,
			waiting: 2,
			assetIds: [],
		});
		const logs = handleLogs();
		assert.equal(logs.length, 2);
		assert.match(String(logs[0][0]), /no 1Color overlay/);
		assert.match(String(logs[1][0]), /message failed/);
		// A message waiting in its box is logged once, not every run.
		const before = logged.length;
		assert.equal((await sync()).waiting, 2);
		assert.equal(logged.length, before);
	});

	it("counts refused acknowledgements as failed but keeps what was received", async () => {
		const sync = createHandleInboxSync(ctx, {
			overlayFor: async () => "https://testnet.openex.dev",
			listHandles: async () => [held("a", "test.example")],
			resolveHandle: async (h) => responseFor(h, "https://test.example"),
			syncInbox: async () => ({
				received: [
					{ messageId: "m", txid: "dd", sender: "02", assetIds: ["dd_0"] },
				],
				skipped: [],
				error: "acknowledge-failed: HTTP 503",
			}),
		});
		assert.deepEqual(await sync(), {
			processed: 1,
			failed: 1,
			waiting: 0,
			assetIds: ["dd_0"],
		});
	});

	it("does not overlap runs: a call during a run gets that run", async () => {
		let release = () => {};
		const blocked = new Promise<void>((resolve) => {
			release = resolve;
		});
		let lists = 0;
		const sync = createHandleInboxSync(ctx, {
			listHandles: async () => {
				lists += 1;
				await blocked;
				return [];
			},
			resolveHandle: async () => resolution("https://x.example"),
			syncInbox: async () => empty(),
		});
		const first = sync();
		const second = sync();
		assert.equal(first, second);
		release();
		await first;
		await sync();
		assert.equal(lists, 2);
	});

	it("throws, with the cause, when the certificates can't be listed", async () => {
		const cause = new Error("storage unreachable");
		const sync = createHandleInboxSync(ctx, {
			listHandles: async () => {
				throw cause;
			},
		});
		await assert.rejects(sync(), (error: Error) => {
			assert.equal(error, cause);
			return true;
		});
		// The next run starts afresh.
		await assert.rejects(sync());
	});
});

describe("account messageboxes (derived from held handles, never configured)", () => {
	const resolver = (boxes: Record<string, HandleResolution | Error>) =>
		createOwnHandleResolver({
			resolveHandle: async (h) => {
				const answer = boxes[h];
				if (!answer) throw new Error(`no stub for ${h}`);
				if (answer instanceof Error) throw answer;
				return { ...parseHandle(h), ...answer };
			},
		});

	it("takes the own box from the handle's resolution", async () => {
		const boxes = await messageboxesOf(
			[held("e2e", "testnet.1sat.app")],
			"test",
			OWN_KEY,
			resolver({
				"@e2e@testnet.1sat.app": resolution(
					"https://accounts.testnet.1sat.app/messagebox",
					300,
				),
			}),
		);
		assert.deepEqual(boxes, {
			handles: ["@e2e@testnet.1sat.app"],
			own: "https://accounts.testnet.1sat.app/messagebox",
			hosts: ["https://accounts.testnet.1sat.app/messagebox"],
			unresolved: [],
		});
	});

	it("lists each distinct box once, the primary handle's first", async () => {
		const handles = [
			held("away", "other.example"),
			held("me", "testnet.1sat.app"),
			held("work", "work.example"),
			held("foreign", "1SAT.APP"),
			held("me", "testnet.1sat.app"),
		];
		assert.deepEqual(primaryFirst(handles, "test"), [
			"@away@other.example",
			"@me@testnet.1sat.app",
			"@work@work.example",
		]);
		const boxes = await messageboxesOf(
			handles,
			"test",
			OWN_KEY,
			resolver({
				"@me@testnet.1sat.app": resolution("https://box.testnet.example"),
				"@away@other.example": resolution("https://box.other.example"),
				"@work@work.example": resolution("https://box.testnet.example"),
			}),
			{ designations: ["@away@other.example", "@foreign@1sat.app"] },
		);
		assert.equal(boxes.own, "https://box.other.example");
		assert.deepEqual(boxes.hosts, [
			"https://box.other.example",
			"https://box.testnet.example",
		]);
		assert.deepEqual(boxes.unresolved, []);
	});

	it("has no messagebox without a handle, and asks nobody", async () => {
		let asked = false;
		const boxes = await accountMessageboxes(
			{
				listCertificates: async () => ({
					totalCertificates: 0,
					certificates: [],
				}),
				decrypt: async () => {
					throw new Error("nothing to decrypt");
				},
				getPublicKey: async () => {
					asked = true;
					return { publicKey: OWN_KEY };
				},
			} as unknown as WalletInterface,
			"test",
			{
				resolve: async () => {
					asked = true;
					throw new Error("no handle to resolve");
				},
			},
		);
		assert.deepEqual(boxes, {
			handles: [],
			own: null,
			hosts: [],
			unresolved: [],
		});
		assert.equal(asked, false);
	});

	it("keeps no box from a handle that is another key's, revoked, not https or unresolvable", async () => {
		const handles = [
			held("me", "testnet.1sat.app"),
			held("sold", "a.example"),
			held("revoked", "a.example"),
			held("plain", "a.example"),
			held("gone", "a.example"),
			held("ok", "a.example"),
		];
		const boxes = await messageboxesOf(
			handles,
			"test",
			OWN_KEY,
			resolver({
				"@me@testnet.1sat.app": resolution("https://me.example"),
				"@sold@a.example": resolution("https://sold.example", 60, {
					identityKey: `03${"2e".repeat(32)}`,
				}),
				"@revoked@a.example": resolution("https://revoked.example", 60, {
					revoked: true,
				}),
				"@plain@a.example": resolution("http://plain.example"),
				"@gone@a.example": new Error("HTTP 404"),
				"@ok@a.example": resolution("https://ok.example"),
			}),
		);
		assert.equal(boxes.own, null);
		assert.deepEqual(boxes.choices, ["@me@testnet.1sat.app", "@ok@a.example"]);
		assert.deepEqual(boxes.hosts, ["https://me.example", "https://ok.example"]);
		assert.deepEqual(boxes.unresolved, [
			"@sold@a.example",
			"@revoked@a.example",
			"@plain@a.example",
			"@gone@a.example",
		]);
		// Each is logged in full.
		assert.equal(handleLogs().length, 4);
	});

	it("has no own box when the primary handle doesn't resolve, and never takes another's", async () => {
		const boxes = await messageboxesOf(
			[held("me", "testnet.1sat.app"), held("ok", "a.example")],
			"test",
			OWN_KEY,
			resolver({
				"@me@testnet.1sat.app": new Error("HTTP 503"),
				"@ok@a.example": resolution("https://ok.example"),
			}),
			{ designations: ["@me@testnet.1sat.app"], choice: "@ok@a.example" },
		);
		assert.equal(boxes.own, null);
		assert.deepEqual(boxes.hosts, ["https://ok.example"]);
		assert.deepEqual(boxes.unresolved, ["@me@testnet.1sat.app"]);
	});
	it("rejects a same-key response for a different handle and a query-bearing box", async () => {
		const boxes = await messageboxesOf(
			[held("alice", "custom.example"), held("work", "custom.example")],
			"test",
			OWN_KEY,
			resolver({
				"@alice@custom.example": resolution("https://wrong.example", 0, {
					handle: "bob",
				}),
				"@work@custom.example": resolution("https://box.example/inbox?wrong=1"),
			}),
		);
		assert.deepEqual(boxes.hosts, []);
		assert.deepEqual(boxes.unresolved, [
			"@alice@custom.example",
			"@work@custom.example",
		]);
	});

	it("checks the manifest certifier, signed binding and outpoint", async () => {
		const signer = new ProtoWallet(PrivateKey.fromRandom());
		const certifier = (await signer.getPublicKey({ identityKey: true }))
			.publicKey;
		const handle = "@alice@custom.example";
		const cert = new Certificate(
			HANDLE_CERT_TYPE,
			Utils.toBase64(Array(32).fill(1)),
			OWN_KEY,
			certifier,
			`${"b".repeat(64)}.0`,
			{
				handle: Utils.toBase64(Utils.toArray("alice", "utf8")),
				domain: Utils.toBase64(Utils.toArray("custom.example", "utf8")),
			},
		);
		await cert.sign(signer);
		const reply = {
			...responseFor(handle, "https://box.example/inbox/"),
			certificate: cert,
		};
		let trust = certifier;
		let checked = 0;
		const deps = {
			fetch: (async (input) =>
				Response.json(
					String(input).endsWith("/manifest.json")
						? {
								metanet: {
									trust: { publicKey: trust },
									handles: { version: "1.0" },
								},
							}
						: reply,
				)) as typeof fetch,
			checkRevocation: async (outpoint: string, chain: string) => {
				assert.equal(outpoint, cert.revocationOutpoint);
				assert.equal(chain, "test");
				checked++;
			},
		};
		assert.equal(
			(await resolveVerifiedHandle(handle, "test", undefined, deps)).messagebox,
			"https://box.example/inbox",
		);
		trust = OWN_KEY;
		await assert.rejects(
			resolveVerifiedHandle(handle, "test", undefined, deps),
			/manifest/,
		);
		trust = certifier;
		await assert.rejects(
			resolveVerifiedHandle(handle, "test", undefined, {
				...deps,
				checkRevocation: async () => {
					throw new Error("spent");
				},
			}),
			/spent/,
		);
		cert.fields.handle = Utils.toBase64(Utils.toArray("bob", "utf8"));
		await assert.rejects(
			resolveVerifiedHandle(handle, "test", undefined, deps),
			/manifest/,
		);
		assert.equal(checked, 1);
	});

	it("honors the holder's signed designation over a built-in handle", async () => {
		const subject = new ProtoWallet(PrivateKey.fromRandom());
		const issuer = new ProtoWallet(PrivateKey.fromRandom());
		const subjectKey = (await subject.getPublicKey({ identityKey: true }))
			.publicKey;
		const issue = (
			signer: ProtoWallet,
			handle: string,
			domain: string,
			type = HANDLE_CERT_TYPE,
		) =>
			MasterCertificate.issueCertificateForSubject(
				signer,
				subjectKey,
				{ handle, domain },
				type,
			);
		const certificates = await Promise.all([
			issue(issuer, "alice", "testnet.1sat.app"),
			issue(issuer, "work", "custom.example"),
			issue(
				subject,
				"work",
				"custom.example",
				"myjPvkwiyYPEpN5LrLLePQFYA7R6ES8TqTFGOAYg/V0=",
			),
		]);
		const boxes = await accountMessageboxes(
			{
				getPublicKey: subject.getPublicKey.bind(subject),
				decrypt: subject.decrypt.bind(subject),
				listCertificates: async () => ({
					totalCertificates: certificates.length,
					certificates: certificates.map((cert) => ({
						...cert,
						signature: cert.signature ?? "",
						keyring: cert.masterKeyring,
					})),
				}),
			},
			"test",
			{
				resolve: async (h) =>
					responseFor(
						h,
						`https://box.example/${parseHandle(h).handle}`,
						subjectKey,
					),
			},
		);
		assert.equal(boxes.own, "https://box.example/work");
		assert.deepEqual(boxes.hosts, [
			"https://box.example/work",
			"https://box.example/alice",
		]);
	});

	for (const inbox of ["paymail", "cosign"] as const) {
		it(`collects queued ${inbox} deliveries from the former primary after a change`, async () => {
			const heldHandles = [
				held("alice", "testnet.1sat.app"),
				held("work", "custom.example"),
			];
			const oldBox = "https://boxes.example/old";
			const newBox = "https://boxes.example/new";
			const resolve = resolver({
				"@alice@testnet.1sat.app": resolution(oldBox),
				"@work@custom.example": resolution(newBox),
			});
			const before = await messageboxesOf(
				heldHandles,
				"test",
				OWN_KEY,
				resolve,
				{ choice: "@alice@testnet.1sat.app" },
			);
			const queue = new Set([before.own]);
			const after = await messageboxesOf(
				heldHandles,
				"test",
				OWN_KEY,
				resolve,
				{ choice: "@work@custom.example" },
			);
			const visited: string[] = [];
			assert.deepEqual(
				await syncResolvedInboxes(after, inbox, async (box) => {
					visited.push(box);
					return { processed: queue.delete(box) ? 1 : 0, failed: 0 };
				}),
				{ processed: 1, failed: 0 },
			);
			assert.deepEqual(visited, [newBox, oldBox]);
			assert.equal(queue.size, 0);
		});
	}
});

describe("1Color receive view", () => {
	const view = readFileSync(
		join(process.cwd(), "components/wallet/one-color-receive.tsx"),
		"utf8",
	);

	it("says tokens arrive at a handle", () => {
		assert.match(view, /sent to a handle, not to an address/);
		assert.match(view, /<QRCodeSVG size=\{160\} value=\{handle\} \/>/);
		assert.match(view, /export function OneColorReceiveDialog/);
	});

	it("opens from the Tokens section", () => {
		const grid = readFileSync(
			join(process.cwd(), "components/wallet/tokens-section.tsx"),
			"utf8",
		);
		assert.match(
			grid,
			/oneColorAccess === "ready" \? <OneColorReceiveDialog \/> : null/,
		);
	});
});

describe("handle surfaces stay calm", () => {
	it("shows the Handle inbox row only to a wallet holding a handle", () => {
		const status = readFileSync(
			join(process.cwd(), "components/wallet/wallet-connection-status.tsx"),
			"utf8",
		);
		assert.match(
			status,
			/const holdsHandle = \(handles\.data\?\.length \?\? 0\) > 0;/,
		);
		assert.match(status, /\.\.\.\(holdsHandle/);
	});

	it("reads handles again on focus and whenever the receive view opens", () => {
		const hook = readFileSync(
			join(process.cwd(), "hooks/use-wallet-handles.ts"),
			"utf8",
		);
		assert.match(hook, /refetchOnWindowFocus: "always"/);
		const view = readFileSync(
			join(process.cwd(), "components/wallet/one-color-receive.tsx"),
			"utf8",
		);
		assert.match(view, /useWalletHandles\(\{ refetchOnMount: "always" \}\)/);
		// One QR, for the selected handle.
		assert.equal(view.match(/<QRCodeSVG/g)?.length, 1);
		assert.match(view, /<HandleQr handle=\{selected\} \/>/);
	});
});
