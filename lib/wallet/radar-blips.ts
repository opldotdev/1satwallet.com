import type { Bsv21Balance, WalletOutput } from "@1sat/actions";
import type { LockedCoin } from "@/lib/wallet/lock-actions";
import { getName, getOriginOutpoint } from "@/lib/wallet/wallet-output-utils";

/**
 * The wallet home radar: each asset is a blip.
 *
 * - Angle: one quarter per kind, clockwise from north: coins, tokens,
 *   ordinals, locks. Within its quarter a blip's angle is a stable hash of
 *   its id, so it stays put between renders.
 * - Color: the kind's theme color (set in CSS by `data-kind`).
 * - Size: value on a log scale, so dust stays visible and whales don't
 *   swamp the rest. USD where there is a rate, else sats; tokens have no
 *   price here, so they are sized against each other by amount.
 * - Distance from the bullseye: how soon it matters. Coins sit in close.
 *   Ordinals and tokens go out by age, newest nearest (the wallet lists
 *   outputs in the order it recorded them; a token with pending activity
 *   counts as newest). Locks go out by blocks until they open; an open lock
 *   sits in close.
 */

export type RadarKind = "coins" | "tokens" | "ordinals" | "locks";

export const RADAR_KINDS: readonly RadarKind[] = [
	"coins",
	"tokens",
	"ordinals",
	"locks",
];

export const RADAR_KIND_LABEL: Record<RadarKind, string> = {
	coins: "BSV",
	tokens: "Token",
	ordinals: "Ordinal",
	locks: "Lock",
};

export interface RadarBlip {
	id: string;
	kind: RadarKind;
	name: string;
	/** Value text for the label; null when privacy mode hides it. */
	value: string | null;
	/** Degrees clockwise from north, 0 to 360. */
	angle: number;
	/** 0 (bullseye) to 1 (outer ring). */
	distance: number;
	/** Diameter as a share of the radar's width. */
	size: number;
	/** Position as a share of the radar's width and height, 0 to 1. */
	x: number;
	y: number;
}

export interface RadarInput {
	balanceSats: number | null;
	exchangeRate: number | null;
	ordinals: WalletOutput[];
	tokens: Bsv21Balance[];
	locks: LockedCoin[];
	currentHeight: number | null;
	privacyMode: boolean;
}

/** Most blips drawn per kind: enough to read the wallet, few enough to tab through. */
export const RADAR_LIMITS: Record<RadarKind, number> = {
	coins: 1,
	tokens: 12,
	ordinals: 16,
	locks: 8,
};

const SATS_PER_BSV = 100_000_000;
const NEAR = 0.2;
const FAR = 0.88;
const MIN_SIZE = 0.022;
const MAX_SIZE = 0.06;
/** A year of blocks: a lock this far out or more sits on the edge. */
const FAR_LOCK_BLOCKS = 52_560;

function clamp(n: number, lo: number, hi: number) {
	return Math.min(hi, Math.max(lo, n));
}

/** FNV-1a, 0 to 1. Stable across renders and sessions. */
export function stableUnit(id: string): number {
	let h = 0x811c9dc5;
	for (let i = 0; i < id.length; i++) {
		h ^= id.charCodeAt(i);
		h = Math.imul(h, 0x01000193);
	}
	return (h >>> 0) / 0x1_0000_0000;
}

/** Angle in the kind's quarter, kept 12° off its edges. */
export function sectorAngle(kind: RadarKind, id: string): number {
	const start = RADAR_KINDS.indexOf(kind) * 90;
	return start + 12 + stableUnit(id) * 66;
}

/** Diameter from USD (or BSV when there is no rate) on a log scale. */
export function sizeForSats(sats: number, rate: number | null): number {
	if (rate !== null && rate > 0) {
		const usd = (sats / SATS_PER_BSV) * rate;
		// $0 → min, $100k → max.
		return (
			MIN_SIZE + (MAX_SIZE - MIN_SIZE) * clamp(Math.log10(1 + usd) / 5, 0, 1)
		);
	}
	// 1k sats → min, 100 BSV → max.
	return (
		MIN_SIZE +
		(MAX_SIZE - MIN_SIZE) * clamp((Math.log10(1 + sats) - 3) / 7, 0, 1)
	);
}

/** Spread `rank` of `count` from near to far. */
function rankDistance(rank: number, count: number, near = NEAR + 0.08) {
	if (count <= 1) return near;
	return near + (FAR - near) * (rank / (count - 1));
}

function tokenAmount(token: Bsv21Balance): number {
	const raw = Number(token.amt);
	if (!Number.isFinite(raw) || raw <= 0) return 0;
	return raw / 10 ** (token.dec || 0);
}

function formatTokenAmount(amount: number): string {
	return amount.toLocaleString("en-US", { maximumFractionDigits: 4 });
}

function formatBsv(sats: number): string {
	return `${(sats / SATS_PER_BSV).toLocaleString("en-US", { maximumFractionDigits: 8 })} BSV`;
}

function formatSatsValue(sats: number, rate: number | null): string {
	const bsv = formatBsv(sats);
	if (rate === null || rate <= 0) return bsv;
	const usd = (sats / SATS_PER_BSV) * rate;
	return `${bsv} · $${usd.toLocaleString("en-US", { minimumFractionDigits: 2, maximumFractionDigits: 2 })}`;
}

function place(
	blip: Omit<RadarBlip, "x" | "y" | "angle"> & { angle?: number },
): RadarBlip {
	const angle = blip.angle ?? sectorAngle(blip.kind, blip.id);
	const rad = (angle * Math.PI) / 180;
	// The outer ring is at 46% of the width from the center.
	const reach = 0.46 * blip.distance;
	return {
		...blip,
		angle,
		x: 0.5 + Math.sin(rad) * reach,
		y: 0.5 - Math.cos(rad) * reach,
	};
}

export function buildRadarBlips(input: RadarInput): RadarBlip[] {
	const { exchangeRate: rate, privacyMode } = input;
	const hide = (text: string) => (privacyMode ? null : text);
	const blips: RadarBlip[] = [];

	if (input.balanceSats && input.balanceSats > 0) {
		blips.push(
			place({
				id: "coins",
				kind: "coins",
				name: "Spendable balance",
				value: hide(formatSatsValue(input.balanceSats, rate)),
				distance: NEAR,
				size: sizeForSats(input.balanceSats, rate),
			}),
		);
	}

	// Tokens: pending activity first, then in the wallet's order, newest last.
	const tokens = input.tokens
		.map((token, index) => ({ token, index, amount: tokenAmount(token) }))
		.filter((t) => t.amount > 0)
		.sort((a, b) => {
			const pa = a.token.all.pending > 0n ? 1 : 0;
			const pb = b.token.all.pending > 0n ? 1 : 0;
			return pb - pa || b.index - a.index;
		})
		.slice(0, RADAR_LIMITS.tokens);
	const logs = tokens.map((t) => Math.log10(1 + t.amount));
	const lo = Math.min(...logs);
	const hi = Math.max(...logs);
	tokens.forEach((t, rank) => {
		const share = hi > lo ? (logs[rank] - lo) / (hi - lo) : 0.5;
		const label = t.token.sym || t.token.id;
		blips.push(
			place({
				id: `token:${t.token.id}`,
				kind: "tokens",
				name: label,
				value: hide(`${formatTokenAmount(t.amount)} ${label}`),
				distance: rankDistance(rank, tokens.length),
				size: MIN_SIZE + (MAX_SIZE - MIN_SIZE) * 0.8 * share,
			}),
		);
	});

	// Ordinals: the wallet lists the oldest first, so the newest are last.
	const ordinals = input.ordinals.slice(-RADAR_LIMITS.ordinals).reverse();
	ordinals.forEach((output, rank) => {
		const id = getOriginOutpoint(output);
		blips.push(
			place({
				id: `ordinal:${output.outpoint}`,
				kind: "ordinals",
				name: getName(output) ?? "Ordinal",
				value: hide(`${output.satoshis} sat · ${id.slice(0, 8)}…`),
				distance: rankDistance(rank, ordinals.length),
				size: sizeForSats(output.satoshis, rate),
			}),
		);
	});

	// Locks: soonest to open nearest.
	const height = input.currentHeight;
	const locks = input.locks
		.map((lock) => ({
			lock,
			left:
				lock.spendable || height === null
					? 0
					: Math.max(0, lock.until - height),
		}))
		.sort((a, b) => a.left - b.left)
		.slice(0, RADAR_LIMITS.locks);
	for (const { lock, left } of locks) {
		const share = clamp(
			Math.log10(1 + left) / Math.log10(1 + FAR_LOCK_BLOCKS),
			0,
			1,
		);
		const when =
			left === 0 ? "open now" : `${left.toLocaleString("en-US")} blocks left`;
		blips.push(
			place({
				id: `lock:${lock.outpoint}`,
				kind: "locks",
				name: `Locked until ${lock.until.toLocaleString("en-US")}`,
				value: hide(`${formatBsv(lock.satoshis)} · ${when}`),
				distance: NEAR + 0.08 + (FAR - NEAR - 0.08) * share,
				size: sizeForSats(lock.satoshis, rate),
			}),
		);
	}

	return blips;
}

/** Seconds into the sweep when it passes `angle`; the sweep starts at north. */
export function sweepDelay(angle: number, periodSeconds: number): number {
	// A negative delay starts the blip's flash cycle mid-way, so it lights
	// exactly when the sweep reaches it.
	return -periodSeconds * (1 - angle / 360);
}
