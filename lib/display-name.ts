/**
 * The one order for naming a wallet anywhere a person is shown (the floor,
 * a trade, activity): its BAP profile name first, since that is a display
 * name the owner chose; then its BRC-169 handle; then its identity key,
 * shortened.
 */

/** `02abcd…1234`: an identity key cut to its first 6 and last 4 characters. */
export function shortIdentityKey(identityKey: string): string {
	return identityKey.length <= 12
		? identityKey
		: `${identityKey.slice(0, 6)}…${identityKey.slice(-4)}`;
}

/**
 * A handle as a name: `name@domain`, lowercase, without the leading `@`
 * senders may type. Returns undefined for anything that isn't one.
 */
export function handleName(
	handle: string | null | undefined,
): string | undefined {
	const text = handle?.trim().toLowerCase().replace(/^@/, "");
	return text && HANDLE_NAME.test(text) ? text : undefined;
}

/** `name@domain`: a BRC-169 handle without the `+tag` or leading `@`. */
export const HANDLE_NAME =
	/^[a-z0-9](?:[a-z0-9._-]{0,62}[a-z0-9])?@(?:[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?\.)+[a-z]{2,63}$/;

export interface NameSources {
	identityKey: string;
	/** The BAP profile's display name, if the wallet published one. */
	bapName?: string | null;
	/** The wallet's handle, once it is known to resolve to this identity key. */
	handle?: string | null;
}

export function resolveDisplayName({
	identityKey,
	bapName,
	handle,
}: NameSources): string {
	const verified = handleName(handle);
	return (
		trustedBapName(bapName, verified) ||
		verified ||
		shortIdentityKey(identityKey)
	);
}

/**
 * A BAP name is the owner's own claim, so one written as a handle is used
 * only when it is that wallet's verified handle: otherwise anyone could take
 * another person's handle as a display name.
 */
function trustedBapName(
	bapName: string | null | undefined,
	verifiedHandle: string | undefined,
): string | undefined {
	const name = bapName?.trim();
	if (!name) return undefined;
	if (name.includes("@") && handleName(name) !== verifiedHandle) {
		return undefined;
	}
	return name;
}
