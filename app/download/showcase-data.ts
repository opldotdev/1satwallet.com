// Chapters of the feature showcase on /download. Copy claims only what the
// 1Sat Wallet app ships (opldotdev/1sat-wallet-mobile). To add a screenshot,
// crop it with scripts/make-feature-crops.mjs and add a Shot below; a chapter's
// first "main" shot replaces its vignette.

export type Shot = {
	src: string;
	width: number;
	height: number;
	alt: string;
	frame: "device" | "panel";
	place: "main" | "float";
};

export type Vignette = "pay" | "market" | "agent" | "keys";

export type Chapter = {
	id: string;
	eyebrow: string;
	title: string;
	body: string;
	points: string[];
	accent: string;
	note?: { tag: "Testnet"; text: string };
	chips?: string[];
	shots: Shot[];
	vignette?: Vignette;
};

const shot = (
	name: string,
	width: number,
	height: number,
	alt: string,
	frame: Shot["frame"],
	place: Shot["place"],
): Shot => ({
	src: `/download/features/${name}.webp`,
	width,
	height,
	alt,
	frame,
	place,
});

export const coverShot = shot(
	"home-full",
	1179,
	2366,
	"1Sat Wallet home screen with Everyday, Savings and Collector account cards above the Collector account's passes",
	"device",
	"main",
);

export const chapters: Chapter[] = [
	{
		id: "passes",
		eyebrow: "Accounts and passes",
		title: "Everything you hold, in one stack.",
		body: "Accounts stack like cards. Everything an account holds sits below as passes.",
		points: [
			"Several accounts under one recovery phrase",
			"Name each account and choose its card art",
			"Collections fold into a single pass",
			"Filter by kind, content or words",
			"Search across accounts, passes and transactions",
		],
		accent: "#e0673a",
		shots: [
			shot(
				"passes-collections",
				1059,
				812,
				"Passes from the Collector account: the Night Owls and Tide Pools collections, with six and four items, above Theme Token passes",
				"panel",
				"main",
			),
			shot(
				"mac-sidebar",
				393,
				1055,
				"The same stack of account cards and passes in the Mac sidebar",
				"panel",
				"float",
			),
		],
	},
	{
		id: "pay",
		eyebrow: "Payments",
		title: "Pay anyone.",
		body: "The wallet looks up handles as you type and pays paymails, addresses and identity keys directly, resolving paymails when you confirm.",
		points: [
			"PeerPay to an identity key or a PeerPay link",
			"Receive by handle, address or PeerPay QR code",
			"Incoming PeerPay and paymail payments wait in an inbox until you accept",
			"Contacts and a QR scanner built in",
		],
		accent: "#0a84ff",
		shots: [],
		vignette: "pay",
	},
	{
		id: "identity",
		eyebrow: "Identity and handles",
		title: "A name people can pay.",
		body: "Register a free handle and publish a profile on chain. People pay the name, not a string of characters.",
		points: [
			"@name@1sat.app, free to register",
			"Profile with name, avatar, banner, website and paymail",
			"Use one of your ordinals as your avatar",
			"Bind an OpNS name, claimed at 1sat.name",
			"Send BSV and 1Color tokens to a handle. On mainnet, set up the token's overlay before sending 1Color.",
		],
		accent: "#f0bb00",
		shots: [
			shot(
				"handle-field",
				1059,
				176,
				"Handle field reading @nightowl@1sat.app",
				"panel",
				"main",
			),
			shot(
				"handle-register",
				1059,
				166,
				"Gold Register button",
				"panel",
				"float",
			),
		],
	},
	{
		id: "ordinals",
		eyebrow: "Ordinals",
		title: "Inscribe it. Sign it.",
		body: "Inscribe text, a photo or any file, signed as yours if you choose.",
		points: [
			"Photo optimizer with quality and size controls",
			"Add metadata to any inscription",
			"Sign with your identity (SIGMA)",
			"Collections with traits, rank and rarity",
			"Zoom into images and read text full screen",
		],
		accent: "#8a60da",
		shots: [
			shot(
				"inscribe-sheet",
				1179,
				2330,
				"Inscribe sheet with an optimized sunset photo, a JPEG quality slider, longest edge choices and a Sign with identity switch",
				"device",
				"main",
			),
			shot(
				"inscribe-sign",
				1059,
				248,
				"Sign with identity switch, turned on",
				"panel",
				"float",
			),
		],
	},
	{
		id: "tokens",
		eyebrow: "Tokens",
		title: "Every token is a pass.",
		body: "Each token sits in the stack with its balance on the front.",
		points: [
			"BSV-21 tokens: hold and send",
			"1Color (BRC-162): hold, receive and send to a handle. On mainnet, set up the token's overlay before sending 1Color.",
			"OpNS names as Name passes",
			"Theme Tokens with their own art",
		],
		accent: "#2f9e8f",
		chips: ["Ordinals", "Collections", "BSV-21", "1Color", "Names"],
		note: {
			tag: "Testnet",
			text: "Token creation, 1Color minting and Open Exchange swaps run on testnet accounts.",
		},
		shots: [
			shot(
				"passes-themes",
				1059,
				504,
				"Passes for three Theme Tokens, Aurora, Ember and Lagoon, with striped art",
				"panel",
				"main",
			),
		],
	},
	{
		id: "market",
		eyebrow: "Market and locks",
		title: "Buy from the market. Lock your BSV.",
		body: "Buy open-market OrdLock listings by outpoint. Separately, lock BSV until a block height you choose. It can’t be spent until then.",
		points: [
			"Buy OrdLock v2 listings",
			"Manage and delist your own listings",
			"Lock BSV until a block height",
			"See the total locked and the next unlock",
			"Unlock when a lock matures",
		],
		accent: "#fdb022",
		shots: [],
		vignette: "market",
	},
	{
		id: "agent",
		eyebrow: "Agentic control",
		title: "Meet Ordi.",
		body: "Ordi is your wallet’s own AI, quick with a payment and good with your inscriptions. Ordi does the legwork. You have the final say. Off until you turn it on, on iPhone and iPad.",
		points: [
			"“Send 5,000 sats to @dave@1sat.app” becomes a payment for you to approve",
			"Sends ordinals and tokens the same way, one approval each",
			"Finds what you’ve inscribed",
			"Writes a web page and inscribes it when you say so",
			"Runs on the AI model you pick, paid per use in BSV. No account, no sign-up. Or bring your own AI key.",
		],
		accent: "#bf5af2",
		shots: [],
		vignette: "agent",
	},
	{
		id: "apps",
		eyebrow: "BRC-100",
		title: "Works with apps.",
		body: "A BRC-100 wallet. Apps ask, you approve, and the result goes back to the app.",
		points: [
			"Payment sheet on iPhone that shows which site is asking",
			"Approve with Face ID",
			"Optional monthly allowance per app",
			"On Mac, web apps connect locally. They prompt when they need a new permission.",
			"Review and revoke connected apps any time",
		],
		accent: "#34c759",
		shots: [
			shot(
				"mac-activity",
				920,
				700,
				"Mac account page with locked BSV, ordinals, identity, account details and latest transactions",
				"panel",
				"main",
			),
		],
	},
	{
		id: "keys",
		eyebrow: "Your keys",
		title: "Your keys stay yours.",
		body: "Keys live in iCloud Keychain or on this iPhone only. You choose when you set up.",
		points: [
			"Unlock, pay and reveal your recovery phrase with Face ID or Touch ID on iPhone and iPad, or your Mac’s own unlock (Touch ID or password)",
			"Import from Yours, RelayX, Twetch, BSV Desktop and 1satwallet.com",
			"Sweep a private key without storing it",
			"Export a password-sealed backup",
			"Mainnet or testnet, chosen per account",
		],
		accent: "#8e8e93",
		shots: [],
		vignette: "keys",
	},
];
