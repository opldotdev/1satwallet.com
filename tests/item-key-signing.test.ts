import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { describe, it } from "node:test";
import {
	createAssetPermissionModules,
	type PromptRequest,
} from "@1sat/permission-module";
import { PERMISSION_SCHEME_IDS } from "@1sat/types";
import type { WalletInterface } from "@bsv/sdk";
import { WalletPermissionsManager } from "@bsv/wallet-toolbox-client";
import {
	appAssetModules,
	isItemKeyProtocol,
} from "@/lib/wallet/item-key-signing";
import { guardModuleIdentifiers } from "@/lib/wallet/module-identifier-guard";
import { PERMISSIONS_CONFIG } from "@/lib/wallet/permissions-config";

const ADMIN = "1satwallet.com";
const APP = "app.example.com";
const PURCHASE_KEY = `${"ab".repeat(32)}.0`;

type SignArgs = Parameters<WalletInterface["createSignature"]>[0];
const signArgs = (
	name: string,
	extra: Record<string, unknown> = {},
	level = 0,
): SignArgs =>
	({
		protocolID: [level, name],
		keyID: "1sat 0",
		counterparty: "self",
		data: [1, 2, 3],
		...extra,
	}) as SignArgs;

/** The provider's wiring over a wallet that records what it signs. */
const setup = (answer: boolean) => {
	const signed: SignArgs[] = [];
	const asked: PromptRequest[] = [];
	const managerAsked: string[] = [];
	const wallet = {
		createSignature: async (args: SignArgs) => {
			signed.push(args);
			return { signature: [1] };
		},
		getPublicKey: async () => ({ publicKey: `02${"11".repeat(32)}` }),
		createHmac: async () => ({ hmac: [1] }),
		listOutputs: async () => ({ totalOutputs: 0, outputs: [] }),
	} as unknown as WalletInterface;
	const promptHandler = async (request: PromptRequest) => {
		asked.push(request);
		return answer;
	};
	const manager = guardModuleIdentifiers(
		new WalletPermissionsManager(wallet, ADMIN, {
			...PERMISSIONS_CONFIG,
			permissionModules: appAssetModules({
				modules: createAssetPermissionModules({
					wallet,
					promptHandler,
					adminOriginator: ADMIN,
				}),
				wallet,
				adminOriginator: ADMIN,
				promptHandler,
			}),
		}),
		ADMIN,
		promptHandler,
	);
	manager.bindCallback("onProtocolPermissionRequested", async (request) => {
		managerAsked.push(request.protocolID?.[1] ?? "");
		await manager.denyPermission(request.requestID);
	});
	return { manager, signed, asked, managerAsked };
};

const ITEM_NAMES = [
	"onesat",
	"p 1sat",
	...PERMISSION_SCHEME_IDS.map((id) => `p ${id} keys`),
];

describe("an app's signature with an item key", () => {
	for (const name of ITEM_NAMES) {
		it(`asks once per signature under "${name}"`, async () => {
			const { manager, signed, asked } = setup(true);
			await manager.createSignature(signArgs(name), APP);
			await manager.createSignature(
				signArgs(name, {
					keyID: PURCHASE_KEY,
					data: undefined,
					hashToDirectlySign: Array(32).fill(7),
				}),
				APP,
			);
			assert.equal(asked.length, 2);
			assert.equal(signed.length, 2);
			for (const request of asked) {
				assert.equal(request.kind, "signature");
				assert.equal(request.originator, APP);
				assert.equal(request.summary, "Can send items or coins");
			}
			assert.equal(asked[1].payload.keyID, PURCHASE_KEY);
			assert.equal(asked[1].payload.dataLength, 32);
		});

		it(`signs nothing under "${name}" when declined`, async () => {
			const { manager, signed, asked } = setup(false);
			await assert.rejects(manager.createSignature(signArgs(name), APP), {
				name: "ItemKeySignatureDeclinedError",
			});
			assert.equal(asked.length, 1);
			assert.deepEqual(signed, []);
		});

		it(`refuses without asking under "${name}" when told not to ask`, async () => {
			const { manager, signed, asked } = setup(true);
			await assert.rejects(
				manager.createSignature(signArgs(name, { seekPermission: false }), APP),
				{ name: "ItemKeySignatureDeclinedError" },
			);
			assert.deepEqual(asked, []);
			assert.deepEqual(signed, []);
		});

		it(`does not ask the wallet itself under "${name}"`, async () => {
			const { manager, signed, asked } = setup(false);
			await manager.createSignature(signArgs(name), ADMIN);
			assert.equal(signed.length, 1);
			assert.deepEqual(asked, []);
		});
	}

	it("never reaches the wallet under another spelling", async () => {
		const { manager, signed } = setup(true);
		for (const name of ["OneSat", " onesat", "onesat\t", "P 1sat"])
			await assert.rejects(manager.createSignature(signArgs(name), APP), {
				name: "MisroutedModuleIdentifierError",
			});
		assert.deepEqual(signed, []);
	});

	it("is declined when no prompt is wired", async () => {
		const signed: unknown[] = [];
		const wallet = {
			createSignature: async (args: unknown) => {
				signed.push(args);
				return { signature: [1] };
			},
		} as unknown as WalletInterface;
		const manager = guardModuleIdentifiers(
			new WalletPermissionsManager(wallet, ADMIN, PERMISSIONS_CONFIG),
			ADMIN,
		);
		await assert.rejects(manager.createSignature(signArgs("onesat"), APP));
		assert.deepEqual(signed, []);
	});

	it("signs only on a plain yes", async () => {
		const { manager, signed } = setup("yes" as unknown as boolean);
		for (const name of ["onesat", "p 1sat"])
			await assert.rejects(manager.createSignature(signArgs(name), APP), {
				name: "ItemKeySignatureDeclinedError",
			});
		assert.deepEqual(signed, []);
	});

	it("signs what was asked about when the request changes meanwhile", async () => {
		const { manager, signed, asked } = setup(true);
		const args = signArgs("onesat");
		const pending = manager.createSignature(args, APP);
		args.keyID = "1sat 4";
		await pending;
		assert.equal(asked[0].payload.keyID, "1sat 0");
		assert.equal(signed[0].keyID, "1sat 0");
	});

	it("asks before the module is reached", async () => {
		const { modules, asked, passed } = passThrough([]);
		await assert.rejects(
			modules["1sat"].onRequest({
				method: "createSignature",
				args: signArgs("p 1sat"),
				originator: APP,
			}),
			{ name: "ItemKeySignatureDeclinedError" },
		);
		assert.equal(asked.length, 1);
		assert.deepEqual(passed, []);
	});
});

/** The wrapper over a module that records what reaches it. */
const passThrough = (held: { tag: string; outpoint: string }[]) => {
	const asked: PromptRequest[] = [];
	const passed: string[] = [];
	const wallet = {
		listOutputs: async ({ tags }: { tags: string[] }) => {
			const outputs = held
				.filter(({ tag }) => tags.includes(tag))
				.map(({ tag, ...output }) => ({ ...output, tags: [tag] }));
			return { totalOutputs: outputs.length, outputs };
		},
	} as unknown as WalletInterface;
	const modules = appAssetModules({
		modules: {
			"1sat": {
				onRequest: async (request: { method: string; args: object }) => {
					passed.push(request.method);
					return { args: request.args };
				},
				onResponse: async (response: unknown) => response,
			} as never,
		},
		wallet,
		adminOriginator: ADMIN,
		promptHandler: async (request) => {
			asked.push(request);
			return false;
		},
	}) as Record<string, { onRequest: (request: object) => Promise<object> }>;
	return { modules, asked, passed };
};

describe("the items an app's action names", () => {
	const HELD = [
		{ tag: "id:a1", outpoint: `${"a1".repeat(32)}.0` },
		{ tag: "id:b2", outpoint: `${"b2".repeat(32)}.0` },
		{ tag: "id:b3", outpoint: `${"b2".repeat(32)}.0` },
	];
	const request = (labels: string[], originator = APP) => ({
		method: "createAction",
		args: { description: "an action", labels },
		originator,
	});

	it("passes on held items, listings and plain labels", async () => {
		const { modules, passed } = passThrough(HELD);
		for (const labels of [
			["p 1sat create"],
			["p 1sat input id a1", "p 1sat input id b2"],
			["p bsv21 input id a1"],
			[`p 1sat input ${"cd".repeat(32)}.0`],
		])
			await modules["1sat"].onRequest(request(labels));
		assert.equal(passed.length, 4);
	});

	for (const [what, labels] of [
		["an ID that isn't held", ["p 1sat input id zz"]],
		["one good and one not", ["p 1sat input id a1", "p 1sat input id zz"]],
		["one item twice", ["p 1sat input id b2", "p 1sat input id b3"]],
		["one ID in two baskets", ["p 1sat input id a1", "p lock input id a1"]],
	] as [string, string[]][])
		it(`refuses ${what}`, async () => {
			const { modules, passed } = passThrough(HELD);
			await assert.rejects(modules["1sat"].onRequest(request(labels)), {
				name: "UnresolvedItemError",
			});
			assert.deepEqual(passed, []);
		});

	it("leaves the wallet's own actions to the module", async () => {
		const { modules, passed } = passThrough([]);
		await modules["1sat"].onRequest(request(["p 1sat input id a1"], ADMIN));
		assert.deepEqual(passed, ["createAction"]);
	});
});

describe("other keys are as they were", () => {
	it("leaves levels 1 and 2 to the manager's own prompt", async () => {
		const { manager, asked, managerAsked } = setup(true);
		for (const level of [1, 2])
			await assert.rejects(
				manager.createSignature(signArgs("onesat", {}, level), APP),
			);
		assert.deepEqual(asked, []);
		assert.deepEqual(managerAsked, ["onesat", "onesat"]);
	});

	it("doesn't ask about an app's own level 0 protocol or a public key", async () => {
		const { manager, signed, asked } = setup(false);
		await manager.createSignature(signArgs("some app notes"), APP);
		assert.equal(signed.length, 1);
		await manager.getPublicKey(
			{ protocolID: [0, "onesat"], keyID: "1sat 0", forSelf: true },
			APP,
		);
		assert.deepEqual(asked, []);
	});

	it("reads a protocolID as the wallet does", () => {
		assert.ok(isItemKeyProtocol([0, " OneSat "]));
		assert.ok(isItemKeyProtocol(["0", "onesat"]));
		assert.ok(isItemKeyProtocol([0, "p 1sat"]));
		assert.ok(!isItemKeyProtocol([0, "onesat2"]));
		assert.ok(!isItemKeyProtocol([0, "p color x"]));
		assert.ok(!isItemKeyProtocol(undefined));
	});
});

it("the provider wires the prompt for both kinds of name", () => {
	const source = readFileSync("providers/wallet-toolbox-provider.tsx", "utf8");
	assert.match(
		source,
		/appAssetModules\(\{\s*modules: createAssetPermissionModules\(/,
	);
	assert.match(
		source,
		/}\),\s*ADMIN_ORIGINATOR,\s*requestAssetPermission,\s*\);\s*const loadedState/,
	);
});
