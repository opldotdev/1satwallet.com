import type {
	AdvertisementToken,
	MessageBoxClient,
} from "@bsv/message-box-client";
import {
	Beef,
	HTTPSOverlayBroadcastFacilitator,
	LookupResolver,
	type OverlayBroadcastFacilitator,
	PushDrop,
	TopicBroadcaster,
	Transaction,
	Utils,
	type WalletInterface,
} from "@bsv/sdk";
import type { Chain } from "@/lib/chain-endpoints";
import { reportDiagnostic } from "@/lib/runtime-diagnostics";
import {
	ADVERTISEMENT_PROTOCOL,
	readMessageboxAdvertisements,
} from "./messagebox-advertisements";
import { messageboxBaseUrl } from "./messagebox-url";
import { messageBoxClientFor, networkPresetOf } from "./peerpay-inbox";

/**
 * Wallet discovery: an `ls_messagebox` advertisement on the overlay that ties
 * this account's identity key to its own MessageBox host, so a wallet holding
 * only the identity key finds where to deliver PeerPay. The own host is the
 * primary handle's messagebox (`accountMessageboxes`); an account with no
 * handle has none, so it has nothing to advertise. Turning it on mirrors
 * `MessageBoxClient.anointHost`; turning it off is `revokeHostAdvertisement`.
 * Each is a small on-chain transaction, so they run only on a user's tap.
 *
 * What the client leaves out is done here, as iOS `MessageBoxAdvertiser`
 * does it:
 * - The client's lookup answers an unreachable overlay with no
 *   advertisements, so "off" is only reported when an overlay host answered.
 * - The client spends before it finds out whether any overlay host takes the
 *   `tm_messagebox` topic. Asking SHIP first keeps a tap from paying for an
 *   advertisement no host would admit.
 * - `anointHost` throws "broadcast did not return a txid" with the overlay's
 *   reason dropped, after the wallet already broadcast and paid. Here the
 *   steps are split: each host's answer is logged, the user is told plainly
 *   that the fee was paid, and a refused advertisement is offered again for
 *   free instead of paying for a new one.
 */

export const DISCOVERY_TOPIC = "tm_messagebox";

/** Short messages the UI shows. Full detail goes to the logs. */
export const DISCOVERY_MESSAGE = {
	unchecked: "Discovery couldn't be checked right now.",
	noHosts:
		"No overlay host takes discovery on this network right now. Nothing was spent.",
	notAdmitted: (fee: number | null) =>
		`No overlay server accepted it. Your wallet paid the ${
			fee === null ? "network fee" : `${satoshis(fee)} network fee`
		}, and the 1 sat listing stays in your wallet. Trying again won't charge you.`,
	notAdmittedAgain:
		"No overlay server accepted it again. Nothing was spent this time. Try again later.",
	failedOn: "Discovery couldn't be turned on. Nothing was spent.",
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
	advertisements: (identityKey: string) => Promise<AdvertisementToken[]>;
	client: Pick<MessageBoxClient, "revokeHostAdvertisement">;
	/**
	 * The wallet's own-box advertisements the overlay doesn't list: paid for
	 * and refused, so they can be offered again for free. Throws when no
	 * overlay host answered, since "not listed" can't be told then.
	 */
	unlistedAdvertisements: () => Promise<Advertisement[]>;
	/** Makes and broadcasts a new advertisement. This pays the network fee. */
	createAdvertisement: () => Promise<Advertisement>;
	/** Offers an advertisement to the overlay hosts that take the topic. */
	submit: (transaction: Transaction) => Promise<SubmitResult>;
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

/** The account's verified advertisements, compared by full base URL. */
export async function discoveryStatus(
	deps: DiscoveryDeps,
	identityKey: string,
): Promise<DiscoveryStatus> {
	try {
		const own = messageboxBaseUrl(deps.ownHost);
		const tokens = await deps.advertisements(identityKey);
		return {
			own: tokens.filter((t) => messageboxBaseUrl(t.host) === own),
			other: tokens.filter((t) => messageboxBaseUrl(t.host) !== own),
		};
	} catch (error) {
		logFailure("lookup", { identityKey }, error);
		throw new DiscoveryError(DISCOVERY_MESSAGE.unchecked, { cause: error });
	}
}

/** What the overlay hosts answered a submission. */
export type SubmitResult =
	| { admitted: true }
	| {
			admitted: false;
			code: string;
			description: string;
			hosts: HostAnswer[];
	  };

/** One overlay host's answer, kept for the logs. */
export interface HostAnswer {
	host: string;
	steak?: unknown;
	error?: string;
}

/** An advertisement transaction the wallet made. */
export interface Advertisement {
	txid: string;
	transaction: Transaction;
	/** Network fee in satoshis, when the wallet's BEEF carries every input. */
	fee: number | null;
}

const satoshis = (n: number) => `${n} ${n === 1 ? "sat" : "sats"}`;

/** Logs a refused submission with every host's answer. */
async function submitLogged(
	deps: DiscoveryDeps,
	advertisement: Advertisement,
	attempt: "new" | "retry",
): Promise<boolean> {
	let result: SubmitResult;
	try {
		result = await deps.submit(advertisement.transaction);
	} catch (error) {
		result = {
			admitted: false,
			code: "ERR_SUBMIT_THREW",
			description: error instanceof Error ? error.message : String(error),
			hosts: [],
		};
	}
	if (!result.admitted) {
		logFailure(
			"submit",
			{
				host: deps.ownHost,
				attempt,
				txid: advertisement.txid,
				fee: advertisement.fee,
				code: result.code,
				description: result.description,
				hosts: result.hosts,
			},
			new Error(`${result.code}: ${result.description}`),
		);
	}
	return result.admitted;
}

/**
 * Advertises the own box, after making sure some overlay host takes it.
 *
 * The wallet broadcasts the advertisement to the network before the overlay
 * hosts see it, so a refusal still costs the network fee. An advertisement
 * the hosts refused stays in the wallet's basket and is offered again on the
 * next tap, free, before anything new is paid for.
 */
export async function turnOnDiscovery(
	deps: DiscoveryDeps,
): Promise<{ txid: string; paid: boolean }> {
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

	let unlisted: Advertisement[];
	try {
		unlisted = await deps.unlistedAdvertisements();
	} catch (error) {
		logFailure("unlisted", { host: deps.ownHost }, error);
		throw new DiscoveryError(DISCOVERY_MESSAGE.unchecked, { cause: error });
	}
	for (const advertisement of unlisted.slice(0, MAX_RETRIES)) {
		if (await submitLogged(deps, advertisement, "retry")) {
			return { txid: advertisement.txid, paid: false };
		}
	}
	if (unlisted.length > 0) {
		throw new DiscoveryError(DISCOVERY_MESSAGE.notAdmittedAgain);
	}

	let advertisement: Advertisement;
	try {
		advertisement = await deps.createAdvertisement();
	} catch (error) {
		logFailure("create", { host: deps.ownHost }, error);
		if (error instanceof DiscoveryError) throw error;
		throw new DiscoveryError(DISCOVERY_MESSAGE.failedOn, { cause: error });
	}
	if (await submitLogged(deps, advertisement, "new")) {
		return { txid: advertisement.txid, paid: true };
	}
	throw new DiscoveryError(DISCOVERY_MESSAGE.notAdmitted(advertisement.fee));
}

/** At most this many refused advertisements are offered again per tap. */
const MAX_RETRIES = 3;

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

/** The wallet basket `anointHost` keeps advertisements in. */
const ADVERTISEMENT_BASKET = "overlay advertisements";

const outpointOf = (txid: string, outputIndex: number) =>
	`${txid}.${outputIndex}`;

/** The network fee, when every input's source came with the BEEF. */
function feeOf(transaction: Transaction): number | null {
	try {
		return transaction.getFee();
	} catch {
		return null;
	}
}

const advertisementOf = (transaction: Transaction): Advertisement => ({
	txid: transaction.id("hex"),
	transaction,
	fee: feeOf(transaction),
});

/** Spendable MessageBox advertisements this wallet already knows about. */
async function walletAdvertisements(
	wallet: WalletInterface,
	identityKey: string,
) {
	const basket = await wallet.listOutputs({
		basket: ADVERTISEMENT_BASKET,
		include: "entire transactions",
		limit: 10_000,
	});
	const outputs = basket.outputs.filter((output) => output.spendable);
	if (outputs.length === 0) return [];
	if (!basket.BEEF)
		throw new Error("The wallet omitted advertisement transactions");
	const beef = Beef.fromBinary(basket.BEEF);
	return outputs.flatMap((output) => {
		const [txid, index] = output.outpoint.split(".");
		const outputIndex = Number(index);
		const transaction = beef.findAtomicTransaction(txid);
		const script = transaction?.outputs[outputIndex]?.lockingScript;
		if (!transaction || !script)
			throw new Error(`Unreadable advertisement output ${output.outpoint}`);
		const [key, host] = PushDrop.decode(script).fields;
		if (!key || !host || Utils.toHex(key) !== identityKey) return [];
		return [
			{
				host: messageboxBaseUrl(Utils.toUTF8(host)),
				txid,
				outputIndex,
				lockingScript: script,
				beef: transaction.toBEEF(),
				transaction,
			},
		];
	});
}

/**
 * Makes and broadcasts a new own-box advertisement, as `anointHost` does:
 * the account's spendable advertisements are spent in
 * the same transaction, so one box stays advertised.
 */
async function createAdvertisement(
	wallet: WalletInterface,
	read: DiscoveryDeps["advertisements"],
	ownHost: string,
): Promise<Advertisement> {
	const { publicKey: identityKey } = await wallet.getPublicKey({
		identityKey: true,
	});
	const listed = await read(identityKey);
	const toSpend = await walletAdvertisements(wallet, identityKey);
	const spendable = new Set(
		toSpend.map((token) => outpointOf(token.txid, token.outputIndex)),
	);
	if (
		listed.some(
			(token) =>
				token.host !== ownHost &&
				!spendable.has(outpointOf(token.txid, token.outputIndex)),
		)
	) {
		throw new DiscoveryError(
			"An older advertisement must be revoked from the wallet that created it before you can update discovery.",
		);
	}
	const pushdrop = new PushDrop(wallet);
	const script = await pushdrop.lock(
		[Utils.toArray(identityKey, "hex"), Utils.toArray(ownHost, "utf8")],
		[...ADVERTISEMENT_PROTOCOL],
		"1",
		"anyone",
		true,
	);
	let inputBEEF: number[] | undefined;
	if (toSpend.length > 0) {
		const merged = Beef.fromBinary(toSpend[0].beef);
		for (const t of toSpend.slice(1)) merged.mergeBeef(t.beef);
		inputBEEF = merged.toBinary();
	}
	const created = await wallet.createAction({
		description: "Anoint host for overlay routing",
		...(inputBEEF !== undefined && {
			inputBEEF,
			inputs: toSpend.map((t) => ({
				outpoint: outpointOf(t.txid, t.outputIndex),
				unlockingScriptLength: 73,
				inputDescription: `Revoking advertisement for ${t.host}`,
			})),
		}),
		outputs: [
			{
				basket: ADVERTISEMENT_BASKET,
				lockingScript: script.toHex(),
				satoshis: 1,
				outputDescription: "Overlay advertisement output",
			},
		],
		options: { randomizeOutputs: false, acceptDelayedBroadcast: false },
	});
	let atomic = created.tx;
	let sent = created.sendWithResults;
	if (created.signableTransaction) {
		const partial = Transaction.fromAtomicBEEF(created.signableTransaction.tx);
		const spends: Record<number, { unlockingScript: string }> = {};
		for (const [i, t] of toSpend.entries()) {
			const sourceSatoshis = t.transaction.outputs[t.outputIndex].satoshis;
			if (sourceSatoshis === undefined)
				throw new Error("Advertisement output has no amount");
			const unlocking = await pushdrop
				.unlock(
					[...ADVERTISEMENT_PROTOCOL],
					"1",
					"anyone",
					"all",
					false,
					sourceSatoshis,
					t.lockingScript,
				)
				.sign(partial, i);
			spends[i] = { unlockingScript: unlocking.toHex() };
		}
		const signed = await wallet.signAction({
			reference: created.signableTransaction.reference,
			spends,
			options: { acceptDelayedBroadcast: false },
		});
		atomic = signed.tx;
		sent = signed.sendWithResults;
	}
	if (!atomic)
		throw new Error("The wallet returned no advertisement transaction");
	const failed = sent?.find((r) => r.status === "failed");
	if (failed) {
		throw new Error(`The network refused advertisement ${failed.txid}`);
	}
	return advertisementOf(Transaction.fromAtomicBEEF(atomic));
}

/** Own-box advertisements in the wallet's basket that the overlay doesn't list. */
async function unlistedAdvertisements(
	wallet: WalletInterface,
	resolver: LookupResolver,
	ownHost: string,
): Promise<Advertisement[]> {
	const { publicKey: identityKey } = await wallet.getPublicKey({
		identityKey: true,
	});
	const [listed, local] = await Promise.all([
		readMessageboxAdvertisements(resolver, identityKey),
		walletAdvertisements(wallet, identityKey),
	]);
	// A retry can publish the same transaction. Replacing an older box
	// requires a new transaction that spends the old outputs.
	if ([...listed, ...local].some((token) => token.host !== ownHost)) return [];
	const listedOutpoints = new Set(
		listed.map((token) => outpointOf(token.txid, token.outputIndex)),
	);
	return local
		.filter(
			(token) =>
				!listedOutpoints.has(outpointOf(token.txid, token.outputIndex)),
		)
		.map((token) => advertisementOf(token.transaction));
}

/** Offers a transaction to the topic's hosts, keeping each host's answer. */
async function submitAdvertisement(
	transaction: Transaction,
	resolver: LookupResolver,
	networkPreset: "mainnet" | "testnet",
): Promise<SubmitResult> {
	const hosts: HostAnswer[] = [];
	const inner = new HTTPSOverlayBroadcastFacilitator();
	const facilitator: OverlayBroadcastFacilitator = {
		send: async (host, tagged) => {
			try {
				const steak = await inner.send(host, tagged);
				hosts.push({ host, steak });
				return steak;
			} catch (error) {
				hosts.push({
					host,
					error: error instanceof Error ? error.message : String(error),
				});
				throw error;
			}
		},
	};
	const result = await new TopicBroadcaster([DISCOVERY_TOPIC], {
		networkPreset,
		resolver,
		facilitator,
	}).broadcast(transaction);
	if (result.status === "success") return { admitted: true };
	return {
		admitted: false,
		code: result.code,
		description: result.description,
		hosts,
	};
}

/** Live deps for one account on its own box (its primary handle's messagebox). */
export function liveDiscoveryDeps(
	wallet: WalletInterface,
	chain: Chain,
	ownHost: string,
): DiscoveryDeps {
	const networkPreset = networkPresetOf(chain);
	const resolver = new LookupResolver({ networkPreset });
	const advertisements = (identityKey: string) =>
		readMessageboxAdvertisements(resolver, identityKey);
	ownHost = messageboxBaseUrl(ownHost);
	return {
		ownHost,
		advertisements,
		client: {
			revokeHostAdvertisement: (token) =>
				messageBoxClientFor(wallet, chain, ownHost).revokeHostAdvertisement(
					token,
				),
		},
		unlistedAdvertisements: () =>
			unlistedAdvertisements(wallet, resolver, ownHost),
		createAdvertisement: () =>
			createAdvertisement(wallet, advertisements, ownHost),
		submit: (transaction) =>
			submitAdvertisement(transaction, resolver, networkPreset),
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
