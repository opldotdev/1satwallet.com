"use client";

import { useDisplayName } from "@/hooks/use-display-name";

/**
 * A wallet's name by identity key: its BAP profile name, then its handle,
 * then the short key (see `useDisplayName`).
 */
export function WalletName({ identityKey }: { identityKey: string }) {
	return <>{useDisplayName(identityKey)}</>;
}
