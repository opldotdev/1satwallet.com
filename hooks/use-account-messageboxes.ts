"use client";

import { useQuery, useQueryClient } from "@tanstack/react-query";
import type { Chain } from "@/lib/chain-endpoints";
import { accountMessageboxes, receivingHandleKey } from "@/lib/wallet/handles";
import { useWalletToolbox } from "@/providers/wallet-toolbox-provider";

export const NO_HANDLE_MESSAGE = "Get a handle to receive payments here.";
export const MESSAGEBOX_UNCHECKED_MESSAGE =
	"Your handle couldn't be checked right now. Try again later.";

export const accountMessageboxesQueryKey = (
	chain: Chain,
	identityKey: string | null,
) => ["account-messageboxes", chain, identityKey] as const;

export function useAccountMessageboxes() {
	const { wallet, chain, connectionMode, identityKey } = useWalletToolbox();
	const queryClient = useQueryClient();
	const queryKey = accountMessageboxesQueryKey(chain, identityKey);
	const query = useQuery({
		queryKey,
		enabled: connectionMode === "built-in" && !!wallet && !!identityKey,
		retry: false,
		refetchOnMount: "always",
		refetchOnWindowFocus: "always",
		queryFn: () => {
			if (!wallet) throw new Error("No wallet open");
			return accountMessageboxes(wallet, chain);
		},
	});
	const data = query.isError ? undefined : query.data;
	const choices = data?.choices ?? [];
	const certificateFailures = data?.certificateFailures?.length ?? 0;
	return {
		query,
		own: data?.own ?? null,
		hosts: data?.hosts ?? [],
		choices,
		selectedChoice: data?.selectedChoice,
		noHandle: !!data && data.handles.length === 0 && certificateFailures === 0,
		unchecked:
			query.isError ||
			certificateFailures > 0 ||
			(!!data && !data.own && !choices.length && data.handles.length > 0),
		partial: !!data?.own && data.unresolved.length > 0,
		choose: async (handle: string) => {
			if (!identityKey || !choices.includes(handle))
				throw new Error("Choose a verified receiving handle");
			localStorage.setItem(receivingHandleKey(chain, identityKey), handle);
			await queryClient.invalidateQueries({ queryKey });
		},
	};
}
