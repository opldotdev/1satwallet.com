import type {
	AdvertisementToken,
	MessageBoxClient,
} from "@bsv/message-box-client";
import { LookupResolver, type WalletInterface } from "@bsv/sdk";
import { type Chain, endpointsOf } from "@/lib/chain-endpoints";
import { reportDiagnostic } from "@/lib/runtime-diagnostics";
import {
	messageBoxClientFor,
	messageboxHostName,
} from "@/lib/wallet/peerpay-inbox";

/**
 * Wallet discovery: an `ls_messagebox` advertisement on the overlay that ties
 * this account's identity key to its own MessageBox host, so a wallet holding
 * only the identity key finds where to deliver PeerPay
 * (`MessageBoxClient.resolveHostForRecipient`). Turning it on is
 * `MessageBoxClient.anointHost`; turning it off is `revokeHostAdvertisement`.
 * Each is a small on-chain transaction, so they run only on a user's tap.
 *
 * Two checks the client leaves out are made here, as iOS
 * `MessageBoxAdvertiser` makes them:
 * - The client's lookup answers an unreachable overlay with no
 *   advertisements, so "off" is only reported when an overlay host answered.
 * - The client spends before it finds out whether any overlay host takes the
 *   `tm_messagebox` topic, and then throws "broadcast did not return a txid"
 *   with the reason dropped. Asking SHIP first keeps a tap from paying for an
 *   advertisement no host would admit.
 */

export const DISCOVERY_TOPIC = "tm_messagebox";

/** Short messages the UI shows. Full detail goes to the logs. */
export const DISCOVERY_MESSAGE = {
	unchecked: "Discovery couldn't be checked right now.",
	noHosts:
		"No overlay host takes discovery on this network right now. Nothing was spent.",
	notAdmitted:
		"No overlay host accepted it. The network fee may have been spent; try again later.",
	failedOn:
		"Discovery couldn't be turned on, and the network fee may have been spent. Try again later.",
	failedOff: "Discovery couldn't be turned off.",
} as const;

/** The account's advertisements, split by whether they name its own box. */
export interface DiscoveryStatus {
	own: AdvertisementToken[];
	other: AdvertisementToken[];
}

/** What a lookup answered: how many outputs, and whether any host answered. */
export interface LookupAnswer {
	outputs: number;
	answered: boolean;
}

export interface DiscoveryDeps {
	/** The own MessageBox URL. */
	ownHost: string;
	lookup: (service: string, query: object) => Promise<LookupAnswer>;
	client: Pick<
		MessageBoxClient,
		"queryAdvertisements" | "anointHost" | "revokeHostAdvertisement"
	>;
}

export class DiscoveryError extends Error {
	constructor(
		readonly userMessage: string,
		options?: { cause?: unknown },
	) {
		super(userMessage, options);
		this.name = "DiscoveryError";
	}
}

function logFailure(operation: string, detail: object, error: unknown) {
	reportDiagnostic({
		category: "action",
		code: "action.failed",
		operation: `wallet.discovery.${operation}`,
		recoverable: true,
	});
	console.error(`[discovery] ${operation} failed`, { ...detail, error });
}

const namesHost = (token: AdvertisementToken, host: string) =>
	messageboxHostName(token.host) === messageboxHostName(host);

/**
 * The account's advertisements. Throws `DiscoveryError` when no overlay host
 * answered, so "off" is never shown for "couldn't check".
 */
export async function discoveryStatus(
	deps: DiscoveryDeps,
	identityKey: string,
): Promise<DiscoveryStatus> {
	let listed: LookupAnswer;
	try {
		listed = await deps.lookup("ls_messagebox", { identityKey });
	} catch (error) {
		logFailure("lookup", { identityKey }, error);
		throw new DiscoveryError(DISCOVERY_MESSAGE.unchecked, { cause: error });
	}
	if (listed.outputs === 0) {
		if (!listed.answered) {
			logFailure(
				"lookup",
				{ identityKey },
				new Error("No overlay host answered the advertisement lookup"),
			);
			throw new DiscoveryError(DISCOVERY_MESSAGE.unchecked);
		}
		return { own: [], other: [] };
	}
	const tokens = await deps.client.queryAdvertisements(identityKey);
	if (tokens.length === 0) {
		// Listed a moment ago, so an empty read here is the client's swallowed
		// lookup failure, not "off".
		logFailure(
			"lookup",
			{ identityKey, listed: listed.outputs },
			new Error("Listed advertisements could not be read"),
		);
		throw new DiscoveryError(DISCOVERY_MESSAGE.unchecked);
	}
	return {
		own: tokens.filter((t) => namesHost(t, deps.ownHost)),
		other: tokens.filter((t) => !namesHost(t, deps.ownHost)),
	};
}

/** Advertises the own box, after making sure some overlay host takes it. */
export async function turnOnDiscovery(
	deps: DiscoveryDeps,
): Promise<{ txid: string }> {
	let ship: LookupAnswer;
	try {
		ship = await deps.lookup("ls_ship", { topics: [DISCOVERY_TOPIC] });
	} catch (error) {
		logFailure("ship-lookup", { host: deps.ownHost }, error);
		throw new DiscoveryError(DISCOVERY_MESSAGE.unchecked, { cause: error });
	}
	if (ship.outputs === 0) {
		logFailure(
			"ship-lookup",
			{ host: deps.ownHost, answered: ship.answered },
			new Error(`No SHIP advertisement for ${DISCOVERY_TOPIC}`),
		);
		throw new DiscoveryError(
			ship.answered ? DISCOVERY_MESSAGE.noHosts : DISCOVERY_MESSAGE.unchecked,
		);
	}
	try {
		return await deps.client.anointHost(deps.ownHost);
	} catch (error) {
		logFailure("anoint", { host: deps.ownHost }, error);
		const message =
			error instanceof Error && /did not return a txid/.test(error.message)
				? DISCOVERY_MESSAGE.notAdmitted
				: DISCOVERY_MESSAGE.failedOn;
		throw new DiscoveryError(message, { cause: error });
	}
}

/**
 * Spends the given advertisements, so no wallet finds this account through
 * the overlay. Each is tried; the first failure is thrown after the rest ran.
 */
export async function turnOffDiscovery(
	deps: DiscoveryDeps,
	tokens: AdvertisementToken[],
): Promise<void> {
	let failure: unknown = null;
	for (const token of tokens) {
		try {
			await deps.client.revokeHostAdvertisement(token);
		} catch (error) {
			logFailure(
				"revoke",
				{ host: token.host, outpoint: `${token.txid}.${token.outputIndex}` },
				error,
			);
			failure ??= error;
		}
	}
	if (failure !== null) {
		throw new DiscoveryError(DISCOVERY_MESSAGE.failedOff, { cause: failure });
	}
}

const networkPresetOf = (chain: Chain) =>
	chain === "test" ? ("testnet" as const) : ("mainnet" as const);

/** Live deps for one account on its chain's own box. */
export function liveDiscoveryDeps(
	wallet: WalletInterface,
	chain: Chain,
): DiscoveryDeps {
	const ownHost = endpointsOf(chain).messagebox;
	const resolver = new LookupResolver({
		networkPreset: networkPresetOf(chain),
	});
	return {
		ownHost,
		client: messageBoxClientFor(wallet, chain, ownHost),
		lookup: async (service, query) => {
			const { answer, progress } = await resolver.queryDetailed({
				service,
				query,
			});
			return {
				outputs: answer.type === "output-list" ? answer.outputs.length : 0,
				answered: progress.successfulHosts > 0,
			};
		},
	};
}
