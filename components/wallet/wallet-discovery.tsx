"use client";

import { useMutation, useQuery, useQueryClient } from "@tanstack/react-query";
import { Loader2 } from "lucide-react";
import { useMemo } from "react";
import { Button } from "@/components/ui/button";
import { Notice } from "@/components/ui/notice";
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

const messageOf = (error: unknown) =>
	error instanceof DiscoveryError ? error.userMessage : "Something went wrong.";

/**
 * Wallet discovery for the open account: whether its own box is advertised,
 * and the taps that turn it on or off. An advertisement just sent counts as
 * on until the overlay lists it, so a second tap never pays twice.
 */
export function useWalletDiscovery() {
	const { wallet, chain, identityKey } = useWalletToolbox();
	const queryClient = useQueryClient();
	const deps = useMemo(
		() => (wallet ? liveDiscoveryDeps(wallet, chain) : null),
		[wallet, chain],
	);
	const statusKey = ["messagebox-advertisement", chain, identityKey];
	const sentKey = ["messagebox-advertisement-sent", chain, identityKey];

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
	const sent = useQuery({
		queryKey: sentKey,
		enabled: false,
		staleTime: Number.POSITIVE_INFINITY,
		queryFn: () => null as string | null,
	});

	const turnOn = useMutation({
		mutationFn: () => {
			if (!deps) throw new Error("No wallet open");
			return turnOnDiscovery(deps);
		},
		onSuccess: ({ txid }) => {
			queryClient.setQueryData(sentKey, txid);
			void queryClient.invalidateQueries({ queryKey: statusKey });
		},
	});
	const turnOff = useMutation({
		mutationFn: async () => {
			if (!deps || !identityKey) throw new Error("No wallet open");
			const now = await discoveryStatus(deps, identityKey);
			const tokens = [...now.own, ...now.other];
			if (tokens.length === 0) {
				throw new DiscoveryError(
					"The overlay doesn't list it yet. Try again in a minute.",
				);
			}
			await turnOffDiscovery(deps, tokens);
		},
		onSuccess: () => {
			queryClient.setQueryData(sentKey, null);
			void queryClient.invalidateQueries({ queryKey: statusKey });
		},
	});

	const listed = (status.data?.own.length ?? 0) > 0;
	const isOn = listed || !!sent.data;
	return {
		/** True once an overlay host answered and the own box isn't advertised. */
		isOff: status.isSuccess && !isOn,
		isOn,
		/** Sent from here, not listed yet. */
		isPending: !listed && !!sent.data,
		status,
		turnOn,
		turnOff,
		error: turnOn.error ?? turnOff.error,
		errorMessage:
			turnOn.error || turnOff.error
				? messageOf(turnOn.error ?? turnOff.error)
				: null,
		statusMessage: status.isError ? messageOf(status.error) : null,
	};
}

/**
 * The quiet prompt on Receive > PeerPay: shown only when the overlay answered
 * and this account isn't discoverable. Gone once it is on.
 */
export function DiscoveryPrompt() {
	const discovery = useWalletDiscovery();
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
