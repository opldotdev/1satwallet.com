import type { ConnectWalletResult } from "@1sat/connect";
import { WalletClient } from "@bsv/sdk";
import {
	type LoopbackPermission,
	loopbackAllowed,
	readLoopbackPermission,
} from "@/lib/wallet/discovery/loopback-permission";

export type WalletConnectionOption = "injected" | "desktop" | "embedded";
const substrates = {
	injected: "window.CWI",
	desktop: "json-api",
	embedded: "react-native",
} as const;

export function createConnectionClient(option: WalletConnectionOption) {
	return new WalletClient(substrates[option]);
}

/** Discovery never requests authentication or the user's identity. */
export async function isConnectionAvailable(
	option: WalletConnectionOption,
	createClient = createConnectionClient,
): Promise<boolean> {
	let timer: ReturnType<typeof setTimeout> | undefined;
	try {
		const client = createClient(option);
		const result = await Promise.race([
			client.getVersion({}),
			new Promise<null>((resolve) => {
				timer = setTimeout(() => resolve(null), 1500);
			}),
		]);
		return !!result && typeof result.version === "string";
	} catch (error) {
		console.info(
			`[wallet-connect] no ${option} wallet answered`,
			error instanceof Error ? error.message : String(error),
		);
		return false;
	} finally {
		clearTimeout(timer);
	}
}

export class WalletSwitchError extends Error {
	readonly reason: "unavailable" | "connect-failed" | "identity-failed";

	constructor(
		reason: "unavailable" | "connect-failed" | "identity-failed",
		message: string,
	) {
		super(message);
		this.name = "WalletSwitchError";
		this.reason = reason;
	}
}

/** What a wallet switch came to: the current wallet stays on a failure. */
export type WalletSwitchOutcome = { ok: true } | { ok: false; reason: string };

const SWITCH_TARGET_NAME: Record<WalletConnectionOption, string> = {
	embedded: "built-in wallet",
	injected: "browser extension",
	desktop: "desktop app",
};

/** A short, specific reason a switch to `option` failed; the log has the rest. */
export function switchFailureReason(
	option: WalletConnectionOption,
	error: unknown,
): string {
	const name = SWITCH_TARGET_NAME[option];
	const detail =
		error instanceof Error && error.message
			? error.message.slice(0, 120)
			: "unknown error";
	if (error instanceof WalletSwitchError) {
		if (error.reason === "unavailable") {
			if (option === "desktop" && /allowed/i.test(error.message)) {
				return "This browser hasn't let the site reach the desktop app.";
			}
			return option === "injected"
				? "No browser extension wallet answered. Install or unlock it, then try again."
				: "The desktop app didn't answer. Open it, then try again.";
		}
		if (error.reason === "identity-failed") {
			return `The ${name} connected but didn't share its identity key.`;
		}
		return `The ${name} didn't connect: ${detail}`;
	}
	return `Couldn't switch to the ${name}: ${detail}`;
}

/** Probe and connect a target without touching the current wallet. */
export async function prepareWalletSwitch(
	target: Exclude<WalletConnectionOption, "embedded">,
	deps: {
		probe?: typeof isConnectionAvailable;
		connect?: typeof connectSelectedWallet;
		readPermission?: () => Promise<LoopbackPermission>;
	} = {},
): Promise<ConnectWalletResult> {
	const probe = deps.probe ?? isConnectionAvailable;
	const connect = deps.connect ?? connectSelectedWallet;
	// A probe here is not preceded by an explanation, so it must never be
	// the request that raises the browser's question (BRC-325).
	if (target === "desktop") {
		const readPermission =
			deps.readPermission ??
			(async () => (await readLoopbackPermission()).state);
		if (!loopbackAllowed(await readPermission())) {
			throw new WalletSwitchError(
				"unavailable",
				"The browser has not allowed this site to reach apps on this computer",
			);
		}
	}
	if (!(await probe(target))) {
		throw new WalletSwitchError(
			"unavailable",
			`${target} wallet is not available`,
		);
	}
	try {
		return await connect(target);
	} catch (error) {
		const message = error instanceof Error ? error.message : "connect failed";
		if (/identit|public key/i.test(message)) {
			throw new WalletSwitchError(
				"identity-failed",
				"Connected, but identity could not be derived",
			);
		}
		throw new WalletSwitchError("connect-failed", message);
	}
}

/** Connect exactly the option the user chose; do not race other wallets. */
export async function connectSelectedWallet(
	option: WalletConnectionOption,
	createClient = createConnectionClient,
): Promise<ConnectWalletResult> {
	const wallet = createClient(option);
	await wallet.connectToSubstrate();
	await wallet.waitForAuthentication({});
	const { publicKey } = await wallet.getPublicKey({ identityKey: true });
	return {
		wallet,
		identityKey: publicKey,
		provider: option,
		disconnect: () => {},
	};
}
