import assert from "node:assert/strict";
import { describe, it } from "node:test";
import { LockingScript, Transaction, type WalletInterface } from "@bsv/sdk";
import { createElement } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { toast } from "sonner";
import { PaymentAlertsSetting } from "@/components/wallet/payment-alerts-setting";
import { announceInboxReceipt } from "@/lib/wallet/announce-arrival";
import {
	alertPermission,
	arrivalAlertOf,
	dedupeReceiptOutpoints,
	type InboxReceipt,
	refreshAlertPermission,
	showSystemAlert,
	subscribeAlertPermission,
	withReceiptOutpoints,
} from "@/lib/wallet/arrival-alerts";
import {
	loadIncomingPayments,
	saveInboxSync,
} from "@/lib/wallet/incoming-payments";

const empty: InboxReceipt = { peerPay: [], paymail: [], tokens: [] };
const alertOf = (receipt: InboxReceipt) =>
	arrivalAlertOf(receipt, "main", "account");

describe("arrival alerts", () => {
	it("says nothing when the inbox took nothing", () => {
		assert.equal(alertOf(empty), null);
	});

	it("names the amount of a PeerPay payment", () => {
		const alert = alertOf({
			...empty,
			peerPay: [{ key: "p1", satoshis: 1500 }],
		});
		assert.equal(alert?.title, "Payment received");
		assert.equal(alert?.body, "1,500 sats");
	});

	it("counts payments and leaves out a total it can't know", () => {
		const alert = alertOf({
			...empty,
			peerPay: [{ key: "p1", satoshis: 1000 }],
			paymail: ["m1"],
		});
		assert.equal(alert?.title, "2 payments received");
		assert.equal(alert?.body, "Added to your wallet.");
	});

	it("announces token deliveries", () => {
		assert.equal(
			alertOf({ ...empty, tokens: ["t1"] })?.title,
			"Tokens received",
		);
	});

	it("uses stable tags scoped by receipt, account, and chain", () => {
		const peerPay = (key: string): InboxReceipt => ({
			...empty,
			peerPay: [{ key, satoshis: 7 }],
		});
		for (const [first, second] of [
			[peerPay("p1"), peerPay("p2")],
			[
				{ ...empty, paymail: ["m1"] },
				{ ...empty, paymail: ["m2"] },
			],
			[
				{ ...empty, tokens: ["t1"] },
				{ ...empty, tokens: ["t2"] },
			],
		] satisfies [InboxReceipt, InboxReceipt][]) {
			assert.notEqual(alertOf(first)?.tag, alertOf(second)?.tag);
			assert.notEqual(
				alertOf(first)?.tag,
				arrivalAlertOf(first, "test", "account")?.tag,
			);
			assert.notEqual(
				alertOf(first)?.tag,
				arrivalAlertOf(first, "main", "other")?.tag,
			);
		}
		assert.equal(
			alertOf({ ...empty, paymail: ["m1", "m2"] })?.tag,
			alertOf({ ...empty, paymail: ["m2", "m1"] })?.tag,
		);
	});

	it("deduplicates paymail and cosign outpoints across different batches per chain and account", () => {
		const data = new Map<string, string>();
		const storage = {
			getItem: (key: string) => data.get(key) ?? null,
			setItem: (key: string, value: string) => data.set(key, value),
		};
		const first = { ...empty, paymail: ["tx.0"], tokens: ["tx.1"] };
		assert.deepEqual(
			dedupeReceiptOutpoints(first, "main", "a", storage),
			first,
		);
		assert.deepEqual(
			dedupeReceiptOutpoints(first, "main", "a", storage),
			empty,
		);
		const batch = {
			...empty,
			paymail: ["tx.0", "new.0"],
			tokens: ["tx.1", "new.1", "new.1"],
		};
		assert.deepEqual(dedupeReceiptOutpoints(batch, "main", "a", storage), {
			...empty,
			paymail: ["new.0"],
			tokens: ["new.1"],
		});
		assert.deepEqual(
			dedupeReceiptOutpoints(first, "test", "a", storage),
			first,
		);
		assert.deepEqual(
			dedupeReceiptOutpoints(first, "main", "b", storage),
			first,
		);
	});

	it("records only wallet-accepted outpoints and distinguishes outputs of the same transaction", async () => {
		const outpoints: string[] = [];
		const wallet = withReceiptOutpoints(
			{
				async internalizeAction({ outputs }) {
					if (outputs[0]?.outputIndex === 2) throw new Error("refused");
					return { accepted: true };
				},
			} as WalletInterface,
			outpoints,
		);
		const tx = new Transaction();
		tx.addOutput({ satoshis: 5, lockingScript: LockingScript.fromHex("51") });
		tx.addOutput({ satoshis: 5, lockingScript: LockingScript.fromHex("51") });
		const internalize = (outputIndex: number) =>
			wallet.internalizeAction({
				tx: tx.toAtomicBEEF(),
				outputs: [{ outputIndex, protocol: "basket insertion" }],
				description: "receipt test",
			});
		await internalize(0);
		await internalize(1);
		await assert.rejects(internalize(2), /refused/);
		assert.deepEqual(outpoints, [`${tx.id("hex")}.0`, `${tx.id("hex")}.1`]);
	});
});

function withBrowser(
	run: (browser: {
		window: EventTarget;
		navigator: { userAgent: string; serviceWorker?: ServiceWorkerContainer };
		notification: {
			permission: NotificationPermission;
			requests: number;
			shown: number;
		};
	}) => Promise<void>,
) {
	const win = new EventTarget();
	const nav = { userAgent: "Desktop" };
	const notification = {
		permission: "default" as NotificationPermission,
		requests: 0,
		shown: 0,
	};
	class TestNotification {
		static get permission() {
			return notification.permission;
		}
		static async requestPermission() {
			notification.requests += 1;
			notification.permission = "granted";
			return notification.permission;
		}
		constructor() {
			notification.shown += 1;
		}
	}
	const data = new Map<string, string>();
	Object.assign(win, {
		Notification: TestNotification,
		localStorage: {
			getItem: (key: string) => data.get(key) ?? null,
			setItem: (key: string, value: string) => data.set(key, value),
		},
	});
	const previousWindow = Object.getOwnPropertyDescriptor(globalThis, "window");
	const previousDocument = Object.getOwnPropertyDescriptor(
		globalThis,
		"document",
	);
	const previousNavigator = Object.getOwnPropertyDescriptor(
		globalThis,
		"navigator",
	);
	Object.defineProperty(globalThis, "window", {
		configurable: true,
		value: win,
	});
	Object.defineProperty(globalThis, "navigator", {
		configurable: true,
		value: nav,
	});
	Object.defineProperty(globalThis, "document", {
		configurable: true,
		value: { visibilityState: "visible" },
	});
	return run({ window: win, navigator: nav, notification }).finally(() => {
		if (previousWindow)
			Object.defineProperty(globalThis, "window", previousWindow);
		else Reflect.deleteProperty(globalThis, "window");
		if (previousNavigator)
			Object.defineProperty(globalThis, "navigator", previousNavigator);
		else Reflect.deleteProperty(globalThis, "navigator");
		if (previousDocument)
			Object.defineProperty(globalThis, "document", previousDocument);
		else Reflect.deleteProperty(globalThis, "document");
	});
}

describe("browser payment alerts", () => {
	it("shows live subscription failure in Settings", () => {
		const html = renderToStaticMarkup(
			createElement(PaymentAlertsSetting, { liveInboxFailed: true }),
		);
		assert.match(html, /Live inbox connection failed/);
	});

	it("marks Android without a service worker unavailable even with permission granted", () =>
		withBrowser(async ({ navigator, notification }) => {
			navigator.userAgent = "Mozilla/5.0 (Linux; Android 15) Chrome/130.0";
			notification.permission = "granted";
			assert.equal(await refreshAlertPermission(), "unsupported");
			await showSystemAlert({ title: "Payment", body: "", tag: "payment" });
			assert.equal(notification.shown, 0);
			assert.equal(notification.requests, 0);
		}));

	it("uses the active service worker registration for delivery", () =>
		withBrowser(async ({ navigator, notification }) => {
			navigator.userAgent = "Android";
			notification.permission = "granted";
			const tags: (string | undefined)[] = [];
			navigator.serviceWorker = Object.assign(new EventTarget(), {
				async getRegistration() {
					return {
						active: {},
						async showNotification(
							_title: string,
							options: NotificationOptions,
						) {
							tags.push(options.tag);
						},
					};
				},
			}) as unknown as ServiceWorkerContainer;
			assert.equal(await refreshAlertPermission(), "granted");
			await showSystemAlert({ title: "Payment", body: "", tag: "payment" });
			assert.deepEqual(tags, ["payment"]);
			assert.equal(notification.shown, 0);
		}));

	it("clears a pending PeerPay alert only after delivery", () =>
		withBrowser(async ({ notification }) => {
			const scope = { chain: "main" as const, identityKey: "pending-alert" };
			const key = "pending-payment";
			saveInboxSync(scope, {
				updates: [
					{
						key,
						sender: "sender",
						messageId: key,
						host: "host",
						satoshis: 1000,
						createdAt: null,
						status: "received",
						reason: null,
						updatedAt: 1,
					},
				],
				listedHosts: [],
				listedKeys: new Set(),
				unreachableHosts: [],
			});
			const receipt = {
				...empty,
				peerPay: loadIncomingPayments(scope).pendingAlerts,
			};
			Object.defineProperty(document, "visibilityState", {
				configurable: true,
				value: "hidden",
			});
			await announceInboxReceipt(receipt, scope.chain, scope.identityKey);
			assert.equal(notification.requests, 0);
			assert.equal(loadIncomingPayments(scope).pendingAlerts.length, 1);
			notification.permission = "granted";
			await announceInboxReceipt(receipt, scope.chain, scope.identityKey);
			assert.equal(notification.shown, 1);
			assert.deepEqual(loadIncomingPayments(scope).pendingAlerts, []);
			await announceInboxReceipt(receipt, scope.chain, scope.identityKey);
			assert.equal(notification.shown, 1);
		}));

	it("publishes permission granted by a toast click and refreshes on focus without prompting", () =>
		withBrowser(async ({ window, notification }) => {
			const states: string[] = [];
			const unsubscribe = subscribeAlertPermission(() =>
				states.push(alertPermission()),
			);
			const receipt = { ...empty, paymail: ["toast-receipt"] };
			const id = arrivalAlertOf(receipt, "main", "toast-account")?.tag;
			try {
				await announceInboxReceipt(receipt, "main", "toast-account");
				assert.equal(alertPermission(), "default");
				assert.equal(notification.requests, 0);
				const queued = toast.getToasts().find((entry) => entry.id === id);
				const action = queued && "action" in queued ? queued.action : undefined;
				assert.ok(action && typeof action === "object" && "onClick" in action);
				await action.onClick({} as Parameters<typeof action.onClick>[0]);
				assert.equal(notification.requests, 1);
				assert.deepEqual(states, ["default", "granted"]);
				notification.permission = "denied";
				window.dispatchEvent(new Event("focus"));
				await new Promise((resolve) => setTimeout(resolve, 0));
				assert.deepEqual(states, ["default", "granted", "denied"]);
				assert.equal(notification.requests, 1);
			} finally {
				unsubscribe();
			}
		}));
});
