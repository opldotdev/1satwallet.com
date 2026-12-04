"use client";

import { useMutation, useQuery, useQueryClient } from "@tanstack/react-query";
import { Loader2 } from "lucide-react";
import { useEffect, useState } from "react";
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
import { messageboxBaseUrl } from "@/lib/wallet/messagebox-url";
import { useWalletToolbox } from "@/providers/wallet-toolbox-provider";

/** One line and the fee, as BSV Desktop words it. */
export const DISCOVERY_UPDATE_PROMPT =
	"Updating discovery replaces the older advertisement. It costs 1 satoshi plus a small network fee.";

export const DISCOVERY_PROMPT =
	"Turn on wallet discovery so people who only have your identity key can pay you. It costs 1 satoshi plus a small network fee.";

/**
 * An advertisement sent from here, kept in this browser until the overlay lists it (or a day
 * passes), so a reload never offers to pay for it again. Storage that throws counts as empty.
 */
const SENT_TTL_MS = 24 * 60 * 60_000;
export const sentStorageKey = (
	chain: string,
	identityKey: string,
	ownHost: string,
) =>
	`wallet-discovery-sent:${chain}:${identityKey}:${messageboxBaseUrl(ownHost)}`;

function readSent(key: string): string | null {
	try {
		const raw = localStorage.getItem(key);
		if (!raw) return null;
		const { txid, at } = JSON.parse(raw) as { txid?: unknown; at?: unknown };
		if (typeof txid !== "string" || typeof at !== "number")
			throw new Error("Invalid discovery marker");
		return Date.now() - at < SENT_TTL_MS ? txid : null;
	} catch (error) {
		console.error("[discovery] could not read pending advertisement", error);
		return null;
	}
}

function writeSent(key: string, txid: string | null) {
	try {
		if (txid)
			localStorage.setItem(key, JSON.stringify({ txid, at: Date.now() }));
		else localStorage.removeItem(key);
	} catch (error) {
		console.error("[discovery] could not store pending advertisement", error);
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
	const statusKey = ["messagebox-advertisement", chain, identityKey, ownHost];
	const scope =
		ownHost && identityKey ? sentStorageKey(chain, identityKey, ownHost) : null;
	const [marker, setMarker] = useState<{
		scope: string;
		txid: string | null;
	} | null>(null);
	useEffect(() => {
		setMarker(scope ? { scope, txid: readSent(scope) } : null);
	}, [scope]);
	const sent = scope && marker?.scope === scope ? marker.txid : null;
	const ready = !!scope && marker?.scope === scope;

	const status = useQuery({
		queryKey: statusKey,
		enabled: !!wallet && !!scope,
		staleTime: 5 * 60_000,
		retry: false,
		queryFn: () => {
			if (!wallet || !ownHost || !identityKey)
				throw new Error("No wallet open");
			return discoveryStatus(
				liveDiscoveryDeps(wallet, chain, ownHost),
				identityKey,
			);
		},
	});

	const turnOnMutation = useMutation({
		mutationFn: async (startedScope: string | null) => {
			if (!wallet || !ownHost || !identityKey || !startedScope)
				throw new Error("No wallet open");
			const fresh = await boxes.query.refetch();
			if (fresh.error || fresh.data?.own !== ownHost) {
				throw new DiscoveryError(
					"Your receiving box couldn't be confirmed. Check your handle and try again.",
					{ cause: fresh.error },
				);
			}
			const { txid } = await turnOnDiscovery(
				liveDiscoveryDeps(wallet, chain, ownHost),
			);
			return { scope: startedScope, txid, statusKey };
		},
		onSuccess: (result) => {
			writeSent(result.scope, result.txid);
			setMarker((current) =>
				current?.scope === result.scope
					? { scope: result.scope, txid: result.txid }
					: current,
			);
			void queryClient.invalidateQueries({ queryKey: result.statusKey });
		},
	});
	const turnOffMutation = useMutation({
		mutationFn: async (startedScope: string | null) => {
			if (!wallet || !ownHost || !identityKey || !startedScope)
				throw new Error("No wallet open");
			const deps = liveDiscoveryDeps(wallet, chain, ownHost);
			const now = await discoveryStatus(deps, identityKey);
			if (now.own.length === 0) {
				throw new DiscoveryError(
					"The overlay doesn't list it yet. Try again in a minute.",
				);
			}
			await turnOffDiscovery(deps, now.own);
			return { scope: startedScope, statusKey };
		},
		onSuccess: (result) => {
			writeSent(result.scope, null);
			setMarker((current) =>
				current?.scope === result.scope
					? { scope: result.scope, txid: null }
					: current,
			);
			void queryClient.invalidateQueries({ queryKey: result.statusKey });
		},
	});
	const scoped = <T,>(mutation: {
		variables?: string | null;
		isPending: boolean;
		isError: boolean;
		isSuccess: boolean;
		error: Error | null;
		mutate: (scope: string | null) => T;
	}) => {
		const current = !!scope && mutation.variables === scope;
		return {
			mutate: () => mutation.mutate(scope),
			isPending: current && mutation.isPending,
			isError: current && mutation.isError,
			isSuccess: current && mutation.isSuccess,
			error: current ? mutation.error : null,
		};
	};
	const turnOn = scoped(turnOnMutation);
	const turnOff = scoped(turnOffMutation);

	const listed = (status.data?.own.length ?? 0) > 0;
	const other = [...new Set(status.data?.other.map((token) => token.host))];
	const confirmed =
		!!sent && status.data?.own.some((token) => token.txid === sent);
	useEffect(() => {
		if (confirmed && scope) {
			writeSent(scope, null);
			setMarker({ scope, txid: null });
		}
	}, [confirmed, scope]);
	const isOn = (listed && other.length === 0) || !!sent;

	return {
		/** The own box, from the primary handle. Null without one. */
		ownHost,
		/** The account holds no handle, so there is no box to advertise. */
		noHandle: boxes.noHandle,
		hosts: boxes.hosts,
		/** True once an overlay host answered and the own box isn't advertised. */
		isOff: ready && status.isSuccess && !isOn,
		mismatch: other.length > 0,
		choices: boxes.choices,
		selectedChoice: boxes.selectedChoice,
		choose: boxes.choose,
		isOn,
		/** Sent from here, not listed yet. */
		isPending: !confirmed && !!sent,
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
					: other.length > 0
						? `Wallet discovery still advertises ${other.join(", ")}. Your receiving box is ${ownHost}.`
						: boxes.partial
							? "Some of your handles couldn't be checked right now."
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
	if (!discovery.ownHost && discovery.choices.length > 0) {
		return (
			<ReceivingHandleChoice
				choices={discovery.choices}
				choose={discovery.choose}
			/>
		);
	}
	if (discovery.statusMessage && !discovery.isOff) {
		return (
			<p
				role={discovery.noHandle ? undefined : "status"}
				className="text-muted-foreground text-sm"
			>
				{discovery.statusMessage}
			</p>
		);
	}
	if (discovery.isPending || (discovery.isOn && discovery.turnOn.isSuccess)) {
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
				<span>
					{discovery.statusMessage ?? DISCOVERY_PROMPT}
					{discovery.mismatch && ` ${DISCOVERY_UPDATE_PROMPT}`}
				</span>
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
					{discovery.mismatch ? "Update discovery" : "Turn on"}
				</Button>
			</div>
			{discovery.turnOn.isError && (
				<p className="text-destructive pt-1">{discovery.errorMessage}</p>
			)}
		</Notice>
	);
}

export function ReceivingHandleChoice({
	choices,
	choose,
	selected,
}: {
	choices: readonly string[];
	selected?: string;
	choose: (handle: string) => Promise<void>;
}) {
	const [error, setError] = useState<string | null>(null);
	return (
		<div className="flex flex-col gap-2">
			<label className="text-sm">
				Choose your receiving handle
				<select
					className="ml-2"
					value={selected ?? ""}
					onChange={(event) => {
						setError(null);
						void choose(event.target.value).catch((cause) => {
							console.error("[handles] could not save receiving handle", cause);
							setError("Your receiving handle couldn't be saved.");
						});
					}}
				>
					<option value="" disabled>
						Select a handle
					</option>
					{choices.map((handle) => (
						<option key={handle}>{handle}</option>
					))}
				</select>
			</label>
			{error && <p role="alert">{error}</p>}
		</div>
	);
}
