"use client";

import { skipToken, useQuery } from "@tanstack/react-query";
import { type CSSProperties, useMemo, useState } from "react";
import { PRIVACY_MODE_KEY } from "@/lib/constants";
import type { LockedCoin } from "@/lib/wallet/lock-actions";
import {
	buildRadarBlips,
	RADAR_KIND_LABEL,
	type RadarBlip,
	sweepDelay,
} from "@/lib/wallet/radar-blips";
import { useSettingsStorage } from "@/lib/wallet-storage";
import { useWalletToolbox } from "@/providers/wallet-toolbox-provider";
import styles from "./wallet-radar.module.css";

/** One turn of the sweep, in seconds. Kept in step with the CSS. */
export const SWEEP_SECONDS = 6;

const RINGS = [0.14, 0.24, 0.34, 0.44];

/**
 * The wallet home radar: a live picture of the wallet's assets, drawn from
 * data the page already holds (no fetching of its own). See
 * `lib/wallet/radar-blips.ts` for what angle, color, size and distance mean.
 */
export function WalletRadar() {
	const {
		balance,
		bsv20Tokens,
		bsv21Tokens,
		chain,
		exchangeRate,
		identityKey,
		ordinals,
	} = useWalletToolbox();
	const [privacyMode] = useSettingsStorage<boolean>(PRIVACY_MODE_KEY, false);
	// Reads the Locks section's cached query; never fetches by itself.
	const { data: locks } = useQuery<{
		currentHeight: number;
		coins: LockedCoin[];
	}>({
		queryKey: ["wallet-locks", chain, identityKey],
		queryFn: skipToken,
	});
	const blips = useMemo(
		() =>
			buildRadarBlips({
				balanceSats: balance?.total ?? null,
				exchangeRate,
				ordinals,
				tokens: [...bsv21Tokens, ...bsv20Tokens],
				locks: locks?.coins ?? [],
				currentHeight: locks?.currentHeight ?? null,
				privacyMode,
			}),
		[
			balance,
			exchangeRate,
			ordinals,
			bsv21Tokens,
			bsv20Tokens,
			locks,
			privacyMode,
		],
	);
	return <RadarScope blips={blips} />;
}

/** The drawing: rings, sweep and blips. Holds only which blip is labelled. */
export function RadarScope({ blips }: { blips: RadarBlip[] }) {
	const [active, setActive] = useState<string | null>(null);
	const shown = blips.find((b) => b.id === active) ?? null;

	return (
		<div className={styles.radar} data-slot="wallet-radar">
			<svg
				aria-hidden="true"
				className={styles.scope}
				focusable="false"
				viewBox="0 0 100 100"
			>
				<circle className={styles.edge} cx="50" cy="50" r="46" />
				{RINGS.map((r) => (
					<circle className={styles.ring} cx="50" cy="50" key={r} r={r * 100} />
				))}
				<path
					className={styles.tick}
					d="M50 1.5v5M50 93.5v5M1.5 50h5M93.5 50h5"
				/>
				<circle className={styles.center} cx="50" cy="50" r="2.2" />
			</svg>
			<div aria-hidden="true" className={styles.sweep} />
			<div aria-hidden="true" className={styles.ping} />
			{blips.length > 0 && (
				<ul aria-label="Wallet assets" className={styles.blips}>
					{blips.map((blip) => (
						<Blip
							blip={blip}
							key={blip.id}
							onHide={() => setActive((id) => (id === blip.id ? null : id))}
							onShow={() => setActive(blip.id)}
						/>
					))}
				</ul>
			)}
			{shown && <BlipLabel blip={shown} />}
		</div>
	);
}

function blipText(blip: RadarBlip): string {
	const kind = RADAR_KIND_LABEL[blip.kind];
	return blip.value
		? `${kind}: ${blip.name}, ${blip.value}`
		: `${kind}: ${blip.name}`;
}

function Blip({
	blip,
	onShow,
	onHide,
}: {
	blip: RadarBlip;
	onShow: () => void;
	onHide: () => void;
}) {
	const style = {
		left: `${blip.x * 100}%`,
		top: `${blip.y * 100}%`,
		width: `${blip.size * 100}%`,
		animationDelay: `${sweepDelay(blip.angle, SWEEP_SECONDS)}s`,
	} as CSSProperties;
	return (
		<li className={styles.blipItem}>
			<button
				aria-label={blipText(blip)}
				className={styles.blip}
				data-kind={blip.kind}
				onBlur={onHide}
				onClick={onShow}
				onFocus={onShow}
				onPointerEnter={onShow}
				onPointerLeave={onHide}
				style={style}
				type="button"
			/>
		</li>
	);
}

function BlipLabel({ blip }: { blip: RadarBlip }) {
	// Keep the label over the radar: pin it to the side away from the edge.
	const align = blip.x > 0.62 ? "end" : blip.x < 0.38 ? "start" : "center";
	const below = blip.y < 0.22;
	return (
		<div
			aria-hidden="true"
			className={styles.label}
			data-align={align}
			data-below={below || undefined}
			style={{ left: `${blip.x * 100}%`, top: `${blip.y * 100}%` }}
		>
			<span className={styles.labelKind} data-kind={blip.kind}>
				{RADAR_KIND_LABEL[blip.kind]}
			</span>
			<span className={styles.labelName}>{blip.name}</span>
			{blip.value && <span className={styles.labelValue}>{blip.value}</span>}
		</div>
	);
}
