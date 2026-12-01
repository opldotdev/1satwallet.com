"use client";

import { useQuery as useRelayQuery } from "@tanstack/react-query";
import { useMutation, useQuery } from "convex/react";
import {
	ArrowRightLeft,
	CheckCircle2,
	Coins,
	Fingerprint,
	Lock,
	Plus,
	ShieldCheck,
	Trash2,
	XCircle,
} from "lucide-react";
import Image from "next/image";
import { useEffect, useState } from "react";
import { toast } from "sonner";
import { Badge } from "@/components/ui/badge";
import { Button } from "@/components/ui/button";
import { Card, CardContent } from "@/components/ui/card";
import {
	DialogContent,
	DialogDescription,
	DialogHeader,
	DialogTitle,
	SoundDialog,
} from "@/components/ui/sound-dialog";
import { signP2PCommand } from "@/lib/p2p-auth";
import type { P2PTradeItem } from "@/lib/types/p2p";
import { formatBsv21Amount } from "@/lib/wallet/bsv21-actions";
import { validateBsv21OfferForLock } from "@/lib/wallet/bsv21-offer-validation";
import { getOutpointPresentation } from "@/lib/wallet/ordinal-presentation";
import {
	getDisplayOutpoint,
	shortOutpoint,
} from "@/lib/wallet/wallet-output-utils";
import { useWalletToolbox } from "@/providers/wallet-toolbox-provider";
import { api } from "../../convex/_generated/api";
import { InventorySelector } from "./inventory-selector";
import {
	AllowGiftsSwitch,
	readAllowGifts,
	SwapPanel,
	writeAllowGifts,
} from "./trade-settlement";

interface TradeDialogProps {
	open: boolean;
	onOpenChange: (open: boolean) => void;
	peerIdentity: string;
	sessionId: string;
	myIdentity: string;
}

function shortIdentity(value: string): string {
	return `${value.slice(0, 8)}…${value.slice(-6)}`;
}

/**
 * OrdFS metadata for the ordinals in both offers, from the wallet's own chain.
 * An ordinal's picture comes from its outpoint's origin, never from the image
 * URL the other side sent.
 */
function useOfferArtwork(items: readonly P2PTradeItem[]) {
	const { chain, services } = useWalletToolbox();
	const requests = items
		.filter((item) => item.type === "ordinal")
		.map((item) => `${item.id}:-2`)
		.sort();
	const metadata = useRelayQuery({
		queryKey: ["trade-offer-metadata", chain, requests],
		queryFn: () => {
			if (!services) throw new Error("Wallet services are not ready");
			return services.ordfs.bulkMetadata(requests);
		},
		enabled: Boolean(services) && requests.length > 0,
		staleTime: 5 * 60_000,
	});
	useEffect(() => {
		if (metadata.error) {
			console.warn("[p2p-trade] offer artwork lookup failed", metadata.error);
		}
	}, [metadata.error]);
	return (item: P2PTradeItem): string | undefined => {
		if (item.type === "bsv21") return item.image;
		if (item.type !== "ordinal") return undefined;
		return getOutpointPresentation(
			item.id,
			metadata.data?.[`${item.id}:-2`],
			chain,
		).artworkUrl;
	};
}

function OfferItem({
	item,
	image,
	canRemove,
	onRemove,
}: {
	item: P2PTradeItem;
	image?: string;
	canRemove?: boolean;
	onRemove?: () => void;
}) {
	return (
		<Card className="overflow-hidden py-0">
			<CardContent className="flex items-center gap-3 p-3">
				{image ? (
					<div className="relative size-16 shrink-0 overflow-hidden rounded-md bg-muted">
						<Image
							alt=""
							className="object-cover"
							fill
							sizes="64px"
							src={image}
							unoptimized
						/>
					</div>
				) : (
					<div className="flex size-16 shrink-0 items-center justify-center rounded-md bg-primary/10">
						{item.type === "satoshis" ? (
							<Coins className="size-6 text-primary" />
						) : (
							<Fingerprint className="size-6 text-primary" />
						)}
					</div>
				)}
				<div className="min-w-0 flex-1">
					<p className="truncate font-medium text-sm">{item.name}</p>
					{item.type === "bsv21" && (
						<p className="truncate text-muted-foreground text-xs">
							{formatBsv21Amount(item.amount, item.decimals ?? 0)} units
						</p>
					)}
					{item.type === "ordinal" && (
						<p
							className="truncate font-mono text-muted-foreground text-xs"
							title={item.id}
						>
							{shortOutpoint(item.id)}
						</p>
					)}
				</div>
				{canRemove && onRemove && (
					<Button
						aria-label={`Remove ${item.name}`}
						onClick={onRemove}
						size="icon"
						variant="ghost"
					>
						<Trash2 className="size-4" />
					</Button>
				)}
			</CardContent>
		</Card>
	);
}

export function TradeDialog({
	open,
	onOpenChange,
	peerIdentity,
	sessionId,
	myIdentity,
}: TradeDialogProps) {
	const session = useQuery(api.p2p.getSession, { sessionId });
	const updateOffer = useMutation(api.p2p.updateOffer);
	const { wallet, ordinals, oneSatContext, connectionMode } =
		useWalletToolbox();
	// Swaps run on the built-in wallet only (docs/p2p-settlement-protocol.md,
	// release gates), so an external wallet can't lock an offer it can't sign.
	const canSwap = connectionMode === "built-in";
	const [inventoryOpen, setInventoryOpen] = useState(false);
	const [busy, setBusy] = useState(false);
	const [verifyingAssets, setVerifyingAssets] = useState(false);
	const [lockError, setLockError] = useState<string | null>(null);
	const [allowGifts, setAllowGifts] = useState(false);
	useEffect(() => setAllowGifts(readAllowGifts()), []);

	const initiator = session?.initiatorIdentity === myIdentity;
	const myItems = ((initiator
		? session?.initiatorItems
		: session?.participantItems) ?? []) as P2PTradeItem[];
	const peerItems = ((initiator
		? session?.participantItems
		: session?.initiatorItems) ?? []) as P2PTradeItem[];
	const myLocked = Boolean(
		initiator ? session?.initiatorLocked : session?.participantLocked,
	);
	const peerLocked = Boolean(
		initiator ? session?.participantLocked : session?.initiatorLocked,
	);
	const myRevision = initiator
		? (session?.initiatorRevision ?? 0)
		: (session?.participantRevision ?? 0);
	const swapping =
		session?.status === "settling" || session?.status === "settled";
	const artworkFor = useOfferArtwork([...myItems, ...peerItems]);
	const ownedOrdinals = new Set(
		ordinals.map((ordinal) => getDisplayOutpoint(ordinal)),
	);

	const publishOffer = async (items: P2PTradeItem[], locked: boolean) => {
		if (!wallet || !session) return;
		setLockError(null);
		setBusy(true);
		try {
			if (locked) {
				const missing = items.find(
					(item) => item.type === "ordinal" && !ownedOrdinals.has(item.id),
				);
				if (missing) {
					const message = `${missing.name} is no longer available in this wallet.`;
					setLockError(message);
					toast.error(message);
					return;
				}
				if (items.some((item) => item.type === "bsv21")) {
					setVerifyingAssets(true);
					const validation = await validateBsv21OfferForLock(
						oneSatContext,
						items,
					);
					setVerifyingAssets(false);
					if (!validation.ok) {
						setLockError(validation.message);
						toast.error(validation.message);
						return;
					}
				}
			}
			const signed = await signP2PCommand(wallet, "session.offer", {
				sessionId,
				revision: myRevision + 1,
				items,
				locked,
				allowGift: allowGifts,
			});
			await updateOffer(signed);
		} catch (error) {
			const message =
				error instanceof Error
					? error.message
					: "The offer could not be updated.";
			setLockError(message);
			toast.error(message);
		} finally {
			setVerifyingAssets(false);
			setBusy(false);
		}
	};

	if (!session) {
		return (
			<SoundDialog open={open} onOpenChange={onOpenChange}>
				<DialogContent>
					<DialogHeader>
						<DialogTitle>Loading trade session…</DialogTitle>
					</DialogHeader>
				</DialogContent>
			</SoundDialog>
		);
	}

	return (
		<>
			<InventorySelector
				onOpenChange={setInventoryOpen}
				onSelect={(item) => {
					if (
						!myItems.some(
							(existing) =>
								existing.type === item.type && existing.id === item.id,
						)
					) {
						void publishOffer([...myItems, item], false);
					}
				}}
				open={inventoryOpen}
			/>
			<SoundDialog open={open} onOpenChange={onOpenChange}>
				<DialogContent className="flex h-[min(760px,92dvh)] max-h-[92dvh] flex-col overflow-hidden pb-0 shadow-2xl [--dialog-gap:0px] [--dialog-spacing:0px] sm:max-w-4xl">
					<DialogHeader className="border-b bg-muted/40 p-4 pr-12 sm:p-6 sm:pr-12">
						<div className="flex items-center justify-between gap-4">
							<DialogTitle className="flex items-center gap-3 text-lg sm:text-xl">
								<ArrowRightLeft className="size-5 text-primary" />
								P2P Trade Session
							</DialogTitle>
							<Badge
								variant={
									session.status === "negotiating" ? "secondary" : "default"
								}
							>
								{session.status === "settled"
									? "Swapped"
									: session.status === "settling"
										? "Swapping"
										: myLocked && peerLocked
											? "Both offers locked"
											: "Negotiating"}
							</Badge>
						</div>
						<DialogDescription className="flex flex-wrap items-center gap-2">
							<Fingerprint className="size-4 text-primary" /> Trading with
							<span className="font-mono font-bold text-primary">
								{shortIdentity(peerIdentity)}
							</span>
							<Badge variant="outline">BRC-100 verified</Badge>
						</DialogDescription>
						<p className="flex items-center gap-1.5 text-muted-foreground text-xs">
							<ShieldCheck className="size-3.5 shrink-0 text-primary" />
							Both wallets sign every change. Nothing moves until both sign one
							swap that matches both offers.
						</p>
					</DialogHeader>

					<div className="grid min-h-0 flex-1 grid-cols-1 divide-y overflow-y-auto bg-background sm:grid-cols-2 sm:divide-x sm:divide-y-0 sm:overflow-hidden">
						<section
							className="flex min-h-0 flex-col p-4 sm:p-6"
							aria-label="Your offer"
						>
							<div className="mb-4 flex items-center justify-between">
								<h3 className="font-semibold">Your offer</h3>
								{myLocked && <Lock className="size-4 text-primary" />}
							</div>
							<div className="min-h-0 flex-1 space-y-3 overflow-y-auto">
								{myItems.map((item) => (
									<OfferItem
										canRemove={!myLocked && !busy && !swapping}
										image={artworkFor(item)}
										item={item}
										key={`${item.type}:${item.id}`}
										onRemove={() =>
											void publishOffer(
												myItems.filter(
													(entry) =>
														entry.type !== item.type || entry.id !== item.id,
												),
												false,
											)
										}
									/>
								))}
								{myItems.length === 0 && (
									<p className="rounded-md border border-dashed p-6 text-center text-muted-foreground text-sm">
										No items selected.
									</p>
								)}
							</div>
							<div className="mt-4 grid gap-2">
								{peerItems.length === 0 && myItems.length > 0 && (
									<AllowGiftsSwitch
										checked={allowGifts}
										disabled={myLocked || busy || swapping}
										onCheckedChange={(checked) => {
											setAllowGifts(checked);
											writeAllowGifts(checked);
										}}
									/>
								)}
								<Button
									disabled={myLocked || busy || swapping}
									onClick={() => setInventoryOpen(true)}
									variant="outline"
								>
									<Plus className="size-4" data-icon="inline-start" /> Add item
								</Button>
								<Button
									disabled={
										busy ||
										swapping ||
										(!myLocked && !canSwap) ||
										(myItems.length === 0 && peerItems.length === 0)
									}
									onClick={() => void publishOffer(myItems, !myLocked)}
								>
									{myLocked ? (
										<XCircle className="size-4" data-icon="inline-start" />
									) : (
										<Lock className="size-4" data-icon="inline-start" />
									)}
									{verifyingAssets
										? "Checking BSV21 assets…"
										: myLocked
											? "Unlock offer"
											: "Lock offer"}
								</Button>
								{lockError && (
									<p className="text-destructive text-xs" role="alert">
										{lockError}
									</p>
								)}
							</div>
						</section>

						<section
							className="flex min-h-0 flex-col p-4 sm:p-6"
							aria-label="Peer offer"
						>
							<div className="mb-4 flex items-center justify-between">
								<h3 className="font-semibold">Their offer</h3>
								{peerLocked && <CheckCircle2 className="size-4 text-chart-4" />}
							</div>
							<div className="min-h-0 flex-1 space-y-3 overflow-y-auto">
								{peerItems.map((item) => (
									<OfferItem
										image={artworkFor(item)}
										item={item}
										key={`${item.type}:${item.id}`}
									/>
								))}
								{peerItems.length === 0 && (
									<p className="rounded-md border border-dashed p-6 text-center text-muted-foreground text-sm">
										Waiting for their offer.
									</p>
								)}
							</div>
						</section>
					</div>

					<SwapPanel
						me={initiator ? "initiator" : "participant"}
						myIdentity={myIdentity}
						session={session}
					/>
				</DialogContent>
			</SoundDialog>
		</>
	);
}
