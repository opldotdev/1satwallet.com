"use client";

import { useQuery } from "@tanstack/react-query";
import { useWalletHandles } from "@/hooks/use-wallet-handles";
import { reportDiagnostic } from "@/lib/runtime-diagnostics";
import { formatHandle, messageboxesOf } from "@/lib/wallet/handles";
import { useWalletToolbox } from "@/providers/wallet-toolbox-provider";

/** Shown wherever receiving needs a messagebox and the account has no handle. */
export const NO_HANDLE_MESSAGE = "Get a handle to receive payments here.";
/** Shown when the account's handles couldn't be resolved just now. */
export const MESSAGEBOX_UNCHECKED_MESSAGE =
	"Your handle couldn't be checked right now. Try again later.";

/**
 * The open account's messageboxes, from the handles it holds (BRC-169):
 * the primary handle's box is its own, the rest are also read. Each handle's
 * resolution is kept for its ttl. Re-read when the held handles change.
 */
export function useAccountMessageboxes() {
	const { chain, identityKey } = useWalletToolbox();
	const handles = useWalletHandles();
	const held = handles.data;
	const query = useQuery({
		queryKey: [
			"account-messageboxes",
			chain,
			identityKey,
			(held ?? []).map(formatHandle),
		],
		enabled: !!identityKey && held !== undefined,
		staleTime: 60_000,
		retry: false,
		refetchOnWindowFocus: false,
		queryFn: async () => {
			if (!identityKey || !held) throw new Error("No wallet open");
			const boxes = await messageboxesOf(held, chain, identityKey);
			if (boxes.unresolved.length > 0) {
				reportDiagnostic({
					category: "action",
					code: "action.failed",
					operation: "wallet.handles.messageboxes",
					recoverable: true,
				});
			}
			return boxes;
		},
	});
	const noHandle = held !== undefined && held.length === 0;
	return {
		query,
		/** The own box, once known. */
		own: query.data?.own ?? null,
		/** Every box, own first. */
		hosts: query.data?.hosts ?? [],
		/** The account holds no handle, so it has no messagebox. */
		noHandle,
		/** Handles are held but the primary one's box couldn't be found. */
		unchecked:
			handles.isError ||
			query.isError ||
			(query.isSuccess && !query.data.own && query.data.handles.length > 0),
	};
}
