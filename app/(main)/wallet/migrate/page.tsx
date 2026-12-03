"use client";

import { useRouter } from "next/navigation";
import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import { Card, CardContent } from "@/components/ui/card";
import { MigrationSweepFlow } from "@/components/wallet/migration-sections";
import { buildInfo } from "@/lib/build-info";
import { useBsv20ContentLabels } from "@/lib/hooks/use-bsv20-content";
import { useDefaultOrdinalSelection } from "@/lib/hooks/use-default-ordinal-selection";
import { useLegacyAssets } from "@/lib/hooks/use-legacy-assets";
import {
	beginMigrationRun,
	endMigrationRun,
	pendingTokenReturnsKey,
	usePendingTokenReturns,
} from "@/lib/hooks/use-pending-token-returns";
import { deriveIdentityKey } from "@/lib/keys";
import { type AuditPlan, auditPlanFromScan } from "@/lib/sweep-audit/plan";
import {
	migrationAuditSources,
	sweepAuditIdentityKey,
	useSweepAudit,
} from "@/lib/sweep-audit/use-sweep-audit";
import {
	emptySweepResult,
	executeMigrationSweep,
	type SweepProgress,
	type SweepResult,
} from "@/lib/sweep-migration";
import {
	cancelledListingOutpoints,
	ListingCancelError,
	type ListingCancelOffer,
	listingCancelOffer,
	type MigrationTarget,
	mergeListingsByOutpoint,
	offeredCancels,
	offeredListings,
	type PayKeyCancelPlan,
	partialRunResult,
	type ReturnedToken,
	requireMigrationTarget,
	runFirstRunMigration,
	runMigrationOnTarget,
	tokenGroupsWithoutOffered,
	unconfirmedTokenReturns,
	withoutOffered,
} from "@/lib/wallet/first-run-migration";
import {
	countSweepableLegacyAssets,
	decideScanPhase,
} from "@/lib/wallet/legacy-scan-state";
import {
	type AssetType,
	cancelListedAssets,
	defaultAssetTypes,
	type ListedAsset,
	listedFromLegacy,
	listedFromWallet,
	mergeListed,
	onlyListedTokens,
	planMigration,
	plannedCount,
	toggleAssetType,
	tokenOutputCount,
	withoutListed,
} from "@/lib/wallet/migration-listings";
import {
	buildSweepSummary,
	sweepScreenFor,
	type WizardStepId,
} from "@/lib/wallet/sweep-summary";
import { tokensNeedingIndex } from "@/lib/wallet/token-indexing";
import {
	detectMigrationStatus,
	type MigrationStatus,
	reportMigrationFailure,
} from "@/lib/wallet-migration";
import { reencryptWallet } from "@/lib/wallet-storage";
import { useWallet } from "@/providers/wallet-provider";
import { useWalletToolbox } from "@/providers/wallet-toolbox-provider";

type MigrationPhase = "scan" | "preview" | "migrate" | "complete" | "error";

/** The finished screen's primary action; a rescan is always offered. */
function rescanLabelFor(
	sweepResult: SweepResult | null,
	remaining: number,
): string {
	const hadErrors = (sweepResult?.errors.length ?? 0) > 0;
	return hadErrors
		? "Rescan & Retry Failed Sweeps"
		: remaining > 0
			? `Sweep Remaining ${remaining} ${remaining === 1 ? "Item" : "Items"}`
			: "Scan Legacy Addresses Again";
}

// ---------------------------------------------------------------------------
// Main Page
// ---------------------------------------------------------------------------

export default function MigratePage() {
	const router = useRouter();
	const { walletKeys, isWalletLocked } = useWallet();
	const toolbox = useWalletToolbox();

	const [phase, setPhase] = useState<MigrationPhase>("scan");
	const [progress, setProgress] = useState("");
	const [progressPercent, setProgressPercent] = useState(0);
	const [sweepProgress, setSweepProgress] = useState<SweepProgress | null>(
		null,
	);
	const [scanDetail, setScanDetail] = useState<string | null>(null);
	const [sweepResult, setSweepResult] = useState<SweepResult | null>(null);
	const [error, setError] = useState<string | null>(null);
	const [listingOffer, setListingOffer] = useState<ListingCancelOffer | null>(
		null,
	);
	// Pay-key listings a failed attempt cancelled; the cached legacy scan can
	// still list them until the next fresh scan.
	const cancelledEarlier = useRef<string[]>([]);
	// An offer belongs to the wallet it was made for: a lock drops it.
	useEffect(() => {
		if (isWalletLocked || !walletKeys) setListingOffer(null);
	}, [isWalletLocked, walletKeys]);

	const [selectedTypes, setSelectedTypes] = useState<Set<AssetType>>(() =>
		defaultAssetTypes(),
	);
	const audit = useSweepAudit();
	const auditIdentity = useMemo(
		() => (walletKeys ? sweepAuditIdentityKey(walletKeys) : null),
		[walletKeys],
	);

	// Detect migration status
	const migrationStatus: MigrationStatus | null = useMemo(() => {
		if (!walletKeys || isWalletLocked) return null;
		return detectMigrationStatus(walletKeys);
	}, [walletKeys, isWalletLocked]);

	// Legacy key material is available in both the "legacy" (pre-migration)
	// and "migrated" (sweep-only re-entry) states
	const legacy = useMemo(() => {
		if (!migrationStatus) return null;
		if (migrationStatus.status === "legacy") {
			return {
				sweepOnly: false,
				payWif: migrationStatus.legacyPayWif,
				ordWif: migrationStatus.legacyOrdWif,
				identityWif: undefined as string | undefined,
				payAddress: migrationStatus.legacyPayAddress,
				ordAddress: migrationStatus.legacyOrdAddress,
				identityAddress: undefined as string | undefined,
			};
		}
		if (
			migrationStatus.status === "migrated" &&
			migrationStatus.legacyPayWif &&
			migrationStatus.legacyOrdWif
		) {
			return {
				sweepOnly: true,
				payWif: migrationStatus.legacyPayWif,
				ordWif: migrationStatus.legacyOrdWif,
				identityWif: migrationStatus.legacyIdentityWif,
				payAddress: migrationStatus.legacyPayAddress ?? null,
				ordAddress: migrationStatus.legacyOrdAddress ?? null,
				identityAddress: migrationStatus.legacyIdentityAddress,
			};
		}
		return null;
	}, [migrationStatus]);
	// Returned tokens the overlay had not confirmed yet; the next run waits
	// for them before it moves anything.
	const runKey = pendingTokenReturnsKey(toolbox.chain, legacy?.payAddress);
	const pendingTokens = usePendingTokenReturns(runKey);

	const assets = useLegacyAssets(
		toolbox.connectionMode === "external" ? null : (legacy?.payAddress ?? null),
		toolbox.connectionMode === "external" ? null : (legacy?.ordAddress ?? null),
		toolbox.connectionMode === "external"
			? null
			: (legacy?.identityAddress ?? null),
		(p) => setScanDetail(p.detail ?? p.phase),
	);

	const listings = useMemo(
		() =>
			mergeListed(
				listedFromWallet(toolbox.ordinals),
				listedFromLegacy([
					...assets.ordinals,
					...assets.opnsNames,
					...assets.locked,
					...assets.run,
					...assets.listings,
				]),
			),
		[
			toolbox.ordinals,
			assets.ordinals,
			assets.opnsNames,
			assets.locked,
			assets.run,
			assets.listings,
		],
	);
	const unlistedOrdinals = useMemo(
		() => withoutListed(assets.ordinals),
		[assets.ordinals],
	);
	// Every unlisted ordinal starts selected, once per set of outpoints.
	const [selectedOrdinals, setSelectedOrdinals] =
		useDefaultOrdinalSelection(unlistedOrdinals);
	const unlistedOpns = useMemo(
		() => withoutListed(assets.opnsNames),
		[assets.opnsNames],
	);
	const unlistedLocked = useMemo(
		() => withoutListed(assets.locked),
		[assets.locked],
	);
	const unlistedRun = useMemo(() => withoutListed(assets.run), [assets.run]);
	const listedLegacyOutputs = useMemo(
		() => [
			...assets.ordinals.filter((item) =>
				listings.some(
					(listing) =>
						listing.outpoint === item.outpoint && listing.source === "legacy",
				),
			),
			...assets.opnsNames.filter((item) =>
				listings.some(
					(listing) =>
						listing.outpoint === item.outpoint && listing.source === "legacy",
				),
			),
		],
		[assets.ordinals, assets.opnsNames, listings],
	);

	const selectedUnlisted = useMemo(
		() =>
			unlistedOrdinals.filter((item) => selectedOrdinals.has(item.outpoint)),
		[unlistedOrdinals, selectedOrdinals],
	);

	const plan = useMemo(
		() =>
			planMigration({
				types: selectedTypes,
				listings,
				listedLegacyOutputs,
				ordinals: selectedUnlisted,
				opns: selectedTypes.has("ordinals") ? unlistedOpns : [],
				funding: assets.funding,
				bsv21: assets.bsv21Tokens,
				bsv20: assets.bsv20Balances,
			}),
		[
			selectedTypes,
			listings,
			listedLegacyOutputs,
			selectedUnlisted,
			unlistedOpns,
			assets.funding,
			assets.bsv21Tokens,
			assets.bsv20Balances,
		],
	);

	// Sweepable asset counts (opns names sweep together with ordinals)
	const totalAssets = plannedCount(plan);

	// Same count as the sidebar banner: being migrated never hides assets the
	// scan still finds at the legacy addresses.
	const sweepableLegacy = countSweepableLegacyAssets(assets);

	const pendingReturnCount = pendingTokens.read().length;

	// Transition from scan once the scan of the current legacy addresses has
	// finished. Nothing is ever shown as "already migrated" before that.
	useEffect(() => {
		if (!migrationStatus) return;
		if (phase !== "scan") return;
		if (assets.error) return;

		const decision = decideScanPhase({
			hasLegacyKeys: legacy !== null,
			migrated: migrationStatus.status === "migrated",
			scanned: assets.scanned,
			loading: assets.loading,
			balanceLoading: toolbox.isBalanceLoading,
			sweepable: sweepableLegacy + pendingReturnCount,
			listings: listings.length,
		});
		if (decision === "wait") return;
		if (decision === "missing-keys") {
			setError("Wallet cannot be migrated (missing pay or ord key)");
			setPhase("error");
			return;
		}
		setPhase(decision === "preview" ? "preview" : "complete");
	}, [
		migrationStatus,
		legacy,
		phase,
		assets.scanned,
		assets.loading,
		assets.error,
		sweepableLegacy,
		pendingReturnCount,
		listings.length,
		toolbox.isBalanceLoading,
	]);

	// A finished page that swept nothing reopens if a rescan finds assets.
	useEffect(() => {
		if (phase !== "complete" || sweepResult) return;
		if (assets.loading || !assets.scanned) return;
		if (sweepableLegacy + pendingReturnCount > 0 || listings.length > 0)
			setPhase("preview");
	}, [
		phase,
		sweepResult,
		assets.loading,
		assets.scanned,
		sweepableLegacy,
		pendingReturnCount,
		listings.length,
	]);

	// Ordinal selection handlers
	const handleToggleOrdinal = useCallback(
		(outpoint: string) => {
			setSelectedOrdinals((prev) => {
				const next = new Set(prev);
				if (next.has(outpoint)) {
					next.delete(outpoint);
				} else {
					next.add(outpoint);
				}
				return next;
			});
		},
		[setSelectedOrdinals],
	);

	const handleSelectAll = useCallback(() => {
		setSelectedOrdinals(new Set(unlistedOrdinals.map((item) => item.outpoint)));
	}, [unlistedOrdinals, setSelectedOrdinals]);

	const handleDeselectAll = useCallback(() => {
		setSelectedOrdinals(new Set());
	}, [setSelectedOrdinals]);

	const handleToggleType = useCallback((type: AssetType) => {
		setSelectedTypes((prev) => toggleAssetType(prev, type));
	}, []);

	// Ordinals to sweep: selected unlisted, OpNS, and listed leftovers
	const sweepOrdinals = useMemo(() => {
		return [...plan.sweepOrdinals, ...plan.sweepListed];
	}, [plan.sweepOrdinals, plan.sweepListed]);

	// Starts this run's support record: what the scan found, what this run
	// sends, and every output it leaves out. Addresses only, never keys.
	const beginAudit = useCallback(
		(
			runPlan: AuditPlan,
			skippedReason?: string,
			offered?: readonly ListedAsset[],
			saveTokenReturn?: (token: ReturnedToken) => boolean,
		) => {
			// Listings the offer names that the cached inventory missed still
			// count as found.
			const found = mergeListingsByOutpoint(
				listings,
				runPlan.cancel,
				offered ?? [],
			);
			return audit.beginMigration(
				{
					kind: "migration",
					chain: toolbox.chain,
					app: buildInfo(),
					sources: migrationAuditSources({
						payAddress: legacy?.payAddress,
						ordAddress: legacy?.ordAddress,
						identityAddress: legacy?.identityAddress,
					}),
					destination: "This wallet (its identity key)",
					...auditPlanFromScan(assets, runPlan, {
						listings: found,
						skippedReason,
					}),
				},
				auditIdentity,
				toolbox.oneSatContext,
				saveTokenReturn,
			);
		},
		[
			audit.beginMigration,
			toolbox.chain,
			toolbox.oneSatContext,
			legacy,
			assets,
			listings,
			auditIdentity,
		],
	);

	const runDelistOnly = useCallback(async () => {
		setListingOffer(null);
		if (!toolbox.oneSatContext) {
			setError("Unlock your wallet to cancel listings.");
			setPhase("error");
			return;
		}
		if (!beginMigrationRun(runKey)) {
			setError(
				"A migration for this wallet is already running. Wait for it to finish, then try again.",
			);
			setPhase("error");
			return;
		}
		setPhase("migrate");
		setError(null);
		setProgressPercent(20);
		setSweepProgress(null);
		const walletListings = withoutOffered(
			plan.cancel,
			{ cancel: [], stay: [] },
			cancelledEarlier.current,
		);
		const listedBsv21 = onlyListedTokens(assets.bsv21Tokens);
		const listedBsv20 = onlyListedTokens(assets.bsv20Balances);
		const returnsListed =
			legacy !== null &&
			plan.sweepListed.length +
				tokenOutputCount(listedBsv21) +
				tokenOutputCount(listedBsv20) >
				0;
		const trail = await beginAudit(
			{
				cancel: walletListings,
				sweepListed: returnsListed ? plan.sweepListed : [],
				sweepOrdinals: [],
				sweepFunding: [],
				sweepBsv21: returnsListed ? listedBsv21 : [],
				sweepBsv20: returnsListed ? listedBsv20 : [],
			},
			"not part of this run (cancel listings only)",
		);
		try {
			trail.stage("cancel");
			setProgress("Cancelling listings...");
			const cancelled = await cancelListedAssets(
				toolbox.oneSatContext,
				walletListings,
				undefined,
				trail.cancelled,
				trail.cancelStarted,
				trail.cancelFailed,
			);
			cancelledEarlier.current.push(...(cancelled.cancelled ?? []));
			if (!cancelled.ok) {
				const auditedCancels = await trail.reconcileCancels();
				cancelledEarlier.current.push(...auditedCancels);
				if (auditedCancels.length || cancelled.txids.length) {
					toolbox.refreshBalance();
				}
				console.error("[migration] listing cancel failed", cancelled.errors);
				setSweepResult(
					emptySweepResult({
						cancelTxids: cancelled.txids,
						errors: cancelled.errors,
					}),
				);
				const cancelError = new ListingCancelError(
					walletListings.length,
					cancelled.txids,
					cancelled.errors,
				);
				trail.fail(cancelError, {
					cancelTxids: cancelled.txids,
					errors: cancelled.errors,
				});
				setError(`${cancelError.message} Nothing else was moved.`);
				setPhase("error");
				return;
			}
			let result: SweepResult = emptySweepResult({
				cancelTxids: cancelled.txids,
			});
			if (legacy && returnsListed) {
				trail.stage("sweep");
				const target = requireMigrationTarget(toolbox);
				setProgress("Returning listed assets to the wallet...");
				setProgressPercent(50);
				result = await executeMigrationSweep({
					wallet: target.wallet,
					services: target.services,
					chain: toolbox.chain,
					legacyPayWif: legacy.payWif,
					legacyOrdWif: legacy.ordWif,
					legacyIdentityWif: legacy.identityWif,
					onProgress: (p) => {
						trail.progress(p);
						setProgress(p.message);
						setProgressPercent(50 + Math.round((p.percent / 100) * 50));
						setSweepProgress(p);
					},
					funding: [],
					ordinals: plan.sweepListed,
					bsv21Tokens: listedBsv21,
					bsv20Tokens: listedBsv20,
				});
				result = { ...result, cancelTxids: cancelled.txids };
			}
			if (result.errors.length > 0) {
				console.error(
					"[migration] listing return finished with errors",
					result.errors,
				);
			}
			trail.finish(result);
			setSweepResult(result);
			assets.rescan();
			toolbox.refreshBalance();
			setProgressPercent(100);
			setPhase("complete");
		} catch (err) {
			const auditedCancels = await trail.reconcileCancels();
			cancelledEarlier.current.push(...auditedCancels);
			if (auditedCancels.length) toolbox.refreshBalance();
			trail.fail(err, partialRunResult(err));
			reportMigrationFailure("wallet.migration.delist", err);
			setError(err instanceof Error ? err.message : String(err));
			setPhase("error");
		} finally {
			endMigrationRun(runKey);
		}
	}, [
		runKey,
		assets,
		legacy,
		plan.cancel,
		plan.sweepListed,
		toolbox,
		beginAudit,
	]);

	// Run migration (or sweep-only re-entry for already-migrated wallets)
	// `offered`: the person accepted the offer to cancel the listings
	// that stopped the last run. Step 1's listings were cancelled then.
	const runMigration = useCallback(
		async (accepted?: PayKeyCancelPlan) => {
			if (!walletKeys || !legacy) return;
			// One run at a time for this wallet, also after leaving and coming
			// back to the screen while a run is still going.
			if (!beginMigrationRun(runKey)) {
				setError(
					"A migration for this wallet is already running. Wait for it to finish, then try again.",
				);
				setPhase("error");
				return;
			}
			// Only a first run moves the pay-key wallet's holdings.
			const offered = legacy.sweepOnly ? undefined : accepted;

			setPhase("migrate");
			setError(null);
			setListingOffer(null);
			setProgressPercent(0);
			setSweepProgress(null);
			// Pay-key listings cancelled here or by an earlier attempt move with
			// the transfer; the legacy sweep skips them in every input.
			const skip: PayKeyCancelPlan = offered ?? { cancel: [], stay: [] };
			const earlier = [
				...cancelledEarlier.current,
				...pendingTokens.read().map((t) => t.listing.outpoint),
			];
			const makeRunPlan = () => ({
				...plan,
				cancel: offered
					? offeredCancels(offered)
					: withoutOffered(plan.cancel, skip, earlier),
				sweepListed: withoutOffered(plan.sweepListed, skip, earlier),
				sweepBsv21: tokenGroupsWithoutOffered(plan.sweepBsv21, skip, earlier),
				sweepBsv20: tokenGroupsWithoutOffered(plan.sweepBsv20, skip, earlier),
			});
			const auditPlan = makeRunPlan();
			const trail = await beginAudit(
				// Listings an earlier attempt cancelled aren't left open.
				{
					...auditPlan,
					cancel: mergeListingsByOutpoint(
						auditPlan.cancel,
						earlier.map((outpoint) => ({
							outpoint,
							id: null,
							source: "wallet" as const,
						})),
					),
				},
				undefined,
				offered ? offeredListings(offered) : undefined,
				legacy.sweepOnly
					? undefined
					: (token) => {
							earlier.push(token.listing.outpoint);
							return pendingTokens.update([token.txid], [token]);
						},
			);

			const runPlan = makeRunPlan();
			const ordinalsToSweep = withoutOffered(sweepOrdinals, skip, earlier);
			const awaited = pendingTokens.read();
			const owned = new Set(awaited.map((t) => t.txid));
			const ownedTxids = () => [...owned];

			try {
				if (trail.blockedTokenCancels.length > 0) {
					throw new Error(
						`Could not recover the token returns for ${trail.blockedTokenCancels.join(", ")}. Try again before moving assets.`,
					);
				}
				const sweepInto = (
					target: MigrationTarget,
					identityWif: string | undefined,
				) => {
					const totalSweepable =
						plan.sweepFunding.length +
						ordinalsToSweep.length +
						tokenOutputCount(runPlan.sweepBsv21) +
						tokenOutputCount(runPlan.sweepBsv20);
					if (totalSweepable === 0) return Promise.resolve(null);
					setProgress(
						`Sweeping ${totalSweepable} asset${totalSweepable !== 1 ? "s" : ""}...`,
					);
					// Pre-sweep stages (key derivation, re-encryption, re-init) span
					// 0-60%; the sweep's own unit-based percent fills the rest. For a
					// sweep-only re-entry the sweep owns the whole bar.
					const base = legacy.sweepOnly ? 0 : 60;
					const span = 100 - base;
					setProgressPercent(base);
					return executeMigrationSweep({
						wallet: target.wallet,
						services: target.services,
						chain: toolbox.chain,
						legacyPayWif: legacy.payWif,
						legacyOrdWif: legacy.ordWif,
						legacyIdentityWif: identityWif,
						onProgress: (p) => {
							trail.progress(p);
							setProgress(p.message);
							setProgressPercent(base + Math.round((p.percent / 100) * span));
							setSweepProgress(p);
						},
						funding: plan.sweepFunding,
						ordinals: ordinalsToSweep,
						bsv21Tokens: runPlan.sweepBsv21,
						bsv20Tokens: runPlan.sweepBsv20,
					});
				};
				const onStage = (stage: string) => {
					trail.stage(stage);
					if (stage === "cancel") setProgress("Cancelling listings...");
					else if (stage === "tokens") {
						setProgress(
							"Waiting for the token overlay to index the returned tokens...",
						);
					} else if (stage === "transfer") {
						setProgress("Moving this wallet's assets to your identity key...");
						setProgressPercent(20);
					} else if (stage === "persist") {
						setProgress("Updating encrypted wallet...");
						setProgressPercent(25);
					} else if (stage === "reroot") {
						setProgress("Reinitializing BRC-100 wallet...");
						setProgressPercent(40);
					}
				};

				let run: Awaited<ReturnType<typeof runMigrationOnTarget>>;
				if (legacy.sweepOnly) {
					run = await runMigrationOnTarget(requireMigrationTarget(toolbox), {
						listings: runPlan.cancel,
						onCancelled: trail.cancelled,
						onCancelStarted: trail.cancelStarted,
						onCancelFailed: trail.cancelFailed,
						sweep: (target) => sweepInto(target, legacy.identityWif),
						onStage,
					});
				} else {
					setProgress("Deriving identity key...");
					setProgressPercent(10);
					const identityWif = deriveIdentityKey(
						legacy.payWif,
						legacy.ordWif,
					).toWif();
					const updatedKeys = {
						...walletKeys,
						identityPk: identityWif,
						identityAddressPath: "derived" as string | number | undefined,
					};
					// `toolbox` is this render's snapshot: after the re-root it still
					// points at the destroyed pay-key wallet, so the sweep uses the
					// wallet runFirstRunMigration hands back.
					run = await runFirstRunMigration({
						current: toolbox,
						listings: offered ? [] : runPlan.cancel,
						onCancelled: trail.cancelled,
						onCancelStarted: trail.cancelStarted,
						onCancelFailed: trail.cancelFailed,
						payKeyCancels: offered,
						awaitTokens: awaited,
						readPendingTokens: () => {
							const now = pendingTokens.read();
							for (const t of now) owned.add(t.txid);
							return now;
						},
						savePendingTokens: (pending) => {
							for (const t of pending) owned.add(t.txid);
							return pendingTokens.update(
								pending.map((t) => t.txid),
								pending,
							);
						},
						identityWif,
						isInitialized: toolbox.isInitialized,
						destroyWallet: toolbox.destroyWallet,
						initializeWallet: toolbox.initializeWallet,
						persistIdentity: async () => {
							if (!(await reencryptWallet(updatedKeys))) {
								throw new Error(
									"Failed to re-encrypt wallet. Try unlocking your wallet again first.",
								);
							}
						},
						sweep: (target) => sweepInto(target, identityWif),
						onStage,
					});
				}

				if (run.sweep && run.sweep.errors.length > 0) {
					console.error(
						"[migration] sweep finished with errors",
						run.sweep.errors,
					);
				}
				const finalResult: SweepResult = {
					...(run.sweep ?? emptySweepResult()),
					cancelTxids: run.cancelTxids,
					transferTxids: run.transferTxids,
				};
				trail.finish(finalResult);
				// Every return this run waited for was confirmed.
				pendingTokens.update(ownedTxids(), []);
				cancelledEarlier.current = [];
				setSweepResult(finalResult);
				if (run.sweep || run.transferTxids.length > 0) {
					// Refresh so the banner and any re-entry reflect what's left
					assets.rescan();
					toolbox.refreshBalance();
				}

				setProgressPercent(100);
				setPhase("complete");
			} catch (err) {
				reportMigrationFailure("wallet.migration.run", err);
				const partial = partialRunResult(err);
				const auditedCancels = await trail.reconcileCancels();
				trail.fail(err, partial);
				if (partial) setSweepResult(emptySweepResult(partial));
				setListingOffer(listingCancelOffer(err));
				cancelledEarlier.current = [
					...cancelledEarlier.current,
					...cancelledListingOutpoints(err),
					...auditedCancels,
				];
				const pending = unconfirmedTokenReturns(err);
				if (pending) pendingTokens.update(ownedTxids(), pending);
				// Cancels went through: the wallet's cached listings are stale now.
				// Only the wallet inventory: a legacy rescan could change the
				// ordinal selection the person approved.
				if (partial && partial.cancelTxids.length > 0) {
					toolbox.refreshBalance();
				}
				setError(err instanceof Error ? err.message : String(err));
				setPhase("error");
			} finally {
				endMigrationRun(runKey);
			}
		},
		[
			walletKeys,
			legacy,
			toolbox,
			assets,
			sweepOrdinals,
			plan.cancel,
			plan.sweepFunding,
			plan.sweepBsv21,
			plan.sweepBsv20,
			plan,
			beginAudit,
			pendingTokens,
			runKey,
		],
	);

	// What the wizard shows. Display only: the plan above decides what moves.
	const summary = useMemo(
		() =>
			buildSweepSummary({
				funding: assets.funding,
				totalBsv: assets.totalBsv,
				ordinals: unlistedOrdinals,
				opnsNames: unlistedOpns,
				bsv21Tokens: assets.bsv21Tokens,
				bsv20Balances: assets.bsv20Balances,
				listings: listings.length,
				bsv20Unsweepable: assets.bsv20Unsweepable,
				locked: unlistedLocked,
				run: unlistedRun,
			}),
		[
			assets.funding,
			assets.totalBsv,
			unlistedOrdinals,
			unlistedOpns,
			assets.bsv21Tokens,
			assets.bsv20Balances,
			listings.length,
			assets.bsv20Unsweepable,
			unlistedLocked,
			unlistedRun,
		],
	);
	const [wizardStep, setWizardStep] = useState<WizardStepId | null>(null);
	// Labels for the BSV-20 inscriptions that stay put, read only while that
	// step is on screen. Never part of the sweep.
	const bsv20Display = useBsv20ContentLabels(summary.bsv20Unconfirmed, {
		enabled: wizardStep === "stays",
	});

	if (toolbox.connectionMode === "external") {
		return (
			<section className="space-y-6">
				<div>
					<Card>
						<CardContent className="py-8 text-center text-muted-foreground">
							Migration is available only for the wallet built into this
							browser.
						</CardContent>
					</Card>
				</div>
			</section>
		);
	}

	// Locked state
	if (isWalletLocked || !walletKeys) {
		return (
			<section className="space-y-6">
				<div>
					<Card>
						<CardContent className="py-8 text-center text-muted-foreground">
							Unlock your wallet to check migration status.
						</CardContent>
					</Card>
				</div>
			</section>
		);
	}

	const retryScan = () => {
		audit.clear();
		setListingOffer(null);
		setSweepResult(null);
		setSweepProgress(null);
		setScanDetail(null);
		setPhase("scan");
		assets.rescan();
	};

	return (
		<MigrationSweepFlow
			variant="page"
			screen={sweepScreenFor(phase === "error" && !error ? "preview" : phase)}
			firstRun={legacy ? !legacy.sweepOnly : false}
			canSweep={legacy !== null}
			scanDetail={scanDetail}
			scanError={assets.error}
			onRetryScan={assets.rescan}
			summary={summary}
			ordinals={unlistedOrdinals}
			selectedOrdinals={selectedOrdinals}
			onToggleOrdinal={handleToggleOrdinal}
			onSelectAllOrdinals={handleSelectAll}
			onDeselectAllOrdinals={handleDeselectAll}
			selectedTypes={selectedTypes}
			onToggleType={handleToggleType}
			plannedTotal={totalAssets}
			onSweep={() => void runMigration()}
			onCancelListingsOnly={() => void runDelistOnly()}
			progressMessage={progress}
			progressPercent={progressPercent}
			sweepProgress={sweepProgress}
			sweepResult={sweepResult}
			remaining={assets.scanned && !assets.loading ? sweepableLegacy : 0}
			doneLabel={(remaining) => rescanLabelFor(sweepResult, remaining)}
			onDone={retryScan}
			doneSecondary={{
				label: "Back to wallet",
				onClick: () => router.push("/wallet"),
			}}
			error={error}
			onTryAgain={() => setPhase("preview")}
			listingOffer={
				listingOffer
					? {
							message: listingOffer.message,
							onAccept: () => void runMigration(listingOffer.plan),
						}
					: null
			}
			errorSecondary={{
				label: "Back to wallet",
				onClick: () => router.push("/wallet"),
			}}
			addresses={[
				...(legacy?.payAddress
					? [{ label: "Old pay address", address: legacy.payAddress }]
					: []),
				...(legacy?.ordAddress
					? [{ label: "Old ordinals address", address: legacy.ordAddress }]
					: []),
				...(legacy?.identityAddress
					? [{ label: "Old identity address", address: legacy.identityAddress }]
					: []),
			]}
			destination="This wallet (your identity key)"
			bsv20={bsv20Display}
			onStepChange={setWizardStep}
			tokenIndexing={{
				context: toolbox.oneSatContext,
				identityKey: auditIdentity,
				tokens: tokensNeedingIndex(
					assets.bsv21Tokens,
					sweepResult?.leftBehind,
					pendingTokens.read(),
				),
				onCheckAgain: retryScan,
			}}
			auditRecord={audit.record}
			auditSaveError={audit.saveError}
		/>
	);
}
