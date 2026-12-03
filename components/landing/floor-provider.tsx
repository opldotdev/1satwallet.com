"use client";

import { createContext, type ReactNode, useContext } from "react";
import {
	FloorBarInline,
	type LandingFloor,
	SharedPresence,
	useLandingFloor,
} from "./shared-presence";
import { TradeRequestListener } from "./trade-request-listener";

const FloorContext = createContext<LandingFloor | null>(null);

/**
 * One floor per tab, kept across pages: the wallet signs its presence once,
 * not again on every move between home and the wallet tabs, and trade
 * requests reach it on any page.
 */
export function FloorProvider({ children }: { children: ReactNode }) {
	const floor = useLandingFloor();
	return (
		<FloorContext.Provider value={floor}>
			{children}
			<TradeRequestListener />
		</FloorContext.Provider>
	);
}

export function useFloor(): LandingFloor {
	const floor = useContext(FloorContext);
	if (!floor) throw new Error("useFloor needs a FloorProvider above it.");
	return floor;
}

/** Whether the floor bar is on screen, so the page leaves room under it. */
export function floorBarShown(floor: LandingFloor): boolean {
	const { kind } = floor.state;
	return (
		kind === "live" || kind === "joining" || kind === "error" || kind === "left"
	);
}

/**
 * The wallet tabs with the floor on them. The bar sits at the top of the
 * page instead of floating at the bottom, so it never covers a button.
 */
export function WalletFloorFrame({ children }: { children: ReactNode }) {
	const floor = useFloor();
	return (
		<div className="relative flex min-h-0 flex-1 flex-col overflow-x-clip">
			<FloorBarInline.Provider value={true}>
				<SharedPresence floor={floor} />
			</FloorBarInline.Provider>
			{/* Above the peer cursors (z-30) so a cursor never takes a click. */}
			<div className="relative z-40 flex min-h-0 flex-1 flex-col">
				{children}
			</div>
		</div>
	);
}
