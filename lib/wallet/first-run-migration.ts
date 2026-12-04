import {
	cancelOrdinalListing,
	cancelTokenListing,
	type OneSatContext,
} from "@1sat/actions";
import type { OneSatServices } from "@1sat/client";
import { normalizeOutpoint, ORDINALS_BASKET } from "@1sat/types";
import { wifToHex } from "@1sat/utils";
import { PrivateKey, type WalletInterface } from "@bsv/sdk";
import type { SweepResult } from "@/lib/sweep-migration";
import {
	type CancelStarted,
	cancelListedAssets,
	type ListedAsset,
	withCancelAttempt,
} from "@/lib/wallet/migration-listings";
import { isUserDeclinedError } from "@/lib/wallet/ordinal-actions";
import {
	type PayKeyListing,
	PayKeyTransferIncompleteError,
	type PayKeyTransferResult,
	readPayKeyListings,
	transferPayKeyWallet,
	uniqueListings,
} from "@/lib/wallet/pay-key-transfer";
import { reconcileIndexingPayments } from "@/lib/wallet/token-indexing";

/** A live BRC-100 wallet a migration step runs against. */
export interface MigrationTarget {
	wallet: WalletInterface;
	services: OneSatServices;
	oneSatContext: OneSatContext;
}

type CancelListings = typeof cancelListedAssets;

/**
 * The wallet the provider is running now. Throws instead of skipping a step
 * when any part is missing.
 */
export function requireMigrationTarget(current: {
	wallet: WalletInterface | null;
	services: OneSatServices | null;
	oneSatContext: OneSatContext | null;
}): MigrationTarget {
	if (!current.wallet || !current.services || !current.oneSatContext) {
		throw new Error(
			"BRC-100 wallet is not initialized — unlock your wallet and try again",
		);
	}
	return {
		wallet: current.wallet,
		services: current.services,
		oneSatContext: current.oneSatContext,
	};
}

/**
 * Some listings were not cancelled. The message names each failure and the
 * cancels that did go through; `cancelTxids` carries those txids.
 */
export class ListingCancelError extends Error {
	readonly cancelTxids: string[];
	readonly errors: string[];
	/** Outpoints of the listings that were cancelled, when known. */
	cancelledOutpoints: string[] = [];
	constructor(total: number, cancelTxids: string[], errors: string[]) {
		const done =
			cancelTxids.length > 0
				? ` Cancelled ${cancelTxids.length}: ${cancelTxids.join(", ")}.`
				: "";
		super(
			`Listings must be cancelled before migration can finish. ${errors.length} of ${total} not cancelled: ${errors.join("; ")}.${done}`,
		);
		this.name = "ListingCancelError";
		this.cancelTxids = cancelTxids;
		this.errors = errors;
	}
}

/**
 * Cancel the wallet's own listings on `ctx`. A listing left open blocks the
 * migration with a ListingCancelError.
 */
export async function cancelWalletListings(
	ctx: OneSatContext,
	listings: ListedAsset[],
	cancel: CancelListings = cancelListedAssets,
	onCancelled?: (txid: string, outpoint: string) => void,
	onCancelStarted?: CancelStarted,
	onCancelFailed?: (outpoint: string) => Promise<void>,
): Promise<string[]> {
	if (listings.length === 0) return [];
	const cancelled = await cancel(
		ctx,
		listings,
		undefined,
		onCancelled,
		onCancelStarted,
		onCancelFailed,
	);
	if (!cancelled.ok) {
		console.error("[migration] listing cancel failed", cancelled.errors);
		const error = new ListingCancelError(
			listings.length,
			cancelled.txids,
			cancelled.errors,
		);
		error.cancelledOutpoints = [...(cancelled.cancelled ?? [])];
		throw error;
	}
	return cancelled.txids;
}

type CancelAction = (
	ctx: OneSatContext,
	input: { id: string },
) => Promise<{ txid?: string; error?: string }>;

type TokenOutputStatus = (
	ctx: OneSatContext,
	tokenId: string,
	outpoints: string[],
) => Promise<{ outpoint: string; state: string }[]>;

/** The SDK cancels used on the pay-key wallet's listings. */
export interface PayKeyCancelActions {
	ordinal: CancelAction;
	/** Absent when the installed @1sat/actions has no cancelTokenListing. */
	token?: CancelAction;
	/** The token overlay's state of returned BSV-21 outputs. */
	tokenStatus?: TokenOutputStatus;
}

/** The token overlay's output status, from the context's services. */
const overlayTokenStatus: TokenOutputStatus = async (
	ctx,
	tokenId,
	outpoints,
) => {
	const bsv21 = ctx.services?.bsv21;
	if (!bsv21) throw new Error("no token overlay service in this wallet");
	return bsv21.getOutputStatus(tokenId, outpoints);
};

export const canonicalPayKeyCancelActions: PayKeyCancelActions = {
	ordinal: cancelOrdinalListing.execute,
	token: cancelTokenListing.execute,
	tokenStatus: overlayTokenStatus,
};

/** A listing that stays listed, and why. */
export interface StaysListed {
	listing: PayKeyListing;
	reason: string;
}

/** Which pay-key listings this wallet can cancel, and which stay. */
export interface PayKeyCancelPlan {
	cancel: PayKeyListing[];
	stay: StaysListed[];
}

/**
 * Split listings into the ones the SDK can cancel here and the ones that
 * stay. Both SDK cancels load the listing from the ordinals basket only.
 * A BSV-20 listing stays: the installed cancelTokenListing returns BSV-20 to
 * an output with no basket, which the transfer never sees, so it would be
 * left behind when the wallet switches to the identity key.
 */
export function planPayKeyCancels(
	listings: readonly PayKeyListing[],
	actions: PayKeyCancelActions = canonicalPayKeyCancelActions,
): PayKeyCancelPlan {
	const plan: PayKeyCancelPlan = { cancel: [], stay: [] };
	for (const listing of listings) {
		if (listing.basket !== ORDINALS_BASKET) {
			plan.stay.push({
				listing,
				reason: `listed from the "${listing.basket}" basket, and a listing is cancelled here only from the "${ORDINALS_BASKET}" basket`,
			});
		} else if (listing.token === "bsv20") {
			plan.stay.push({
				listing,
				reason:
					"a BSV-20 listing, and a cancel here would return it to an address this wallet doesn't track",
			});
		} else if (listing.token && !actions.token) {
			plan.stay.push({
				listing,
				reason: "a token listing, and this version can't cancel token listings",
			});
		} else {
			plan.cancel.push(listing);
		}
	}
	return plan;
}

function describeStays(stay: readonly StaysListed[]): string {
	return stay.map((s) => `${s.listing.outpoint} (${s.reason})`).join("; ");
}

/** What the error screen offers when listings stop the move. */
export interface ListingCancelOffer {
	plan: PayKeyCancelPlan;
	message: string;
}

/**
 * The "Cancel listings and continue" offer for a first run that stopped on
 * listed outputs, or null. Only offered when every output left behind is a
 * listing and at least one of them can be cancelled here.
 */
export function listingCancelOffer(
	error: unknown,
	actions: PayKeyCancelActions = canonicalPayKeyCancelActions,
): ListingCancelOffer | null {
	if (!(error instanceof PayKeyTransferIncompleteError)) return null;
	const listings: PayKeyListing[] = [];
	for (const left of error.left) {
		if (!left.listing) return null;
		listings.push(left.listing);
	}
	const plan = planPayKeyCancels(
		uniqueListings(listings, ORDINALS_BASKET),
		actions,
	);
	if (plan.cancel.length === 0) return null;
	const n = plan.cancel.length;
	const parts = [
		`${n} listing${n !== 1 ? "s" : ""} stopped the upgrade: ${plan.cancel.map((l) => l.outpoint).join(", ")}.`,
		`Cancel ${n !== 1 ? "them" : "it"} and continue? Each item comes back to this wallet and moves with the rest.`,
	];
	if (plan.stay.length > 0) {
		parts.push(
			`These stay listed: ${describeStays(plan.stay)}. The upgrade can't finish until they're cancelled.`,
		);
	}
	return { plan, message: parts.join(" ") };
}

/** The offered listings as the audit plan's cancel list. */
export function offeredCancels(plan: PayKeyCancelPlan): ListedAsset[] {
	return plan.cancel.map((l) => ({
		outpoint: l.outpoint,
		id: l.id,
		source: "wallet",
	}));
}

/** Every listing the offer names, cancelled or staying, for the audit's count. */
export function offeredListings(plan: PayKeyCancelPlan): ListedAsset[] {
	return [...plan.cancel, ...plan.stay.map((s) => s.listing)].map((l) => ({
		outpoint: l.outpoint,
		id: l.id,
		source: "wallet",
	}));
}

const outpointKey = (outpoint: string): string => {
	try {
		return normalizeOutpoint(outpoint);
	} catch {
		return outpoint;
	}
};

/**
 * `outputs` without the ones the offer cancels: those move with the
 * transfer, so the legacy sweep must not try them again.
 */
export function withoutOffered<T extends { outpoint: string }>(
	outputs: readonly T[],
	plan: PayKeyCancelPlan,
	alsoCancelled: readonly string[] = [],
): T[] {
	const skip = new Set(
		[...plan.cancel.map((l) => l.outpoint), ...alsoCancelled].map(outpointKey),
	);
	return outputs.filter((o) => !skip.has(outpointKey(o.outpoint)));
}

/** Token groups without the outputs `withoutOffered` drops; empty groups go. */
export function tokenGroupsWithoutOffered<
	G extends { outputs: readonly { outpoint: string }[] },
>(
	groups: readonly G[],
	plan: PayKeyCancelPlan,
	alsoCancelled: readonly string[] = [],
): G[] {
	return groups
		.map((g) => ({
			...g,
			outputs: withoutOffered(g.outputs, plan, alsoCancelled),
		}))
		.filter((g) => g.outputs.length > 0);
}

/** Listings once per outpoint, whatever its spelling (`.` or `_`). */
export function mergeListingsByOutpoint(
	...lists: readonly (readonly ListedAsset[])[]
): ListedAsset[] {
	const seen = new Set<string>();
	const merged: ListedAsset[] = [];
	for (const item of lists.flat()) {
		const key = outpointKey(item.outpoint);
		if (seen.has(key)) continue;
		seen.add(key);
		merged.push(item);
	}
	return merged;
}

function cancelFailureReason(error: unknown): string {
	if (isUserDeclinedError(error)) return "the wallet declined the cancel";
	if (typeof error === "string" && error) return error;
	if (error instanceof Error && error.message) return error.message;
	return "the cancel failed";
}

/** What a run did on chain before it threw, kept on the error it threw. */
const RUN_DONE = Symbol("migration-run-done");
interface RunDone {
	cancelTxids: string[];
	transferTxids: string[];
}

function keepRunDone(error: unknown, done: RunDone): unknown {
	if (
		error &&
		typeof error === "object" &&
		!(error instanceof ListingCancelError) &&
		!(error instanceof PayKeyTransferIncompleteError) &&
		done.cancelTxids.length + done.transferTxids.length > 0
	) {
		Object.defineProperty(error, RUN_DONE, {
			value: {
				cancelTxids: [...done.cancelTxids],
				transferTxids: [...done.transferTxids],
			},
			configurable: true,
		});
	}
	return error;
}

/**
 * Cancel each listing with the SDK, one at a time. Stops at the first
 * failure and names it; the txids of cancels before it are kept.
 * `onCancelled` runs after each cancel that goes through, before the next
 * one starts; false stops there (`stopped`), with the rest not tried.
 */
export async function cancelPayKeyListings(
	ctx: OneSatContext,
	listings: readonly PayKeyListing[],
	actions: PayKeyCancelActions = canonicalPayKeyCancelActions,
	onCancelled?: (done: { listing: PayKeyListing; txid: string }) => boolean,
	onCancelStarted?: (
		outpoint: string,
		listing: PayKeyListing,
	) => ReturnType<CancelStarted>,
	onCancelFailed?: (outpoint: string) => Promise<void>,
): Promise<{
	txids: string[];
	errors: string[];
	cancelled: { listing: PayKeyListing; txid: string }[];
	/** Not tried after onCancelled returned false. */
	stopped: PayKeyListing[];
}> {
	const txids: string[] = [];
	const cancelled: { listing: PayKeyListing; txid: string }[] = [];
	for (const [i, listing] of listings.entries()) {
		const cancel = listing.token ? actions.token : actions.ordinal;
		let failure: string | null = null;
		if (!cancel) {
			failure = "this version can't cancel token listings";
		} else {
			try {
				const attempt = await onCancelStarted?.(listing.outpoint, listing);
				const result = await cancel(withCancelAttempt(ctx, attempt), {
					id: listing.id,
				});
				// The SDK returns a thrown error's text, so a decline arrives here too.
				if (result.error) failure = cancelFailureReason(result.error);
				else if (result.txid) {
					txids.push(result.txid);
					const done = { listing, txid: result.txid };
					cancelled.push(done);
					if (onCancelled && !onCancelled(done)) {
						return {
							txids,
							cancelled,
							errors: [],
							stopped: listings.slice(i + 1),
						};
					}
				} else failure = "cancel returned no transaction id";
			} catch (error) {
				console.error(
					`[migration] cancel of listing ${listing.outpoint} failed`,
					error,
				);
				failure = cancelFailureReason(error);
			}
		}
		if (failure) {
			await onCancelFailed?.(listing.outpoint);
			return {
				txids,
				cancelled,
				stopped: [],
				errors: [
					`Listing ${listing.outpoint}: ${failure}`,
					...listings
						.slice(i + 1)
						.map(
							(l) =>
								`Listing ${l.outpoint}: not tried, an earlier cancel failed`,
						),
				],
			};
		}
	}
	return { txids, errors: [], cancelled, stopped: [] };
}

/** A cancelled BSV-21 listing's return: the listing and its cancel txid. */
export interface ReturnedToken {
	listing: PayKeyListing;
	txid: string;
}

const UNCONFIRMED_TOKENS = Symbol("migration-unconfirmed-tokens");

/**
 * Returned BSV-21 outputs the token overlay had not confirmed when the run
 * threw; the next run waits for them again before it moves anything. Null
 * when the error does not say (it did not come from runFirstRunMigration),
 * so the caller keeps what it had.
 */
export function unconfirmedTokenReturns(
	error: unknown,
): ReturnedToken[] | null {
	if (error && typeof error === "object" && UNCONFIRMED_TOKENS in error) {
		return [
			...(error as { [UNCONFIRMED_TOKENS]: ReturnedToken[] })[
				UNCONFIRMED_TOKENS
			],
		];
	}
	return null;
}

const CANCELLED_OUTPOINTS = Symbol("migration-cancelled-outpoints");

/**
 * Pay-key listings a failed run cancelled. A cached legacy scan can still
 * list them; a later run's sweep must skip them.
 */
export function cancelledListingOutpoints(error: unknown): string[] {
	if (error && typeof error === "object" && CANCELLED_OUTPOINTS in error) {
		return [
			...(error as { [CANCELLED_OUTPOINTS]: string[] })[CANCELLED_OUTPOINTS],
		];
	}
	return error instanceof ListingCancelError
		? [...error.cancelledOutpoints]
		: [];
}

export interface TokenIndexWait {
	/** Checks before giving up; default 10 */
	tries?: number;
	/** Pause between checks; default 3000 ms */
	delayMs?: number;
}

/**
 * A cancelled BSV-21 listing comes back as a new token output, and sendBsv21
 * spends only outputs the token overlay reports valid. Wait until the
 * overlay reports every returned output valid, so the transfer can move
 * them. If it does not in time, stop before anything moves: the transfer
 * would otherwise send all BSV and leave the token with no fee to move it.
 * The returned output is output 0 of the cancel transaction
 * (cancelTokenListing builds it first, randomizeOutputs off).
 */
export async function waitForReturnedTokens(
	ctx: OneSatContext,
	returned: readonly ReturnedToken[],
	status: TokenOutputStatus = overlayTokenStatus,
	wait: TokenIndexWait = {},
): Promise<void> {
	const tries = wait.tries ?? 10;
	const delayMs = wait.delayMs ?? 3000;
	const byToken = new Map<string, string[]>();
	for (const { listing, txid } of returned) {
		const outpoint = `${txid}.0`;
		if (!listing.tokenId) {
			throw new Error(
				`The token listing ${listing.outpoint} was cancelled (${txid}), but its token id is unknown, so its return can't be checked. Nothing else was moved.`,
			);
		}
		byToken.set(listing.tokenId, [
			...(byToken.get(listing.tokenId) ?? []),
			outpoint,
		]);
	}
	const txids = returned.map((r) => r.txid).join(", ");
	for (let attempt = 1; ; attempt++) {
		const pending: string[] = [];
		try {
			for (const [tokenId, outpoints] of byToken) {
				const states = new Map(
					(await status(ctx, tokenId, outpoints)).map((s) => [
						s.outpoint,
						s.state,
					]),
				);
				for (const outpoint of outpoints) {
					const state = states.get(outpoint) ?? "unknown";
					// Spent: already moved on, so nothing waits on it here.
					if (state !== "valid" && state !== "spent") {
						pending.push(`${outpoint}: ${state}`);
					}
				}
			}
		} catch (error) {
			const reason = error instanceof Error ? error.message : String(error);
			throw new Error(
				`The token listings were cancelled (${txids}), but the token overlay could not be checked: ${reason}. Nothing else was moved. Try again in a few minutes.`,
				{ cause: error },
			);
		}
		if (pending.length === 0) return;
		const settled = pending.every((p) => !/: (queued|unknown)$/.test(p));
		if (settled || attempt >= tries) {
			throw new Error(
				`The token listings were cancelled (${txids}), but the token overlay hasn't confirmed the returned tokens yet (${pending.join("; ")}). Nothing else was moved. Try again in a few minutes.`,
			);
		}
		if (delayMs > 0) await new Promise((r) => setTimeout(r, delayMs));
	}
}

/** What a failed run already did on chain, for the result rows. */
export function partialRunResult(
	error: unknown,
): { cancelTxids: string[]; transferTxids: string[]; errors: string[] } | null {
	if (error instanceof ListingCancelError) {
		return {
			cancelTxids: error.cancelTxids,
			transferTxids: [],
			errors: error.errors,
		};
	}
	if (error instanceof PayKeyTransferIncompleteError) {
		return {
			cancelTxids: error.cancelTxids,
			transferTxids: error.transferTxids,
			errors: error.errors,
		};
	}
	// A later stage (saving the keys, re-root, sweep) threw after cancels or
	// moves went through.
	if (error && typeof error === "object" && RUN_DONE in error) {
		const done = (error as { [RUN_DONE]: RunDone })[RUN_DONE];
		return { ...done, errors: [] };
	}
	return null;
}

export interface ReRootDeps {
	identityWif: string;
	isInitialized: boolean;
	destroyWallet: () => Promise<void>;
	initializeWallet: (rootKeyHex: string) => Promise<MigrationTarget | null>;
	/** Pause between teardown and init; tests pass 0. */
	settleMs?: number;
}

/**
 * Re-root the built-in wallet at the identity key and return the NEW wallet.
 * The provider's context value captured before the re-root still points at
 * the destroyed pay-key wallet, so every later step must use this return
 * value. Throws when init fails or the new wallet is not rooted at the
 * identity key.
 */
export async function reRootWallet(deps: ReRootDeps): Promise<MigrationTarget> {
	if (deps.isInitialized) await deps.destroyWallet();
	const settleMs = deps.settleMs ?? 500;
	if (settleMs > 0) await new Promise((r) => setTimeout(r, settleMs));

	const target = await deps.initializeWallet(wifToHex(deps.identityWif));
	if (!target) {
		throw new Error("Failed to initialize wallet with identity key");
	}
	const expected = PrivateKey.fromWif(deps.identityWif)
		.toPublicKey()
		.toString();
	const { publicKey } = await target.wallet.getPublicKey({
		identityKey: true,
	});
	if (publicKey !== expected) {
		throw new Error(
			"The reinitialized wallet is not rooted at the identity key; nothing was swept.",
		);
	}
	return target;
}

export type FirstRunStage =
	| "cancel"
	| "tokens"
	| "transfer"
	| "persist"
	| "reroot"
	| "sweep";

type TransferPayKeyWallet = (
	ctx: OneSatContext,
	identityWif: string,
) => Promise<PayKeyTransferResult>;

export interface FirstRunMigrationDeps extends ReRootDeps {
	/** The wallet running now (pay-key rooted); it owns `listings`. */
	current: Parameters<typeof requireMigrationTarget>[0];
	listings: ListedAsset[];
	cancelListings?: CancelListings;
	onCancelled?: (
		txid: string,
		outpoint: string,
		keepTokenReturn?: boolean,
	) => void;
	onCancelStarted?: (
		outpoint: string,
		listing?: PayKeyListing,
	) => ReturnType<CancelStarted>;
	onCancelFailed?: (outpoint: string) => Promise<void>;
	/**
	 * The person chose "Cancel listings and continue": these pay-key listings
	 * are cancelled right before the transfer. Unset on a normal run.
	 */
	payKeyCancels?: PayKeyCancelPlan;
	payKeyCancelActions?: PayKeyCancelActions;
	/** Listed outputs left in the pay-key wallet; read before anything moves. */
	readPayKeyListings?: (wallet: WalletInterface) => Promise<PayKeyListing[]>;
	/** How long to wait for the token overlay to index returned BSV-21. */
	tokenIndexWait?: TokenIndexWait;
	/**
	 * Returned BSV-21 an earlier run cancelled but the overlay had not
	 * confirmed (unconfirmedTokenReturns); waited for again before any move.
	 */
	awaitTokens?: readonly ReturnedToken[];
	/**
	 * Save the returned BSV-21 still to be confirmed, as soon as a cancel
	 * returns one; false when it could not be saved, which stops the run
	 * before anything moves.
	 */
	savePendingTokens?: (pending: ReturnedToken[]) => boolean;
	/** The saved pending returns as they are now, read again before the move. */
	readPendingTokens?: () => ReturnedToken[];
	/** Move everything the pay-key wallet holds to the identity root. */
	transferPayKeyWallet?: TransferPayKeyWallet;
	/** Save the keys with the identity key added; throws on failure. */
	persistIdentity: () => Promise<void>;
	/** Sweep into the re-rooted wallet; null when nothing is selected. */
	sweep: (target: MigrationTarget) => Promise<SweepResult | null>;
	onStage?: (stage: FirstRunStage) => void;
}

export interface MigrationRun {
	cancelTxids: string[];
	/** Moves from the pay-key wallet to the identity root (first run only). */
	transferTxids: string[];
	sweep: SweepResult | null;
}

/**
 * First migration of an original 1Sat wallet:
 * 1. cancel selected wallet ordinals, and the listings the person chose
 *    to cancel after a run stopped on them, on the running pay-key wallet. A
 *    failed cancel throws ListingCancelError and nothing else moves;
 * 2. stop, before anything moves, while the pay-key wallet still has a
 *    listing (PayKeyTransferIncompleteError; the screens offer to cancel
 *    them and continue). Then move everything that wallet holds (BSV,
 *    ordinals, BSV-21, BSV-20, the items step 1 returned) to the identity
 *    root's deposit address, which the identity wallet syncs. Wallet storage
 *    is per identity key, so anything left would be hidden after step 4: if
 *    anything is left, this throws and nothing below runs;
 * 3. save the keys with the identity key;
 * 4. re-root the BRC-100 wallet at the identity key;
 * 5. sweep the legacy addresses into the wallet step 4 returned.
 */
export async function runFirstRunMigration(
	deps: FirstRunMigrationDeps,
): Promise<MigrationRun> {
	const done: FirstRunDone = {
		cancelTxids: [],
		transferTxids: [],
		unconfirmedTokens: [...(deps.awaitTokens ?? [])],
		cancelledOutpoints: [],
	};
	try {
		return await firstRunSteps(
			deps,
			requireMigrationTarget(deps.current),
			done,
		);
	} catch (error) {
		if (error && typeof error === "object") {
			Object.defineProperty(error, UNCONFIRMED_TOKENS, {
				value: [...done.unconfirmedTokens],
				configurable: true,
			});
			Object.defineProperty(error, CANCELLED_OUTPOINTS, {
				value: [...done.cancelledOutpoints],
				configurable: true,
			});
		}
		// Cancels and moves that went through stay in the result and the
		// audit record, whatever stage threw.
		throw keepRunDone(error, done);
	}
}

interface FirstRunDone extends RunDone {
	unconfirmedTokens: ReturnedToken[];
	/** Pay-key listings this run cancelled. */
	cancelledOutpoints: string[];
}

async function firstRunSteps(
	deps: FirstRunMigrationDeps,
	current: MigrationTarget,
	done: FirstRunDone,
): Promise<MigrationRun> {
	const identityPubKey = PrivateKey.fromWif(deps.identityWif)
		.toPublicKey()
		.toString();
	const { publicKey: currentRoot } = await current.wallet.getPublicKey({
		identityKey: true,
	});
	if (currentRoot !== identityPubKey) {
		await reconcileIndexingPayments(current.oneSatContext);
	}
	const readListings = deps.readPayKeyListings ?? readPayKeyListings;
	// Use current listing types and skip cached outpoints already spent.
	const live =
		deps.listings.length || deps.payKeyCancels?.cancel.length
			? await readListings(current.oneSatContext.wallet)
			: [];
	const liveByOutpoint = new Map(
		live.map((listing) => [outpointKey(listing.outpoint), listing]),
	);
	const ordinals = deps.listings.filter(
		(l) => liveByOutpoint.get(outpointKey(l.outpoint))?.token === null,
	);
	if (ordinals.length > 0) {
		deps.onStage?.("cancel");
		try {
			done.cancelTxids = await cancelWalletListings(
				current.oneSatContext,
				ordinals,
				deps.cancelListings,
				deps.onCancelled,
				deps.onCancelStarted,
				deps.onCancelFailed,
			);
		} catch (error) {
			if (error instanceof ListingCancelError) {
				done.cancelledOutpoints.push(...error.cancelledOutpoints);
			}
			throw error;
		}
		done.cancelledOutpoints.push(...ordinals.map((l) => l.outpoint));
		for (const listing of ordinals)
			liveByOutpoint.delete(outpointKey(listing.outpoint));
	}

	// A wallet already rooted at the identity key holds nothing to move.
	if (currentRoot !== identityPubKey) {
		const payKeyCancels = planPayKeyCancels(
			(deps.payKeyCancels?.cancel ?? [])
				.map((listing) => liveByOutpoint.get(outpointKey(listing.outpoint)))
				.filter((listing) => listing !== undefined),
			deps.payKeyCancelActions,
		);
		const stillListed = (error: PayKeyTransferIncompleteError) => {
			// Cancels that went through still count in the result.
			error.cancelTxids = [...done.cancelTxids];
			return error;
		};
		if (payKeyCancels.cancel.length > 0) {
			deps.onStage?.("cancel");
			// Each returned token is kept and saved as soon as its cancel goes
			// through, before the next cancel: a later run waits for it too.
			let unsaved = false;
			const cancelled = await cancelPayKeyListings(
				current.oneSatContext,
				payKeyCancels.cancel,
				deps.payKeyCancelActions,
				(c) => {
					done.cancelledOutpoints.push(c.listing.outpoint);
					if (c.listing.token === "bsv21") {
						done.unconfirmedTokens.push(c);
						unsaved =
							deps.savePendingTokens?.([...done.unconfirmedTokens]) === false;
					}
					deps.onCancelled?.(
						c.txid,
						c.listing.outpoint,
						unsaved || (c.listing.token === "bsv21" && !deps.savePendingTokens),
					);
					return !unsaved;
				},
				deps.onCancelStarted,
				deps.onCancelFailed,
			);
			done.cancelTxids = [...done.cancelTxids, ...cancelled.txids];
			if (cancelled.errors.length > 0) {
				console.error("[migration] listing cancel failed", cancelled.errors);
				throw new ListingCancelError(
					payKeyCancels.cancel.length,
					[...done.cancelTxids],
					cancelled.errors,
				);
			}
			if (unsaved) {
				const n = cancelled.stopped.length;
				const notTried =
					n > 0
						? ` ${n} listing${n !== 1 ? "s" : ""} not cancelled yet: ${cancelled.stopped.map((l) => l.outpoint).join(", ")}.`
						: "";
				throw new Error(
					`The token listings were cancelled, but this browser couldn't save a note to check the returned tokens (${done.unconfirmedTokens.map((t) => t.txid).join(", ")}) on the next run. Nothing else was moved.${notTried}`,
				);
			}
		}
		const confirmed = new Set<string>();
		const waitForTokens = async () => {
			if (done.unconfirmedTokens.length === 0) return;
			deps.onStage?.("tokens");
			await waitForReturnedTokens(
				current.oneSatContext,
				done.unconfirmedTokens,
				(deps.payKeyCancelActions ?? canonicalPayKeyCancelActions).tokenStatus,
				deps.tokenIndexWait,
			);
			for (const t of done.unconfirmedTokens) confirmed.add(t.txid);
			done.unconfirmedTokens = [];
		};
		await waitForTokens();
		// A listing still open stops the run here, before anything moves, so
		// the wallet keeps the BSV a cancel needs for its fee.
		// The transfer reads the same wallet, the context's.
		const listed = await readListings(current.oneSatContext.wallet);
		if (listed.length > 0) {
			console.error("[migration] pay-key wallet still has listings", listed);
			const stays = new Map(
				planPayKeyCancels(
					listed,
					deps.payKeyCancelActions ?? canonicalPayKeyCancelActions,
				).stay.map((s) => [s.listing.outpoint, s.reason]),
			);
			throw stillListed(
				new PayKeyTransferIncompleteError(
					listed.map((listing) => ({
						basket: listing.basket,
						outpoint: listing.outpoint,
						reason: stays.has(listing.outpoint)
							? `still listed: ${stays.get(listing.outpoint)}`
							: "still listed; cancel the listing first",
						listing,
					})),
					[],
					[],
				),
			);
		}
		// Another tab may have cancelled a token listing meanwhile: wait for
		// any return it saved, too, until a read finds none unchecked.
		for (;;) {
			done.unconfirmedTokens = (deps.readPendingTokens?.() ?? []).filter(
				(t) => !confirmed.has(t.txid),
			);
			if (done.unconfirmedTokens.length === 0) break;
			await waitForTokens();
		}
		deps.onStage?.("transfer");
		const transfer = deps.transferPayKeyWallet ?? transferPayKeyWallet;
		try {
			done.transferTxids = (
				await transfer(current.oneSatContext, deps.identityWif)
			).txids;
		} catch (error) {
			if (error instanceof PayKeyTransferIncompleteError) {
				throw stillListed(error);
			}
			throw error;
		}
	}
	const { cancelTxids, transferTxids } = done;

	deps.onStage?.("persist");
	try {
		await deps.persistIdentity();
	} catch (error) {
		if (transferTxids.length === 0) throw error;
		const reason = error instanceof Error ? error.message : String(error);
		throw new Error(
			`${reason} This wallet's assets were already moved to your identity key's deposit address (${transferTxids.join(", ")}); they show up once the migration finishes, so run it again.`,
			{ cause: error },
		);
	}

	deps.onStage?.("reroot");
	const target = await reRootWallet(deps);

	deps.onStage?.("sweep");
	return { cancelTxids, transferTxids, sweep: await deps.sweep(target) };
}

/**
 * Sweep-only re-entry for a wallet that is already identity-rooted: cancel
 * and sweep on the wallet running now.
 */
export async function runMigrationOnTarget(
	target: MigrationTarget,
	deps: {
		listings: ListedAsset[];
		cancelListings?: CancelListings;
		onCancelled?: (txid: string, outpoint: string) => void;
		onCancelStarted?: CancelStarted;
		onCancelFailed?: (outpoint: string) => Promise<void>;
		sweep: (target: MigrationTarget) => Promise<SweepResult | null>;
		onStage?: (stage: "cancel" | "sweep") => void;
	},
): Promise<MigrationRun> {
	let cancelTxids: string[] = [];
	if (deps.listings.length > 0) {
		deps.onStage?.("cancel");
		cancelTxids = await cancelWalletListings(
			target.oneSatContext,
			deps.listings,
			deps.cancelListings,
			deps.onCancelled,
			deps.onCancelStarted,
			deps.onCancelFailed,
		);
	}
	deps.onStage?.("sweep");
	try {
		return { cancelTxids, transferTxids: [], sweep: await deps.sweep(target) };
	} catch (error) {
		throw keepRunDone(error, { cancelTxids, transferTxids: [] });
	}
}
