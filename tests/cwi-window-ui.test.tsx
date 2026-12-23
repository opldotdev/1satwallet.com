import assert from "node:assert/strict";
import {
	after,
	afterEach,
	before,
	beforeEach,
	describe,
	it,
	mock as nodeMock,
} from "node:test";
import { GlobalRegistrator } from "@happy-dom/global-registrator";
import type { ReactNode } from "react";
import type { CWIChannel } from "../lib/cwi/channel";

const SETTLE_MS = 600;

const stubs: {
	wallet: Record<string, unknown>;
	toolbox: Record<string, unknown>;
} = { wallet: {}, toolbox: {} };

const wait = (ms: number) => new Promise((done) => setTimeout(done, ms));

const Relay = ({
	hook: useRelay,
	open,
}: {
	hook: typeof import("../lib/hooks/use-cwi-relay").useCWIRelay;
	open: () => CWIChannel;
}) => {
	useRelay(open);
	return null;
};

describe("connect window in a DOM", () => {
	let React: typeof import("react");
	let act: typeof import("react").act;
	let root: import("react-dom/client").Root;
	let container: HTMLElement;
	let createRoot: typeof import("react-dom/client").createRoot;
	let SettledPrompt: typeof import("../components/wallet/settled-prompt").SettledPrompt;
	let OneSatPermissionPrompt: typeof import("@1sat/permission-module-ui").OneSatPermissionPrompt;
	let useCWIRelay: typeof import("../lib/hooks/use-cwi-relay").useCWIRelay;
	const restore: [string, Record<string, unknown>][] = [];

	before(async () => {
		GlobalRegistrator.register();
		(
			globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }
		).IS_REACT_ACT_ENVIRONMENT = true;
		const { mock } = require("bun:test");
		for (const [path, stub] of [
			["@/providers/wallet-provider", { useWallet: () => stubs.wallet }],
			[
				"@/providers/wallet-toolbox-provider",
				{ useWalletToolbox: () => stubs.toolbox },
			],
		] as const) {
			const real = { ...(await import(path)) };
			restore.push([path, real]);
			mock.module(path, () => ({ ...real, ...stub }));
		}
		React = await import("react");
		act = React.act;
		({ createRoot } = await import("react-dom/client"));
		({ SettledPrompt } = await import("../components/wallet/settled-prompt"));
		({ OneSatPermissionPrompt } = await import("@1sat/permission-module-ui"));
		({ useCWIRelay } = await import("../lib/hooks/use-cwi-relay"));
	});

	after(async () => {
		const { mock } = require("bun:test");
		for (const [path, real] of restore) mock.module(path, () => real);
		delete (globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean })
			.IS_REACT_ACT_ENVIRONMENT;
		await GlobalRegistrator.unregister();
	});

	beforeEach(() => {
		container = document.createElement("div");
		document.body.appendChild(container);
		root = createRoot(container);
	});
	afterEach(async () => {
		await act(async () => root.unmount());
		container.remove();
	});
	const render = (node: ReactNode) => act(async () => root.render(node));

	describe("a prompt's first moments", () => {
		const approve = nodeMock.fn();
		const reject = nodeMock.fn();
		const mountPrompt = async () => {
			approve.mock.resetCalls();
			reject.mock.resetCalls();
			await render(
				<SettledPrompt>
					<OneSatPermissionPrompt
						onApprove={approve}
						onReject={reject}
						request={
							{
								kind: "signature",
								originator: "app.example",
								summary: "Sign",
								payload: {},
							} as never
						}
					/>
					<button type="button">Allow</button>
				</SettledPrompt>,
			);
		};
		const press = (
			key: string,
			repeat = false,
			target: Element = document.body,
		) => {
			const event = new KeyboardEvent("keydown", {
				key,
				repeat,
				bubbles: true,
				cancelable: true,
			});
			target.dispatchEvent(event);
			return event;
		};
		const fire = (type: string, pointerType: string) =>
			document.body.dispatchEvent(
				Object.assign(new Event(type, { bubbles: true }), { pointerType }),
			);
		const guarded = () => container.firstElementChild as HTMLElement;

		it("takes no Enter while it settles, and never one that is held down", async () => {
			await mountPrompt();
			press("Enter");
			assert.equal(approve.mock.callCount(), 0);
			await wait(SETTLE_MS + 100);
			press("Enter", true);
			assert.equal(approve.mock.callCount(), 0);
		});

		it("approves only by its button, not by Enter anywhere in the window", async () => {
			await mountPrompt();
			await wait(SETTLE_MS + 100);
			assert.equal(guarded().inert, false);
			const button = container.querySelector("button") as HTMLButtonElement;
			const enter = press("Enter", false, button);
			assert.equal(approve.mock.callCount(), 0);
			// The browser still presses the focused button.
			assert.equal(enter.defaultPrevented, false);
			press("Escape");
			assert.equal(reject.mock.callCount(), 1);
		});

		it("is announced as a dialog and takes the focus once it settles", async () => {
			await mountPrompt();
			assert.equal(guarded().getAttribute("role"), "dialog");
			assert.ok(guarded().getAttribute("aria-label"));
			assert.notEqual(document.activeElement, guarded());
			const focus = nodeMock.method(guarded(), "focus");
			await wait(SETTLE_MS + 100);
			// A long prompt must not move under the finger.
			assert.deepEqual(focus.mock.calls[0]?.arguments, [
				{ preventScroll: true },
			]);
			// The dialog, not a button: Enter must not answer by accident.
			assert.equal(document.activeElement, guarded());
		});

		it("takes the first tap after a tab switch, as iPhone Safari sends it", async () => {
			await mountPrompt();
			await wait(SETTLE_MS + 100);
			// Recorded in Safari on iOS 26.5: the page shows without the focus, and
			// gets it from the tap, before the click.
			fire("pointerdown", "touch");
			fire("pointerup", "touch");
			window.dispatchEvent(new Event("focus"));
			assert.equal(guarded().inert, false);
			fire("click", "touch");

			// A window brought to the front by anything else waits again.
			await wait(1100);
			window.dispatchEvent(new Event("focus"));
			assert.equal(guarded().inert, true);
			// So does one raised by the press: there the focus comes first.
			fire("pointerdown", "touch");
			assert.equal(guarded().inert, true);
		});

		it("waits when a mouse press comes with the window's focus, in either order", async () => {
			await mountPrompt();
			await wait(SETTLE_MS + 100);
			// The second press of a double-click on a site that raised this window.
			fire("pointerdown", "mouse");
			window.dispatchEvent(new Event("focus"));
			fire("pointerup", "mouse");
			assert.equal(guarded().inert, true);
		});

		it("waits again after every click or key, so rapid clicking can't get through", async () => {
			await mountPrompt();
			for (let i = 0; i < 5; i++) {
				await wait(200);
				document.body.dispatchEvent(
					new Event("pointerdown", { bubbles: true, cancelable: true }),
				);
				assert.equal(guarded().inert, true);
			}
			await wait(SETTLE_MS / 2);
			press("a");
			await wait(SETTLE_MS / 2 + 100);
			assert.equal(guarded().inert, true);
			await wait(SETTLE_MS / 2 + 100);
			assert.equal(guarded().inert, false);
		});
	});

	it("counts equal requests as separate prompts, so each one settles", async () => {
		const { activePromptKey } = await import(
			"../components/wallet/cwi-prompts"
		);
		// Two equal spends share a request id.
		const show = (activePermission: object | null) =>
			activePromptKey({ activePermission } as never);
		const first = { requestID: "spend" };
		const second = { requestID: "spend" };
		assert.equal(show(null), null);
		assert.equal(show(first), show(first));
		assert.notEqual(show(first), show(second));
	});

	describe("locking while the wallet is still opening", () => {
		it("ends what was queued, so nothing is sent after the next unlock", async () => {
			const { createLocalChannel } = await import("../lib/cwi/channel");
			const { createSessionBase, createSessionEnvelope } = await import(
				"../lib/cwi/types"
			);
			const hub = createLocalChannel();
			const app = hub.open();
			const replies: Record<string, unknown>[] = [];
			let leaderId = "";
			app.addEventListener("message", (event) => {
				const data = (event as MessageEvent).data;
				if (data.type === "cwi-session-accept") leaderId = data.leaderId;
				if (data.type === "cwi-response") replies.push(data);
			});
			const session = {
				sessionId: "s",
				sessionToken: "t".repeat(43),
				browserOrigin: "https://app.example",
				originator: "app.example",
			};
			let sends = 0;
			const manager = {
				bindCallback: () => 1,
				unbindCallback: () => {},
				waitForAuthentication: async () => ({ authenticated: true }),
				createAction: async () => {
					sends += 1;
					return { txid: "t" };
				},
			};

			// Unlocked, with the wallet still opening: no manager yet.
			stubs.wallet = { hasWallet: true, isWalletLocked: false };
			stubs.toolbox = { chain: "test", permissionsManager: null };
			await render(<Relay hook={useCWIRelay} open={hub.open} />);
			app.postMessage({
				...createSessionBase(session),
				type: "cwi-session-open",
			});
			await act(() => wait(10));
			assert.ok(leaderId);
			const send = (id: string, call: string) =>
				app.postMessage({
					...createSessionEnvelope({ ...session, leaderId }),
					type: "cwi-request",
					id,
					call,
					args: {},
				});
			send("auth", "waitForAuthentication");
			send("create", "createAction");
			await act(() => wait(10));

			stubs.wallet = { hasWallet: true, isWalletLocked: true };
			await render(<Relay hook={useCWIRelay} open={hub.open} />);
			await act(() => wait(10));
			stubs.wallet = { hasWallet: true, isWalletLocked: false };
			stubs.toolbox = { chain: "test", permissionsManager: manager };
			await render(<Relay hook={useCWIRelay} open={hub.open} />);
			await act(() => wait(700));

			assert.equal(sends, 0);
			assert.deepEqual(
				replies.map(({ id, status }) => [id, status]),
				[
					["auth", "error"],
					["create", "error"],
				],
			);
		});
	});
});
