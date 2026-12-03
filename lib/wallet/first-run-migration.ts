import {
	cancelOrdinalListing,
	cancelTokenListing,
	type OneSatContext,
} from "@1sat/actions";
import type { OneSatServices } from "@1sat/client";
import { ORDINALS_BASKET } from "@1sat/types";
import { wifToHex } from "@1sat/utils";
import { PrivateKey, type WalletInterface } from "@bsv/sdk";
import type { SweepResult } from "@/lib/sweep-migration";
import {
	cancelListedAssets,
	type ListedAsset,
} from "@/lib/wallet/migration-listings";
import { isUserDeclinedError } from "@/lib/wallet/ordinal-actions";
import {
	type PayKeyListing,
	PayKeyTransferIncompleteError,
	type PayKeyTransferResult,
	transferPayKeyWallet,
} from "@/lib/wallet/pay-key-transfer";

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
): Promise<string[]> {
	if (listings.length === 0) return [];
	const cancelled = await cancel(ctx, listings);
	if (!cancelled.ok) {
		console.error("[migration] listing cancel failed", cancelled.errors);
		throw new ListingCancelError(
			listings.length,
			cancelled.txids,
			cancelled.errors,
		);
	}
	return cancelled.txids;
}

type CancelAction = (
	ctx: OneSatContext,
	input: { id: string },
) => Promise<{ txid?: string; error?: string }>;

/** The SDK cancels used on the pay-key wallet's listings. */
export interface PayKeyCancelActions {
	ordinal: CancelAction;
	/** Absent when the installed @1sat/actions has no cancelTokenListing. */
	token?: CancelAction;
}

export const canonicalPayKeyCancelActions: PayKeyCancelActions = {
	ordinal: cancelOrdinalListing.execute,
	token: cancelTokenListing.execute,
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
	const plan = planPayKeyCancels(listings, actions);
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

function cancelFailureReason(error: unknown): string {
	if (isUserDeclinedError(error)) return "the wallet declined the cancel";
	if (error instanceof Error && error.message) return error.message;
	return "the cancel failed";
}

/**
 * Cancel each listing with the SDK, one at a time. Stops at the first
 * failure and names it; the txids of cancels before it are kept.
 */
export async function cancelPayKeyListings(
	ctx: OneSatContext,
	listings: readonly PayKeyListing[],
	actions: PayKeyCancelActions = canonicalPayKeyCancelActions,
): Promise<{ txids: string[]; errors: string[] }> {
	const txids: string[] = [];
	for (const [i, listing] of listings.entries()) {
		const cancel = listing.token ? actions.token : actions.ordinal;
		let failure: string | null = null;
		if (!cancel) {
			failure = "this version can't cancel token listings";
		} else {
			try {
				const result = await cancel(ctx, { id: listing.id });
				if (result.error) failure = result.error;
				else if (result.txid) txids.push(result.txid);
				else failure = "cancel returned no transaction id";
			} catch (error) {
				console.error(
					`[migration] cancel of listing ${listing.outpoint} failed`,
					error,
				);
				failure = cancelFailureReason(error);
			}
		}
		if (failure) {
			return {
				txids,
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
	return { txids, errors: [] };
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
	/**
	 * The person chose "Cancel listings and continue": these pay-key listings
	 * are cancelled right before the transfer. Unset on a normal run.
	 */
	payKeyCancels?: PayKeyCancelPlan;
	payKeyCancelActions?: PayKeyCancelActions;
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
 * 1. cancel the wallet's own listings on the wallet that holds them (the
 *    running pay-key wallet), before anything changes, and the pay-key
 *    listings the person chose to cancel after a run stopped on them. A
 *    failed cancel throws ListingCancelError and nothing else moves;
 * 2. move everything that wallet holds (BSV, ordinals, BSV-21, BSV-20, the
 *    items step 1 returned) to the identity root's deposit address, which the
 *    identity wallet syncs. Wallet storage is per identity key, so anything
 *    left would be hidden after step 4: if anything is left, this throws and
 *    nothing below runs;
 * 3. save the keys with the identity key;
 * 4. re-root the BRC-100 wallet at the identity key;
 * 5. sweep the legacy addresses into the wallet step 4 returned.
 */
export async function runFirstRunMigration(
	deps: FirstRunMigrationDeps,
): Promise<MigrationRun> {
	const current = requireMigrationTarget(deps.current);
	let cancelTxids: string[] = [];
	if (deps.listings.length > 0) {
		deps.onStage?.("cancel");
		cancelTxids = await cancelWalletListings(
			current.oneSatContext,
			deps.listings,
			deps.cancelListings,
		);
	}

	let transferTxids: string[] = [];
	const identityPubKey = PrivateKey.fromWif(deps.identityWif)
		.toPublicKey()
		.toString();
	const { publicKey: currentRoot } = await current.wallet.getPublicKey({
		identityKey: true,
	});
	// A wallet already rooted at the identity key holds nothing to move.
	if (currentRoot !== identityPubKey) {
		const payKeyCancels = deps.payKeyCancels;
		if (payKeyCancels && payKeyCancels.cancel.length > 0) {
			deps.onStage?.("cancel");
			const cancelled = await cancelPayKeyListings(
				current.oneSatContext,
				payKeyCancels.cancel,
				deps.payKeyCancelActions,
			);
			cancelTxids = [...cancelTxids, ...cancelled.txids];
			if (cancelled.errors.length > 0) {
				console.error("[migration] listing cancel failed", cancelled.errors);
				throw new ListingCancelError(
					payKeyCancels.cancel.length,
					cancelTxids,
					cancelled.errors,
				);
			}
		}
		deps.onStage?.("transfer");
		const transfer = deps.transferPayKeyWallet ?? transferPayKeyWallet;
		try {
			transferTxids = (await transfer(current.oneSatContext, deps.identityWif))
				.txids;
		} catch (error) {
			if (error instanceof PayKeyTransferIncompleteError) {
				// Cancels that went through still count in the result.
				error.cancelTxids = cancelTxids;
				if (payKeyCancels && payKeyCancels.stay.length > 0) {
					error.message = `${error.message} Still listed, not cancelled here: ${describeStays(payKeyCancels.stay)}.`;
				}
			}
			throw error;
		}
	}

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
		);
	}
	deps.onStage?.("sweep");
	return { cancelTxids, transferTxids: [], sweep: await deps.sweep(target) };
}
