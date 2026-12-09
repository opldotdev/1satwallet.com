"use client";

import type { OneSatContext } from "@1sat/actions";
import {
	createContext as createActionContext,
	syncAddresses,
} from "@1sat/actions";
import type { AddressManager, OneSatServices } from "@1sat/wallet-browser";
import type { WalletInterface } from "@bsv/sdk";
import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import { isOneColorAvailable } from "@/lib/chain-endpoints";
import { RECEIVE_ADDRESS_PREFIX } from "@/lib/receive-address-manager";
import { reportDiagnostic } from "@/lib/runtime-diagnostics";
import type { InboxReceipt } from "@/lib/wallet/arrival-alerts";
import type { ColorOverlayResolver } from "@/lib/wallet/color-overlay";
import {
	type AccountMessageboxes,
	accountMessageboxes,
	createHandleInboxSync,
	syncResolvedInboxes,
} from "@/lib/wallet/handles";
import { loadIncomingPayments } from "@/lib/wallet/incoming-payments";
import {
	type LiveInbox,
	type LiveInboxTask,
	startAccountLiveInbox,
} from "@/lib/wallet/live-inbox";
import {
	messageBoxClientFor,
	syncAccountPeerPayInbox,
} from "@/lib/wallet/peerpay-inbox";
import {
	openReceiveAddressStore,
	syncReceiveAddresses,
} from "@/lib/wallet/receive-address-sync";
import { syncDeliveryInbox } from "@/lib/wallet/sync-delivery-inbox";

export type SyncTaskName =
	| "addresses"
	| "receiveAddresses"
	| "payments"
	| "cosignDeliveries"
	| "handleInbox";
export type SyncTaskStatus =
	| "idle"
	| "running"
	| "succeeded"
	| "failed"
	| "provider-managed";

export interface SyncTaskState {
	status: SyncTaskStatus;
	lastRunAt: number | null;
	processed: number | null;
	failed: number | null;
	error: string | null;
}

export type SyncTasksState = Record<SyncTaskName, SyncTaskState>;

interface SyncTaskResult {
	processed: number;
	failed: number;
}

type SyncJob = () => Promise<SyncTaskResult>;

/** The Receive address task is optional; a run given no job for it skips it. */
type SyncJobs = Record<Exclude<SyncTaskName, "receiveAddresses">, SyncJob> & {
	receiveAddresses?: SyncJob;
};

const TASK_NAMES: readonly SyncTaskName[] = [
	"addresses",
	"payments",
	"cosignDeliveries",
	"handleInbox",
	"receiveAddresses",
];

/** What a live push into each box runs. */
const LIVE_TASKS: Record<LiveInboxTask, readonly SyncTaskName[]> = {
	payments: ["payments"],
	cosignDeliveries: ["cosignDeliveries"],
};

/** What the handle inbox timer runs between full syncs. */
const HANDLE_INBOX_ONLY: readonly SyncTaskName[] = ["handleInbox"];

/** How often the handle inboxes are collected while the page is visible (Yours `HANDLE_INBOX_SYNC_INTERVAL_MS`). */
export const HANDLE_INBOX_SYNC_INTERVAL_MS = 60_000;

const PAYMENT_INBOX_TASKS = ["payments", "cosignDeliveries"] as const;
export const PAYMENT_INBOX_SYNC_INTERVAL_MS = 60_000;

/** Paid messages and pushes routed to another server process require polling. */
export function startPaymentInboxPolling(
	run: (tasks: typeof PAYMENT_INBOX_TASKS) => void,
): () => void {
	const timer = setInterval(
		() => run(PAYMENT_INBOX_TASKS),
		PAYMENT_INBOX_SYNC_INTERVAL_MS,
	);
	return () => clearInterval(timer);
}

export function createSyncTasksState(
	status: SyncTaskStatus = "idle",
): SyncTasksState {
	return Object.fromEntries(
		TASK_NAMES.map((name) => [
			name,
			{
				status,
				lastRunAt: null,
				processed: null,
				failed: null,
				error: null,
			},
		]),
	) as SyncTasksState;
}

export function shouldRunOwnedSync(input: {
	isInitialized: boolean;
	ownedByWebsite: boolean;
	isVisible: boolean;
	hasWallet: boolean;
	hasServices: boolean;
	hasIdentity: boolean;
	hasAddressManager: boolean;
}): boolean {
	return Object.values(input).every(Boolean);
}

export interface SyncCoordinator {
	/**
	 * Runs `names` (every task by default) in order. A run asked for while one
	 * is in flight joins it when that run covers every name asked for;
	 * otherwise it starts once that run ends. A `fresh` run (a live push's)
	 * never joins a run in flight, which may have read the box before the
	 * message landed: it starts once that run ends. A `silent` run (the inbox
	 * timer's) never shows as running and publishes a task only when its
	 * outcome changed.
	 */
	run: (
		jobs: SyncJobs,
		names?: readonly SyncTaskName[],
		options?: { silent?: boolean; fresh?: boolean },
	) => { promise: Promise<boolean>; started: boolean };
	reset: (status?: SyncTaskStatus) => void;
	stop: () => Promise<void>;
}

/** Coordinates the upstream one-shot actions without overlapping runs. */
export function createSyncCoordinator(
	onChange: (state: SyncTasksState) => void,
	now: () => number = Date.now,
): SyncCoordinator {
	let state = createSyncTasksState();
	let generation = 0;
	let active: Promise<boolean> | null = null;
	let activeNames: readonly SyncTaskName[] = [];
	let queued: {
		promise: Promise<boolean>;
		names: Set<SyncTaskName>;
		silent: boolean;
		jobs: SyncJobs;
	} | null = null;

	const emit = (next: SyncTasksState) => {
		state = next;
		onChange(next);
	};

	const update = (name: SyncTaskName, task: SyncTaskState) => {
		emit({ ...state, [name]: task });
	};

	const sameOutcome = (a: SyncTaskState, b: SyncTaskState) =>
		a.status === b.status &&
		a.processed === b.processed &&
		a.failed === b.failed &&
		a.error === b.error;

	const run: SyncCoordinator["run"] = (jobs, names = TASK_NAMES, options) => {
		const silent = options?.silent === true;
		// A silent run leaves an unchanged outcome alone, so the page stays still.
		const finish = (name: SyncTaskName, task: SyncTaskState) => {
			if (silent && sameOutcome(state[name], task)) return;
			update(name, task);
		};
		if (active) {
			if (
				options?.fresh !== true &&
				names.every((name) => activeNames.includes(name))
			) {
				return { promise: active, started: false };
			}
			if (queued) {
				for (const name of names) queued.names.add(name);
				queued.silent &&= silent;
				queued.jobs.receiveAddresses ??= jobs.receiveAddresses;
				return { promise: queued.promise, started: false };
			}
			const requestedGeneration = generation;
			const pending = {
				names: new Set(names),
				silent,
				jobs: { ...jobs },
				promise: active.then((): Promise<boolean> | boolean => {
					if (queued === pending) queued = null;
					if (requestedGeneration !== generation) return false;
					return run(pending.jobs, [...pending.names], {
						silent: pending.silent,
					}).promise;
				}),
			};
			queued = pending;
			return { promise: pending.promise, started: true };
		}

		const runGeneration = generation;
		activeNames = names;
		active = (async () => {
			for (const name of TASK_NAMES) {
				if (!names.includes(name)) continue;
				const job = jobs[name];
				if (!job) continue;
				if (runGeneration !== generation) return false;
				if (!silent) {
					update(name, { ...state[name], status: "running", error: null });
				}
				try {
					const result = await job();
					if (runGeneration !== generation) return false;
					finish(name, {
						status: result.failed > 0 ? "failed" : "succeeded",
						lastRunAt: now(),
						processed: result.processed,
						failed: result.failed,
						error:
							result.failed > 0
								? `${result.failed} item${result.failed === 1 ? "" : "s"} failed`
								: null,
					});
				} catch (error) {
					reportDiagnostic({
						category: "provider",
						code: "provider.failed",
						operation: `wallet.sync.${name}`,
						recoverable: true,
					});
					console.error(`[sync] ${name} task threw`, error);
					if (runGeneration !== generation) return false;
					finish(name, {
						status: "failed",
						lastRunAt: now(),
						processed: null,
						failed: null,
						error: "Sync task failed. Try again.",
					});
				}
			}
			return runGeneration === generation;
		})();
		const startedPromise = active;
		void startedPromise.finally(() => {
			if (active === startedPromise) active = null;
		});
		return { promise: startedPromise, started: true };
	};

	return {
		run,
		reset(status = "idle") {
			generation += 1;
			activeNames = [];
			queued = null;
			emit(createSyncTasksState(status));
		},
		async stop() {
			generation += 1;
			const pending = active;
			if (pending) await pending;
			if (active === pending) active = null;
			if (queued) await queued.promise;
		},
	};
}

interface UseSyncEngineOptions {
	isInitialized: boolean;
	ownedByWebsite: boolean;
	wallet: WalletInterface | null;
	services: OneSatServices | null;
	identityKey: string | null;
	chain: "main" | "test";
	addressManagerReady: boolean;
	addressManagerRef: React.RefObject<AddressManager | null>;
	/** The 1Color context (manager as admin). Null off testnet. */
	colorContext: OneSatContext | null;
	/** The 1Color overlay, for `resolveOrigin`. Null off testnet. */
	colorOverlay: ColorOverlayResolver | null;
	syncRevision: number;
	refreshBalance: () => void;
	/** After the handle inbox took 1Color tokens. */
	onOneColorReceived: () => void;
	/** After the payment or cosign inbox took something into the wallet. */
	onInboxReceived: (
		receipt: InboxReceipt,
		chain: "main" | "test",
		identityKey: string,
	) => Promise<void>;
}

export interface SyncEngineResult {
	syncEngineActive: boolean;
	syncTasks: SyncTasksState;
	liveInboxFailed: boolean;
	syncWallet: () => void;
	stopSyncWorkers: () => Promise<void>;
}

export function useSyncEngine({
	isInitialized,
	ownedByWebsite,
	wallet,
	services,
	identityKey,
	chain,
	addressManagerReady,
	addressManagerRef,
	colorContext,
	colorOverlay,
	syncRevision,
	refreshBalance,
	onOneColorReceived,
	onInboxReceived,
}: UseSyncEngineOptions): SyncEngineResult {
	const [syncTasks, setSyncTasks] = useState(createSyncTasksState);
	const [liveInboxFailed, setLiveInboxFailed] = useState(false);
	const liveInboxRef = useRef<LiveInbox | null>(null);
	const [isVisible, setIsVisible] = useState(
		typeof document === "undefined" || document.visibilityState !== "hidden",
	);
	const coordinatorRef = useRef<SyncCoordinator | null>(null);
	if (!coordinatorRef.current) {
		coordinatorRef.current = createSyncCoordinator(setSyncTasks);
	}
	const coordinator = coordinatorRef.current;

	const readiness = {
		isInitialized,
		ownedByWebsite,
		hasWallet: !!wallet,
		hasServices: !!services,
		hasIdentity: !!identityKey,
		hasAddressManager: addressManagerReady && !!addressManagerRef.current,
	};
	// Syncs of its own run while the page is in sight; one a live push asks
	// for runs in the background too, so a payment lands with the tab hidden.
	const ready = shouldRunOwnedSync({ ...readiness, isVisible: true });
	const canRun = ready && isVisible;

	// The handle inbox (BRC-232 deliveries, BRC-169 handle payments). Where the
	// chain has 1Color it runs on the color context only: its `p color`
	// basket insertions are the module's. Elsewhere it runs on the raw wallet,
	// like the other inboxes, and leaves 1Color deliveries in the box.
	const oneColorChain = isOneColorAvailable(chain);
	const handleInboxSync = useMemo(() => {
		if (oneColorChain) {
			if (!colorContext || !colorOverlay) return null;
			return createHandleInboxSync(colorContext, {
				overlayFor: (assetId) => colorOverlay.resolveOrigin(assetId),
			});
		}
		if (!wallet || !services) return null;
		return createHandleInboxSync(
			createActionContext(wallet, { chain, services }),
		);
	}, [oneColorChain, colorContext, colorOverlay, wallet, services, chain]);

	// Kept in a ref so a new callback from the provider doesn't rebuild the sync.
	const onInboxReceivedRef = useRef(onInboxReceived);
	onInboxReceivedRef.current = onInboxReceived;

	const runSync = useCallback(
		(
			names: readonly SyncTaskName[] = TASK_NAMES,
			options?: { fresh?: boolean; silent?: boolean },
		) => {
			const addressManager = addressManagerRef.current;
			if (!ready || !wallet || !services || !identityKey || !addressManager) {
				return;
			}

			const ctx = createActionContext(wallet, { chain, services });
			// The account's messageboxes, from its handles: read once per run,
			// by the tasks that need them. No handle, no messagebox.
			let boxes: Promise<AccountMessageboxes> | null = null;
			const messageboxes = () => {
				boxes ??= accountMessageboxes(wallet, chain);
				return boxes;
			};
			const clientFor =
				(messageboxUrl: string) => (receiptWallet: WalletInterface) =>
					messageBoxClientFor(receiptWallet, chain, messageboxUrl);
			const count = addressManager.getAddresses().length || 5;
			let inboxReceived = false;
			let oneColorReceived = false;
			const receipt: InboxReceipt = { peerPay: [], paymail: [], tokens: [] };
			const { promise, started } = coordinator.run(
				{
					addresses: () =>
						syncAddresses.execute(ctx, {
							prefix: RECEIVE_ADDRESS_PREFIX,
							count,
						}),
					// The built-in wallet's own BRC-29 Receive addresses, which
					// `syncAddresses` does not derive. Its own store and cursor.
					receiveAddresses: () =>
						syncReceiveAddresses(
							ctx,
							addressManager,
							openReceiveAddressStore(chain, identityKey),
						),
					payments: async () => {
						const boxes = await messageboxes();
						const peerPay = await syncAccountPeerPayInbox(
							wallet,
							chain,
							identityKey,
							boxes.hosts,
						);
						const paymail = await syncResolvedInboxes(
							boxes,
							"paymail",
							async (messageboxUrl) => {
								const result = await syncDeliveryInbox(
									ctx,
									messageboxUrl,
									"paymail",
									receipt,
									clientFor(messageboxUrl),
								);
								return {
									processed: result.processed,
									failed: Math.max(
										0,
										result.failed -
											(peerPay.leftByHost.get(messageboxUrl) ?? 0),
									),
								};
							},
						);
						receipt.peerPay = loadIncomingPayments({
							chain,
							identityKey,
						}).pendingAlerts;
						return {
							processed: peerPay.processed + paymail.processed,
							failed: peerPay.failed + paymail.failed,
						};
					},
					cosignDeliveries: async () =>
						syncResolvedInboxes(
							await messageboxes(),
							"cosign",
							(messageboxUrl) =>
								syncDeliveryInbox(
									ctx,
									messageboxUrl,
									"tokens",
									receipt,
									clientFor(messageboxUrl),
								),
						),
					handleInbox: async () => {
						// On a 1Color chain the inbox waits for the color context; the
						// next run after it is set reads the box.
						if (!handleInboxSync) return { processed: 0, failed: 0 };
						const result = await handleInboxSync();
						inboxReceived = result.processed > 0;
						oneColorReceived = result.assetIds.length > 0;
						return result;
					},
				},
				names,
				{
					silent: options?.silent || names === HANDLE_INBOX_ONLY,
					fresh: options?.fresh,
				},
			);

			if (started) {
				void promise
					.then(async (isCurrentIdentity) => {
						if (!isCurrentIdentity) return;
						const hasReceipt =
							receipt.peerPay.length > 0 ||
							receipt.paymail.length > 0 ||
							receipt.tokens.length > 0;
						if (
							(!options?.silent && names !== HANDLE_INBOX_ONLY) ||
							inboxReceived ||
							hasReceipt
						)
							refreshBalance();
						if (oneColorReceived) onOneColorReceived();
						if (hasReceipt)
							await onInboxReceivedRef.current(receipt, chain, identityKey);
					})
					.catch((error) => {
						console.error("[sync] completing inbox sync failed", error);
					});
			}
		},
		[
			addressManagerRef,
			ready,
			wallet,
			services,
			identityKey,
			chain,
			coordinator,
			handleInboxSync,
			refreshBalance,
			onOneColorReceived,
		],
	);

	useEffect(() => {
		const onVisibilityChange = () =>
			setIsVisible(document.visibilityState !== "hidden");
		document.addEventListener("visibilitychange", onVisibilityChange);
		return () =>
			document.removeEventListener("visibilitychange", onVisibilityChange);
	}, []);

	useEffect(() => {
		void chain; // A chain switch can keep the same identity key.
		coordinator.reset(
			isInitialized && identityKey && !ownedByWebsite
				? "provider-managed"
				: "idle",
		);
	}, [coordinator, chain, identityKey, isInitialized, ownedByWebsite]);

	useEffect(() => {
		if (!canRun) return;
		void syncRevision;
		runSync();
	}, [canRun, runSync, syncRevision]);

	// Handle deliveries arrive any time: collect them on a timer while visible.
	useEffect(() => {
		if (!canRun) return;
		const timer = setInterval(
			() => runSync(HANDLE_INBOX_ONLY),
			HANDLE_INBOX_SYNC_INTERVAL_MS,
		);
		return () => clearInterval(timer);
	}, [canRun, runSync]);

	// Live pushes: a message landing in a box runs that box's sync at once,
	// whether or not the page is in sight. The socket lives as long as the
	// account is signed in on this page.
	const runSyncRef = useRef(runSync);
	runSyncRef.current = runSync;
	useEffect(() => {
		setLiveInboxFailed(false);
		if (!ready || !wallet || !identityKey) return;
		let live: LiveInbox | null = null;
		let cancelled = false;
		// The rooms are the account's handle messageboxes: found before the
		// sockets open. A page that left meanwhile opens none.
		accountMessageboxes(wallet, chain)
			.then((boxes) => {
				if (cancelled) return;
				live = startAccountLiveInbox(wallet, chain, boxes.hosts, {
					onArrival: ({ room }) => {
						runSyncRef.current(LIVE_TASKS[room.task], { fresh: true });
					},
					onConnect: (tasks) => runSyncRef.current(tasks, { fresh: true }),
					onFailureChange: setLiveInboxFailed,
				});
			})
			.catch((error) => {
				console.error("[live-inbox] messageboxes not found", error);
				if (!cancelled) setLiveInboxFailed(true);
			});
		const stopPolling = startPaymentInboxPolling((tasks) =>
			runSyncRef.current(tasks, { silent: true }),
		);
		const workers = {
			async stop() {
				cancelled = true;
				stopPolling();
				await live?.stop();
			},
		};
		liveInboxRef.current = workers;
		return () => {
			if (liveInboxRef.current === workers) liveInboxRef.current = null;
			void workers.stop();
		};
	}, [ready, wallet, identityKey, chain]);

	const stopSyncWorkers = useCallback(async () => {
		await Promise.all([liveInboxRef.current?.stop(), coordinator.stop()]);
	}, [coordinator]);

	const syncWallet = useCallback(() => {
		refreshBalance();
		runSync();
	}, [runSync, refreshBalance]);

	const syncEngineActive = useMemo(
		() => TASK_NAMES.some((name) => syncTasks[name].status === "running"),
		[syncTasks],
	);

	return {
		syncEngineActive,
		syncTasks,
		liveInboxFailed,
		syncWallet,
		stopSyncWorkers,
	};
}
