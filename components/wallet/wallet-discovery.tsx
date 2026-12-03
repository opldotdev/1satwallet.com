"use client";

import { useMutation, useQuery, useQueryClient } from "@tanstack/react-query";
import { Loader2 } from "lucide-react";
import { useEffect, useMemo, useState } from "react";
import { Button } from "@/components/ui/button";
import { Notice } from "@/components/ui/notice";
import {
	MESSAGEBOX_UNCHECKED_MESSAGE,
	NO_HANDLE_MESSAGE,
	useAccountMessageboxes,
} from "@/hooks/use-account-messageboxes";
import {
	DiscoveryError,
	discoveryStatus,
	liveDiscoveryDeps,
	turnOffDiscovery,
	turnOnDiscovery,
} from "@/lib/wallet/messagebox-discovery";
import { useWalletToolbox } from "@/providers/wallet-toolbox-provider";

/** One line and the fee, as BSV Desktop words it. */
export const DISCOVERY_PROMPT =
	"Turn on wallet discovery so people who only have your identity key can pay you. It costs 1 satoshi plus a small network fee.";

/**
 * An advertisement sent from here, kept in this browser until the overlay lists it (or a day
 * passes), so a reload never offers to pay for it again. Storage that throws counts as empty.
 */
const SENT_TTL_MS = 24 * 60 * 60_000;
const sentStorageKey = (chain: string, identityKey: string) =>
	`wallet-discovery-sent:${chain}:${identityKey}`;

function readSent(chain: string, identityKey: string | null): string | null {
	if (!identityKey) return null;
	try {
		const raw = localStorage.getItem(sentStorageKey(chain, identityKey));
		if (!raw) return null;
		const { txid, at } = JSON.parse(raw) as { txid?: unknown; at?: unknown };
		if (typeof txid !== "string" || typeof at !== "number") return null;
		return Date.now() - at < SENT_TTL_MS ? txid : null;
	} catch {
		return null;
	}
}

function writeSent(chain: string, identityKey: string, txid: string | null) {
	try {
		const key = sentStorageKey(chain, identityKey);
		if (txid)
			localStorage.setItem(key, JSON.stringify({ txid, at: Date.now() }));
		else localStorage.removeItem(key);
	} catch {
		// Private windows can refuse storage; the marker then lasts this page only.
	}
}

const messageOf = (error: unknown) =>
	error instanceof DiscoveryError ? error.userMessage : "Something went wrong.";

/**
 * Wallet discovery for the open account: whether its own box (its primary
 * handle's messagebox) is advertised, and the taps that turn it on or off.
 * An advertisement just sent counts as on until the overlay lists it, so a
 * second tap never pays twice. With no handle there is no box to advertise.
 */
export function useWalletDiscovery() {
	const { wallet, chain, identityKey } = useWalletToolbox();
	const queryClient = useQueryClient();
	const boxes = useAccountMessageboxes();
	const ownHost = boxes.own;
	const deps = useMemo(
		() =>
			wallet && ownHost ? liveDiscoveryDeps(wallet, chain, ownHost) : null,
		[wallet, chain, ownHost],
	);
	const statusKey = ["messagebox-advertisement", chain, identityKey, ownHost];
	const [sent, setSent] = useState<string | null>(() =>
		readSent(chain, identityKey),
	);

	const status = useQuery({
		queryKey: statusKey,
		enabled: !!deps && !!identityKey,
		staleTime: 5 * 60_000,
		retry: false,
		queryFn: () => {
			if (!deps || !identityKey) throw new Error("No wallet open");
			return discoveryStatus(deps, identityKey);
		},
	});

	const turnOn = useMutation({
		// The account is fixed when the tap starts, so a switch mid-flight marks the one that paid.
		mutationFn: async () => {
			if (!deps || !identityKey) throw new Error("No wallet open");
			const { txid } = await turnOnDiscovery(deps);
			return { txid, chain, identityKey };
		},
		onSuccess: (result) => {
			writeSent(result.chain, result.identityKey, result.txid);
			if (result.chain === chain && result.identityKey === identityKey) {
				setSent(result.txid);
			}
			void queryClient.invalidateQueries({
				queryKey: [
					"messagebox-advertisement",
					result.chain,
					result.identityKey,
				],
			});
		},
	});
	const turnOff = useMutation({
		// Only this wallet's own box: an advertisement of another host (another wallet's, say)
		// stays, and Settings lists it.
		mutationFn: async () => {
			if (!deps || !identityKey) throw new Error("No wallet open");
			const now = await discoveryStatus(deps, identityKey);
			if (now.own.length === 0) {
				throw new DiscoveryError(
					"The overlay doesn't list it yet. Try again in a minute.",
				);
			}
			await turnOffDiscovery(deps, now.own);
			return { chain, identityKey };
		},
		onSuccess: (result) => {
			writeSent(result.chain, result.identityKey, null);
			if (result.chain === chain && result.identityKey === identityKey) {
				setSent(null);
			}
			void queryClient.invalidateQueries({
				queryKey: [
					"messagebox-advertisement",
					result.chain,
					result.identityKey,
				],
			});
		},
	});

	// Another account: its own marker, and no result or error left from the last one.
	const { reset: resetOn } = turnOn;
	const { reset: resetOff } = turnOff;
	useEffect(() => {
		setSent(readSent(chain, identityKey));
		resetOn();
		resetOff();
	}, [chain, identityKey, resetOn, resetOff]);

	const listed = (status.data?.own.length ?? 0) > 0;
	// Listed now, so the marker has done its job.
	useEffect(() => {
		if (listed && sent && identityKey) {
			writeSent(chain, identityKey, null);
			setSent(null);
		}
	}, [listed, sent, chain, identityKey]);
	const isOn = listed || !!sent;
	return {
		/** The own box, from the primary handle. Null without one. */
		ownHost,
		/** The account holds no handle, so there is no box to advertise. */
		noHandle: boxes.noHandle,
		/** True once an overlay host answered and the own box isn't advertised. */
		isOff: status.isSuccess && !isOn,
		isOn,
		/** Sent from here, not listed yet. */
		isPending: !listed && !!sent,
		status,
		turnOn,
		turnOff,
		error: turnOn.error ?? turnOff.error,
		errorMessage:
			turnOn.error || turnOff.error
				? messageOf(turnOn.error ?? turnOff.error)
				: null,
		statusMessage: boxes.noHandle
			? NO_HANDLE_MESSAGE
			: boxes.unchecked
				? MESSAGEBOX_UNCHECKED_MESSAGE
				: status.isError
					? messageOf(status.error)
					: null,
	};
}

/**
 * The quiet prompt on Receive > PeerPay: shown only when the overlay answered
 * and this account isn't discoverable. Gone once it is on. With no handle,
 * one line says to get one: identity-key payments need its messagebox.
 */
export function DiscoveryPrompt() {
	const discovery = useWalletDiscovery();
	if (discovery.noHandle) {
		return <p className="text-muted-foreground text-sm">{NO_HANDLE_MESSAGE}</p>;
	}
	if (discovery.turnOn.isSuccess) {
		return (
			<p className="text-muted-foreground text-sm">
				Wallet discovery is on. It can take a minute to show up.
			</p>
		);
	}
	if (!discovery.isOff) return null;
	return (
		<Notice>
			<div className="flex flex-col gap-2 sm:flex-row sm:items-center sm:justify-between">
				<span>{DISCOVERY_PROMPT}</span>
				<Button
					className="shrink-0"
					disabled={discovery.turnOn.isPending}
					onClick={() => discovery.turnOn.mutate()}
					size="sm"
					variant="outline"
				>
					{discovery.turnOn.isPending && (
						<Loader2 className="animate-spin" data-icon="inline-start" />
					)}
					Turn on
				</Button>
			</div>
			{discovery.turnOn.isError && (
				<p className="text-destructive pt-1">{discovery.errorMessage}</p>
			)}
		</Notice>
	);
}
