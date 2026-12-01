"use client";

import { getProfile } from "@1sat/actions";
import { resolveHandle } from "@1sat/client";
import {
	type QueryClient,
	useQueries,
	useQuery,
	useQueryClient,
} from "@tanstack/react-query";
import { useEffect } from "react";
import { useWalletHandles } from "@/hooks/use-wallet-handles";
import { endpointsOf } from "@/lib/chain-endpoints";
import { handleName, resolveDisplayName } from "@/lib/display-name";
import { publicDisplayName } from "@/lib/p2p-public-profile";
import { reportFailure } from "@/lib/runtime-diagnostics";
import {
	bapDisplayName,
	profileDraftFromRecord,
} from "@/lib/wallet/bap-identity";
import { accountHandleState } from "@/lib/wallet/handle-registration";
import { formatHandle } from "@/lib/wallet/handles";
import { useWalletToolbox } from "@/providers/wallet-toolbox-provider";

/** How long a handle's owner is trusted for a name before it is read again. */
const HANDLE_OWNER_STALE_MS = 10 * 60_000;
const OWN_NAME_STALE_MS = 5 * 60_000;
const HANDLE_DOMAINS = new Set(
	(["main", "test"] as const).map((chain) => endpointsOf(chain).handleDomain),
);

/**
 * This wallet's handle, as senders type it (`@name@domain`): the one at this
 * chain's handle domain, else the first it holds. Null without one.
 */
export function useOwnHandle(): string | null {
	const handles = useWalletHandles();
	const { chain } = useWalletToolbox();
	const held = handles.data ?? [];
	const here = accountHandleState(held, endpointsOf(chain).handleDomain);
	if (here.kind === "holds") return here.handle;
	return held[0] ? formatHandle(held[0]) : null;
}

/**
 * This wallet's BAP display name, if it published a profile. Under the
 * `bap-wallet-profile` key so saving the profile refreshes it.
 */
export function useOwnBapName(): string | null {
	const { oneSatContext, identityKey, isInitialized, connectionMode } =
		useWalletToolbox();
	const query = useQuery({
		queryKey: ["bap-wallet-profile", identityKey, "display-name"],
		// The built-in wallet only: a connected wallet would be asked to list
		// its outputs on every page.
		enabled:
			connectionMode === "built-in" &&
			isInitialized &&
			Boolean(oneSatContext) &&
			Boolean(identityKey),
		staleTime: OWN_NAME_STALE_MS,
		refetchOnWindowFocus: false,
		queryFn: async () => {
			if (!oneSatContext) throw new Error("Wallet not connected");
			const result = await getProfile.execute(oneSatContext, {});
			if (result.error?.startsWith("no-profile")) return null;
			if (result.error) {
				const error = new Error(result.error);
				reportFailure(
					{
						category: "provider",
						code: "provider.failed",
						operation: "display-name.own-bap",
						recoverable: true,
					},
					error,
				);
				throw error;
			}
			const draft = profileDraftFromRecord(result.profile);
			return publicDisplayName(bapDisplayName(draft) ?? "") ?? null;
		},
	});
	return query.data ?? null;
}

/** This wallet's name: BAP profile name, then handle, then short key. */
export function useOwnDisplayName(): string | null {
	const { identityKey } = useWalletToolbox();
	const bapName = useOwnBapName();
	const handle = useOwnHandle();
	if (!identityKey) return null;
	return resolveDisplayName({ identityKey, bapName, handle });
}

/** What a wallet said about itself on the floor: a BAP name and a handle. */
export interface PresenceClaim {
	identityKey: string;
	bapName?: string;
	handle?: string;
}

const claimKey = (identityKey: string) =>
	["presence-claim", identityKey.toLowerCase()] as const;
const handleOwnerKey = (handle: string) => ["handle-owner", handle] as const;

/** Keeps the floor's claims so a trade or a request can name the same wallet. */
export function rememberPresenceClaims(
	queryClient: QueryClient,
	claims: readonly PresenceClaim[],
): void {
	for (const claim of claims) {
		queryClient.setQueryData(claimKey(claim.identityKey), claim);
	}
}

/** `rememberPresenceClaims` for a component that has the floor's list. */
export function useRememberPresenceClaims(claims: readonly PresenceClaim[]) {
	const queryClient = useQueryClient();
	const signature = JSON.stringify(claims);
	// biome-ignore lint/correctness/useExhaustiveDependencies: the claims' content, not the array's identity, decides.
	useEffect(() => {
		rememberPresenceClaims(queryClient, claims);
	}, [queryClient, signature]);
}

/**
 * The identity key a handle resolves to (BRC-169), or null when it is
 * revoked. Read once per handle and kept for ten minutes; never polled.
 */
async function handleOwner(handle: string): Promise<string | null> {
	try {
		const resolution = await resolveHandle(handle);
		return resolution.revoked ? null : resolution.identityKey.toLowerCase();
	} catch (error) {
		reportFailure(
			{
				category: "provider",
				code: "provider.failed",
				operation: "display-name.resolve-handle",
				recoverable: true,
			},
			error,
		);
		throw error;
	}
}

/**
 * Names for wallets by identity key, in the one order: BAP profile name,
 * then a handle that resolves to that key, then the short key. Claims come
 * from `known`, else from what the floor last said about the key.
 */
export function useDisplayNames(
	identityKeys: readonly string[],
	known: readonly PresenceClaim[] = [],
): Map<string, string> {
	const keys = [...new Set(identityKeys.map((key) => key.toLowerCase()))];
	const remembered = useQueries({
		queries: keys.map((key) => ({
			queryKey: claimKey(key),
			queryFn: (): PresenceClaim | null => null,
			enabled: false,
			staleTime: Number.POSITIVE_INFINITY,
		})),
	});
	const claims = keys.map((key, index) => {
		const given = known.find(
			(claim) => claim.identityKey.toLowerCase() === key,
		);
		return given ?? remembered[index]?.data ?? { identityKey: key };
	});
	// Only handles at a handle domain this site knows are resolved, so a
	// claim can't send every viewer's browser to a host of its choosing.
	const handles = claims.map((claim) => {
		const handle = handleName(claim.handle);
		return handle && HANDLE_DOMAINS.has(handle.slice(handle.indexOf("@") + 1))
			? handle
			: undefined;
	});
	const distinct = [...new Set(handles.filter((h): h is string => Boolean(h)))];
	const owners = useQueries({
		queries: distinct.map((handle) => ({
			queryKey: handleOwnerKey(handle),
			queryFn: () => handleOwner(handle),
			staleTime: HANDLE_OWNER_STALE_MS,
			gcTime: 3 * HANDLE_OWNER_STALE_MS,
			refetchOnWindowFocus: false,
			retry: false,
		})),
	});
	const ownerOf = new Map(
		distinct.map((handle, index) => [handle, owners[index]?.data]),
	);
	const names = new Map<string, string>();
	keys.forEach((key, index) => {
		const handle = handles[index];
		const verified = handle && ownerOf.get(handle) === key ? handle : null;
		names.set(
			key,
			resolveDisplayName({
				identityKey: key,
				bapName: claims[index]?.bapName,
				handle: verified,
			}),
		);
	});
	return names;
}

/** One wallet's name: see `useDisplayNames`. */
export function useDisplayName(identityKey: string): string {
	return (
		useDisplayNames([identityKey]).get(identityKey.toLowerCase()) ??
		resolveDisplayName({ identityKey })
	);
}
