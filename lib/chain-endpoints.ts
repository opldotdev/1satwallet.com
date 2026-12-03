import { ONESAT_MAINNET_URL, ONESAT_TESTNET_URL } from "@1sat/types";

export type Chain = "main" | "test";

/**
 * Every host the wallet talks to, per chain. Matches Yours (1color branch)
 * `endpointsOf` / `colorOverlayDefaultOf` / `handleRegistrationUrlOf` /
 * `TESTNET_FAUCET_URL` and iOS `ChainEndpoints.for(_:)`.
 *
 * No messagebox is listed: the account's messageboxes come from resolving the
 * handles it holds (BRC-169), never from a per-chain table
 * (`accountMessageboxes` in `lib/wallet/handles.ts`).
 */
export interface ChainEndpoints {
	/** 1Sat API: overlay, BEEF, OrdFS, owner sync, OpNS. */
	services: string;
	/** Remote wallet storage, the wallet's one active store. */
	storage: string;
	/** The handle site a person can register a handle on, linked from Receive. */
	handleRegistration: string;
	/**
	 * The domain a handle registered on this chain lives at. iOS
	 * `HandleRegistration.handleDomain(for:)`.
	 */
	handleDomain: string;
	/** 1Color (BRC-207) token overlay. None runs on mainnet yet. */
	colorOverlay?: string;
	/** Free test coins. Mainnet has none. */
	faucet?: string;
}

const ENDPOINTS: Record<Chain, ChainEndpoints> = {
	main: {
		services: ONESAT_MAINNET_URL,
		storage: "https://wallet.1sat.app",
		handleRegistration: "https://accounts.1sat.app",
		handleDomain: "1sat.app",
	},
	test: {
		services: ONESAT_TESTNET_URL,
		storage: "https://testnet.wallet.1sat.app",
		handleRegistration: "https://accounts.testnet.1sat.app/",
		handleDomain: "testnet.1sat.app",
		colorOverlay: "https://testnet.openex.dev",
		faucet: "https://faucet.bananablocks.com",
	},
};

export const endpointsOf = (chain: Chain): ChainEndpoints => ENDPOINTS[chain];

/** 1Color needs a color overlay; only chains that have one offer it. */
export const isOneColorAvailable = (chain: Chain): boolean =>
	endpointsOf(chain).colorOverlay !== undefined;
