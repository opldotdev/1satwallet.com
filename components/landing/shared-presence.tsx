"use client";

import usePresence from "@convex-dev/presence/react";
import { useMutation, useQuery } from "convex/react";
import {
	ArrowRightLeft,
	Copy,
	Hash,
	Link2,
	LogOut,
	MousePointer2,
	RefreshCw,
	Users,
} from "lucide-react";
import {
	createContext,
	type ReactNode,
	type RefObject,
	useCallback,
	useContext,
	useEffect,
	useRef,
	useState,
} from "react";
import { toast } from "sonner";
import { Button } from "@/components/ui/button";
import {
	ContextMenu,
	ContextMenuContent,
	ContextMenuItem,
	ContextMenuLabel,
	ContextMenuSeparator,
	ContextMenuTrigger,
} from "@/components/ui/context-menu";
import { Input } from "@/components/ui/input";
import {
	Sheet,
	SheetContent,
	SheetDescription,
	SheetHeader,
	SheetTitle,
} from "@/components/ui/sheet";
import {
	AlertDialogContent,
	AlertDialogDescription,
	AlertDialogFooter,
	AlertDialogHeader,
	AlertDialogTitle,
	SoundAlertDialog,
	SoundAlertDialogAction,
	SoundAlertDialogCancel,
} from "@/components/ui/sound-alert-dialog";
import {
	DialogContent,
	DialogDescription,
	DialogFooter,
	DialogHeader,
	DialogTitle,
	SoundDialog,
} from "@/components/ui/sound-dialog";
import {
	type PresenceClaim,
	useDisplayNames,
	useOwnHandle,
	useRememberPresenceClaims,
} from "@/hooks/use-display-name";
import { useSound } from "@/hooks/use-sound";
import {
	handleName,
	resolveDisplayName,
	shortIdentityKey,
} from "@/lib/display-name";
import { signP2PCommand } from "@/lib/p2p-auth";
import {
	FLOOR_CHANNEL_PARAM,
	type FloorState,
	floorChannelFromSearch,
	floorChannelLink,
	floorCountLabel,
	floorPeers,
	landingFloorState,
	normalizeFloorChannel,
	randomFloorChannel,
	readFloorChannel,
	readFloorLeft,
	readSavedExternalWallet,
	withoutFloorChannel,
	writeFloorChannel,
	writeFloorLeft,
} from "@/lib/p2p-floor";
import {
	floorChannelRoomId,
	GENERAL_FLOOR_CHANNEL,
	getWalletPresenceUserId,
	PRESENCE_ANNOUNCEMENT_REFRESH_MS,
} from "@/lib/p2p-presence";
import { publicProfileClaimFromWallet } from "@/lib/p2p-public-profile";
import { reportFailure } from "@/lib/runtime-diagnostics";
import { useWallet } from "@/providers/wallet-provider";
import { useWalletToolbox } from "@/providers/wallet-toolbox-provider";
import { api } from "../../convex/_generated/api";

interface CursorData {
	x: number;
	y: number;
}

/** A peer's signed identity, as the floor list returns it. */
interface PeerIdentity {
	userId: string;
	identityKey: string;
	label: string;
	expiresAt: number;
	profile?: { displayName?: string; avatarUrl?: string };
	/** Claimed by the wallet; shown only once it resolves to identityKey. */
	handle?: string;
}

const HEARTBEAT_INTERVAL = 10_000;
/** How long the relay may take to record a signed announcement. */
const ANNOUNCE_TIMEOUT_MS = 15_000;
/** How long the public profile lookup may take before joining without it. */
const PROFILE_TIMEOUT_MS = 5_000;
/** How long a saved external wallet gets to start reconnecting on load. */
const RESUME_GRACE_MS = 3_000;
const CURSOR_COLORS = [
	"var(--chart-1)",
	"var(--chart-2)",
	"var(--chart-3)",
	"var(--chart-4)",
	"var(--chart-5)",
];

/** The floor id of one tab's wallet, or null without a valid identity key. */
export function getPresenceUserId(
	identityKey: string | null,
	sessionId: string,
	chain: "main" | "test" = "main",
): string | null {
	const normalizedIdentityKey = identityKey?.toLowerCase();
	return normalizedIdentityKey &&
		/^(02|03)[0-9a-f]{64}$/.test(normalizedIdentityKey)
		? getWalletPresenceUserId(normalizedIdentityKey, chain, sessionId)
		: null;
}

function presenceClaim(identity: PeerIdentity): PresenceClaim {
	return {
		identityKey: identity.identityKey,
		...(identity.profile?.displayName
			? { bapName: identity.profile.displayName }
			: {}),
		...(identity.handle ? { handle: identity.handle } : {}),
	};
}

function isCursorData(value: unknown): value is CursorData {
	if (!value || typeof value !== "object") return false;
	const data = value as Partial<CursorData>;
	return Number.isFinite(data.x) && Number.isFinite(data.y);
}

function copyChannelLink(channel: string) {
	const link = floorChannelLink(window.location.origin, channel);
	void navigator.clipboard.writeText(link).then(
		() =>
			toast.success(
				channel === GENERAL_FLOOR_CHANNEL
					? "Floor link copied."
					: `Link to #${channel} copied. Anyone with it can join.`,
			),
		(error) => {
			console.warn("[p2p-floor] clipboard write failed", error);
			toast.error("Could not copy the link.");
		},
	);
}

function copyIdentityKey(identityKey: string) {
	void navigator.clipboard.writeText(identityKey).then(
		() => toast.success("Identity key copied."),
		(error) => {
			console.warn("[p2p-floor] clipboard write failed", error);
			toast.error("Could not copy the identity key.");
		},
	);
}

class FloorUnreachableError extends Error {
	constructor() {
		super(
			"The trading floor isn't responding. Check your connection and try again.",
		);
		this.name = "FloorUnreachableError";
	}
}

/** Convex queues a mutation while offline and never rejects it; this does. */
function withTimeout<T>(promise: Promise<T>, ms: number): Promise<T> {
	let timer: ReturnType<typeof setTimeout> | undefined;
	return Promise.race([
		promise,
		new Promise<never>((_, reject) => {
			timer = setTimeout(() => reject(new FloorUnreachableError()), ms);
		}),
	]).finally(() => clearTimeout(timer));
}

function shortReason(error: unknown, fallback: string): string {
	const message = error instanceof Error ? error.message.trim() : "";
	return message ? message.slice(0, 160) : fallback;
}

export interface LandingFloor {
	state: FloorState;
	userId: string | null;
	selfName: string | null;
	chain: "main" | "test";
	/** The channel this tab is in: "general" or a name the user picked. */
	channel: string;
	/** Moves this tab to a channel (and onto the floor, if it had left). */
	joinChannel: (channel: string) => void;
	leave: () => void;
	rejoin: () => void;
	retry: () => void;
}

/**
 * Who this tab is on the floor. The wallet signs a presence announcement
 * (refreshed every minute) before the tab joins; without a connected,
 * unlocked wallet nothing is announced, joined or read.
 */
export function useLandingFloor(): LandingFloor {
	const {
		chain,
		connectionStatus,
		identityKey,
		isInitialized,
		isInitializing,
		oneSatContext,
		wallet,
	} = useWalletToolbox();
	const { hasWallet, isWalletInitialized, isWalletLocked } = useWallet();
	const ownHandle = handleName(useOwnHandle()) ?? null;
	const announce = useMutation(api.presence.announce);
	const [sessionId, setSessionId] = useState<string | null>(null);
	const [left, setLeft] = useState(false);
	const [channel, setChannel] = useState(GENERAL_FLOOR_CHANNEL);
	const [attempt, setAttempt] = useState(0);
	const [announced, setAnnounced] = useState<{
		userId: string;
		roomId: string;
		wallet: unknown;
		displayName: string | null;
	} | null>(null);
	const [announceError, setAnnounceError] = useState<{
		userId: string;
		wallet: unknown;
		message: string;
	} | null>(null);
	const [savedExternal, setSavedExternal] = useState(false);
	const [resumeGrace, setResumeGrace] = useState(true);

	// react-doctor-disable-next-line react-hooks-js/set-state-in-effect -- the session id, the Leave flag and the saved wallet mode are read after hydration so server and client markup match.
	useEffect(() => {
		setSessionId(crypto.randomUUID());
		// A channel in the link opens the floor in that channel. After Leave it
		// only picks the channel: Rejoin joins it, the link alone does not.
		const linked = floorChannelFromSearch(window.location.search);
		if (linked) writeFloorChannel(linked);
		setChannel(linked ?? readFloorChannel());
		setLeft(readFloorLeft());
		setSavedExternal(readSavedExternalWallet());
		const timer = setTimeout(() => setResumeGrace(false), RESUME_GRACE_MS);
		return () => clearTimeout(timer);
	}, []);

	// Back and Forward keep the floor mounted; a channel in the address they
	// land on moves the floor there. An address without one keeps the channel.
	useEffect(() => {
		const follow = () => {
			const linked = floorChannelFromSearch(window.location.search);
			if (!linked) return;
			writeFloorChannel(linked);
			setChannel(linked);
		};
		window.addEventListener("popstate", follow);
		return () => window.removeEventListener("popstate", follow);
	}, []);

	const convexConfigured = Boolean(process.env.NEXT_PUBLIC_CONVEX_URL);
	const roomId = floorChannelRoomId(channel);
	const userId = sessionId
		? getPresenceUserId(identityKey, sessionId, chain)
		: null;
	// The announcement reads the context once, when it starts. A new context
	// object (fresh services) is the same wallet, so it must not restart the
	// announcement and ask a connected wallet to sign again.
	const contextRef = useRef(oneSatContext);
	contextRef.current = oneSatContext;
	const hasContext = Boolean(oneSatContext);
	// Likewise the handle: it loads after the page, and each announcement
	// (refreshed every minute) carries the latest without a second signature.
	const handleRef = useRef(ownHandle);
	handleRef.current = ownHandle;
	const canJoin =
		convexConfigured &&
		connectionStatus === "ready" &&
		Boolean(userId && wallet && oneSatContext) &&
		!left;

	// react-doctor-disable-next-line react-doctor/effect-needs-cleanup -- the returned cleanup clears refreshTimer and cancelled blocks late async rescheduling.
	// biome-ignore lint/correctness/useExhaustiveDependencies: attempt re-runs the announcement after Try again.
	useEffect(() => {
		const ctx = contextRef.current;
		if (!canJoin || !userId || !wallet || !ctx || !sessionId) {
			return;
		}
		let cancelled = false;
		let refreshTimer: ReturnType<typeof setTimeout> | undefined;
		let publicProfile: Awaited<ReturnType<typeof publicProfileClaimFromWallet>>;
		let profileLoaded = false;
		const publish = async () => {
			try {
				if (!profileLoaded) {
					publicProfile = await withTimeout(
						publicProfileClaimFromWallet(ctx),
						PROFILE_TIMEOUT_MS,
					).catch((error) => {
						// The floor works without a profile; the key's short form is shown.
						console.warn("[p2p-floor] public profile unavailable", error);
						return undefined;
					});
					profileLoaded = true;
				}
				const signed = await signP2PCommand(wallet, "presence.announce", {
					chain,
					sessionId,
					userId,
					roomId,
					...(publicProfile ? { publicProfile } : {}),
					...(handleRef.current ? { handle: handleRef.current } : {}),
				});
				await withTimeout(announce(signed), ANNOUNCE_TIMEOUT_MS);
				if (!cancelled) {
					setAnnounceError(null);
					setAnnounced({
						userId,
						roomId,
						wallet,
						displayName: publicProfile?.displayName ?? null,
					});
				}
			} catch (error) {
				reportFailure(
					{
						category: "action",
						code: "action.failed",
						operation: "p2p-floor.announce",
						recoverable: true,
					},
					error,
				);
				if (!cancelled) {
					setAnnounced(null);
					setAnnounceError({
						userId,
						wallet,
						message: shortReason(
							error,
							"Your wallet did not sign your presence.",
						),
					});
				}
				// A failed signature is not retried on its own: the user may have
				// declined it. Try again asks again.
				return;
			}
			if (!cancelled) {
				refreshTimer = setTimeout(publish, PRESENCE_ANNOUNCEMENT_REFRESH_MS);
			}
		};
		void publish();
		return () => {
			cancelled = true;
			if (refreshTimer) clearTimeout(refreshTimer);
		};
	}, [
		announce,
		attempt,
		canJoin,
		chain,
		hasContext,
		roomId,
		sessionId,
		userId,
		wallet,
	]);

	// Each channel is its own signed announcement: a new channel joins anew.
	const isAnnounced =
		announced?.wallet === wallet &&
		announced.userId === userId &&
		announced.roomId === roomId;
	// An error belongs to the wallet and session that hit it; a new wallet or
	// an unlock starts over at joining.
	const currentError =
		announceError?.wallet === wallet && announceError.userId === userId
			? announceError.message
			: null;
	const state = landingFloorState({
		convexConfigured,
		// Until the built-in wallet has loaded, or a saved external wallet has
		// had its moment to reconnect, it is too early to say "connect".
		resolving:
			!sessionId ||
			!isWalletInitialized ||
			(savedExternal && !isInitialized && (isInitializing || resumeGrace)),
		connectionStatus,
		// Before hydration there is no session id yet; a ready wallet is joining.
		hasIdentity: Boolean(userId && wallet && oneSatContext) || !sessionId,
		hasBuiltInWallet: hasWallet,
		isBuiltInWalletLocked: isWalletLocked,
		left,
		announce: isAnnounced
			? "ok"
			: currentError
				? { error: currentError }
				: "pending",
	});

	return {
		state,
		userId: isAnnounced ? userId : null,
		selfName:
			isAnnounced && identityKey
				? resolveDisplayName({
						identityKey,
						bapName: announced?.displayName,
						handle: ownHandle,
					})
				: null,
		chain,
		channel,
		joinChannel: (next) => {
			const name = normalizeFloorChannel(next);
			if (!name) return;
			writeFloorChannel(name);
			writeFloorLeft(false);
			setChannel(name);
			setAnnounceError(null);
			setLeft(false);
			// The address names the channel, so it can be copied or reloaded.
			const url = new URL(window.location.href);
			if (name === GENERAL_FLOOR_CHANNEL) {
				url.searchParams.delete(FLOOR_CHANNEL_PARAM);
			} else {
				url.searchParams.set(FLOOR_CHANNEL_PARAM, name);
			}
			window.history.replaceState(
				window.history.state,
				"",
				`${url.pathname}${url.search}${url.hash}`,
			);
		},
		leave: () => {
			writeFloorLeft(true);
			writeFloorChannel(GENERAL_FLOOR_CHANNEL);
			setLeft(true);
			setChannel(GENERAL_FLOOR_CHANNEL);
			setAnnounced(null);
			// Leaving drops the channel from the address too.
			const cleared = withoutFloorChannel(window.location.href);
			if (cleared) {
				window.history.replaceState(window.history.state, "", cleared);
			}
		},
		rejoin: () => {
			writeFloorLeft(false);
			setAnnounceError(null);
			setLeft(false);
		},
		retry: () => {
			setAnnounceError(null);
			setAttempt((value) => value + 1);
		},
	};
}

function PeerContextMenu({
	displayName,
	identityKey,
	onTrade,
	children,
}: {
	displayName: string;
	identityKey: string;
	onTrade: () => void;
	children: ReactNode;
}) {
	return (
		<ContextMenu>
			<ContextMenuTrigger asChild>{children}</ContextMenuTrigger>
			<ContextMenuContent className="z-[80] w-52">
				<ContextMenuLabel className="truncate">{displayName}</ContextMenuLabel>
				<ContextMenuSeparator />
				<ContextMenuItem onSelect={onTrade}>
					<ArrowRightLeft />
					Request trade
				</ContextMenuItem>
				<ContextMenuItem onSelect={() => copyIdentityKey(identityKey)}>
					<Copy />
					Copy identity key
				</ContextMenuItem>
			</ContextMenuContent>
		</ContextMenu>
	);
}

/**
 * True where the floor bar sits in the page's flow instead of floating over
 * the bottom of the screen: on the wallet tabs a floating bar would cover
 * their buttons.
 */
export const FloorBarInline = createContext(false);

function FloorBar({ children }: { children: ReactNode }) {
	const inline = useContext(FloorBarInline);
	return (
		<div
			className={
				inline
					? "mx-auto flex w-full max-w-[1320px] justify-center px-4 pt-4 md:px-6 xl:px-8"
					: "fixed inset-x-0 bottom-0 z-40 flex justify-center px-3 pb-[max(--spacing(3),env(safe-area-inset-bottom))] pointer-events-none"
			}
			data-testid="floor-bar"
		>
			<div
				className="flex w-full max-w-xl items-center gap-2 rounded-2xl border border-primary/20 bg-background/90 p-2 pl-4 shadow-lg backdrop-blur-md pointer-events-auto"
				role="status"
			>
				{children}
			</div>
		</div>
	);
}

type FloorEntry = {
	userId: string;
	online: boolean;
	data?: unknown;
	identity?: PeerIdentity | null;
};

/** A peer's arrow. The only part of a cursor drawn above the page: it carries nothing the
 * peer chose, so it can't lay their words or picture over the wallet's own screens. */
function PeerCursorArrow({ hidden = false }: { hidden?: boolean }) {
	return (
		<MousePointer2
			className={`size-6 -rotate-12 drop-shadow-lg${hidden ? " invisible" : ""}`}
			fill="currentColor"
			strokeWidth={1}
		/>
	);
}

/** A peer's cursor with its name tag, in the click layer under the page content. The arrow
 * here keeps its place but is not drawn; the top layer draws it. */
function PeerCursorArt({
	color,
	name,
	avatarUrl,
}: {
	color: string;
	name: string;
	avatarUrl: string | undefined;
}) {
	return (
		<div className="relative">
			<PeerCursorArrow hidden />
			{/* Every cursor color is a light or mid tone, so the
			    label text is near-black for contrast. */}
			<div
				className="absolute top-6 left-6 inline-flex w-max max-w-48 items-center gap-1.5 rounded-full py-1 pr-2.5 pl-1 text-xs font-semibold leading-4 text-zinc-950 shadow-lg ring-1 ring-black/20"
				style={{ backgroundColor: color }}
			>
				{avatarUrl ? (
					<img
						alt=""
						className="size-4 shrink-0 rounded-full bg-black/10 object-cover"
						src={avatarUrl}
					/>
				) : (
					<span className="size-1" />
				)}
				<span className="min-w-0 truncate">{name}</span>
			</div>
		</div>
	);
}

/**
 * Pick the floor's channel. General is everyone on the network; a named
 * channel shows you only to people who join it by name or link.
 */
function ChannelDialog({
	open,
	onOpenChange,
	channel,
	onJoin,
	returnFocusTo,
}: {
	open: boolean;
	onOpenChange: (open: boolean) => void;
	channel: string;
	onJoin: (channel: string) => void;
	returnFocusTo: RefObject<HTMLButtonElement | null>;
}) {
	const [draft, setDraft] = useState("");
	const name = draft ? normalizeFloorChannel(draft) : null;
	const invalid = draft.length > 0 && !name;
	const join = (next: string) => {
		onJoin(next);
		setDraft("");
		onOpenChange(false);
	};
	return (
		<SoundDialog onOpenChange={onOpenChange} open={open}>
			<DialogContent
				className="sm:max-w-md"
				onCloseAutoFocus={(event) => {
					// The Channel button opens this without being its trigger.
					event.preventDefault();
					returnFocusTo.current?.focus();
				}}
			>
				<DialogHeader>
					<DialogTitle>Floor channel</DialogTitle>
					<DialogDescription>
						You're in <span className="font-mono">#{channel}</span>. General
						shows you to every wallet on your network. A named channel shows you
						only to people who join it, so pick a name that's hard to guess and
						share its link.
					</DialogDescription>
				</DialogHeader>
				<form
					className="flex flex-col gap-2"
					onSubmit={(event) => {
						event.preventDefault();
						if (name && name !== channel) join(name);
					}}
				>
					<label className="text-sm font-medium" htmlFor="floor-channel">
						Channel name
					</label>
					<div className="flex gap-2">
						<Input
							aria-describedby="floor-channel-hint"
							aria-invalid={invalid}
							autoComplete="off"
							id="floor-channel"
							maxLength={40}
							onChange={(event) => setDraft(event.target.value)}
							placeholder="e.g. room-7f3a9c"
							spellCheck={false}
							value={draft}
						/>
						<Button
							onClick={() => setDraft(randomFloorChannel())}
							type="button"
							variant="secondary"
						>
							Random
						</Button>
					</div>
					<p
						className={
							invalid
								? "text-xs text-destructive"
								: "text-xs text-muted-foreground"
						}
						id="floor-channel-hint"
					>
						3 to 32 letters, numbers and hyphens.
					</p>
					<DialogFooter className="mt-2 gap-2 sm:justify-between">
						<div className="flex gap-2">
							<Button
								onClick={() => copyChannelLink(channel)}
								type="button"
								variant="ghost"
							>
								<Link2 className="size-4" data-icon="inline-start" />
								Copy link
							</Button>
							{channel !== GENERAL_FLOOR_CHANNEL ? (
								<Button
									onClick={() => join(GENERAL_FLOOR_CHANNEL)}
									type="button"
									variant="ghost"
								>
									Back to general
								</Button>
							) : null}
						</div>
						<Button disabled={!name || name === channel} type="submit">
							Join channel
						</Button>
					</DialogFooter>
				</form>
			</DialogContent>
		</SoundDialog>
	);
}

function LiveFloor({
	userId,
	selfName,
	chain,
	channel,
	onJoinChannel,
	onLeave,
}: {
	userId: string;
	selfName: string;
	chain: "main" | "test";
	channel: string;
	onJoinChannel: (channel: string) => void;
	onLeave: () => void;
}) {
	const roomId = floorChannelRoomId(channel);
	const containerRef = useRef<HTMLDivElement>(null);
	const lastUpdateRef = useRef(0);
	const updateInFlightRef = useRef(false);
	// The hook keeps this tab on the floor (heartbeats); the floor query reads
	// who else is on it, for this wallet only.
	usePresence(api.presence, roomId, userId, HEARTBEAT_INTERVAL);
	const floorEntries = useQuery(api.presence.floor, { userId, roomId }) as
		| FloorEntry[]
		| undefined;
	const updateCursor = useMutation(api.presence.updateCursor);
	const sendRequest = useMutation(api.p2p.sendRequest);
	const { play } = useSound();
	const { wallet, identityKey } = useWalletToolbox();
	const [peersOpen, setPeersOpen] = useState(false);
	const [channelOpen, setChannelOpen] = useState(false);
	const channelButtonRef = useRef<HTMLButtonElement>(null);
	const [confirming, setConfirming] = useState<PeerIdentity | null>(null);
	const [requesting, setRequesting] = useState(false);

	const handlePointerMove = useCallback(
		(event: PointerEvent) => {
			const now = Date.now();
			if (now - lastUpdateRef.current < 66 || updateInFlightRef.current) return;
			lastUpdateRef.current = now;

			const rect = containerRef.current?.getBoundingClientRect();
			if (!rect?.width || !rect.height) return;

			const x = Math.max(
				0,
				Math.min(100, ((event.clientX - rect.left) / rect.width) * 100),
			);
			const y = Math.max(
				0,
				Math.min(100, ((event.clientY - rect.top) / rect.height) * 100),
			);

			updateInFlightRef.current = true;
			void updateCursor({ roomId, userId, data: { x, y } })
				.catch((error) => {
					// Cursors are decoration; a dropped move is logged, not shown.
					console.warn("[p2p-floor] cursor update failed", error);
				})
				.finally(() => {
					updateInFlightRef.current = false;
				});
		},
		[roomId, updateCursor, userId],
	);

	useEffect(() => {
		if (
			!window.matchMedia("(pointer: fine) and (min-width: 768px)").matches ||
			window.matchMedia("(prefers-reduced-motion: reduce)").matches
		) {
			return;
		}
		window.addEventListener("pointermove", handlePointerMove);
		return () => window.removeEventListener("pointermove", handlePointerMove);
	}, [handlePointerMove]);

	const peers = identityKey
		? floorPeers(floorEntries, { userId, identityKey, chain })
		: [];
	const claims = peers.map((peer) => presenceClaim(peer.identity));
	useRememberPresenceClaims(claims);
	const names = useDisplayNames(
		claims.map((claim) => claim.identityKey),
		claims,
	);
	const peerName = (identity: PeerIdentity) =>
		names.get(identity.identityKey.toLowerCase()) ??
		shortIdentityKey(identity.identityKey);

	const sendTradeRequest = async (peer: PeerIdentity) => {
		if (!wallet || requesting) return;
		setRequesting(true);
		play("click");
		try {
			const signed = await signP2PCommand(wallet, "request.create", {
				requestId: crypto.randomUUID(),
				toIdentity: peer.identityKey,
			});
			await sendRequest(signed);
			setConfirming(null);
			setPeersOpen(false);
		} catch (error) {
			reportFailure(
				{
					category: "action",
					code: "action.failed",
					operation: "p2p-floor.request",
					recoverable: true,
				},
				error,
			);
			toast.error(
				`The trade request was not sent. ${shortReason(error, "Try again.")}`,
			);
		} finally {
			setRequesting(false);
		}
	};

	const askToTrade = (peer: PeerIdentity) => {
		play("click");
		setConfirming(peer);
	};

	const cursors = peers.map((peer, index) => {
		const data = isCursorData(peer.data) ? peer.data : { x: 50, y: 50 };
		return {
			peer,
			name: peerName(peer.identity),
			color: CURSOR_COLORS[index % CURSOR_COLORS.length],
			avatarUrl: peer.identity.profile?.avatarUrl,
			left: `${Math.max(0, Math.min(100, data.x))}%`,
			top: `${Math.max(0, Math.min(100, data.y))}%`,
		};
	});

	return (
		<>
			{/* Two layers at the same place. The arrows sit above every page layer (z-45, over
			    the wallet content and hero buttons at z-40), so a peer's cursor is never hidden
			    under text or a control; they stay below dialogs and sheets (z-50) and take no
			    clicks. Only the plain arrow goes up there: a peer's name and photo are theirs to
			    choose, so they stay with the click target below page content (z-30, above the
			    logo and tagline at z-20), where they can't be laid over the wallet's screens. */}
			<div
				ref={containerRef}
				className="absolute inset-0 z-30 overflow-hidden pointer-events-none"
			>
				{cursors.map(({ peer, name, color, left, top, avatarUrl }) => (
					<PeerContextMenu
						displayName={name}
						identityKey={peer.identity.identityKey}
						key={peer.userId}
						onTrade={() => askToTrade(peer.identity)}
					>
						<button
							aria-label={`Request a trade with ${name}`}
							className="absolute hidden border-none bg-transparent p-0 pointer-events-auto md:block motion-safe:transition-[left,top] motion-safe:duration-100 motion-safe:ease-out [@media(pointer:coarse)]:hidden"
							onClick={() => askToTrade(peer.identity)}
							style={{ left, top, transform: "translate(-2px, -2px)" }}
							title="Wallet signature verified"
							type="button"
						>
							<PeerCursorArt avatarUrl={avatarUrl} color={color} name={name} />
						</button>
					</PeerContextMenu>
				))}
			</div>
			<div
				aria-hidden="true"
				className="absolute inset-0 z-[45] overflow-hidden pointer-events-none"
				data-testid="peer-cursor-art"
			>
				{cursors.map(({ peer, color, left, top }) => (
					<div
						className="absolute hidden md:block motion-safe:transition-[left,top] motion-safe:duration-100 motion-safe:ease-out [@media(pointer:coarse)]:hidden"
						key={peer.userId}
						style={{ color, left, top, transform: "translate(-2px, -2px)" }}
					>
						<PeerCursorArrow />
					</div>
				))}
			</div>

			<FloorBar>
				<span className="relative flex size-2 shrink-0">
					<span className="absolute inline-flex size-full rounded-full bg-chart-4 opacity-60 motion-safe:animate-ping" />
					<span className="relative inline-flex size-2 rounded-full bg-chart-4" />
				</span>
				<div className="min-w-0 flex-1 text-left">
					<p className="truncate text-sm font-medium">
						<span className="font-mono">#{channel}</span> ·{" "}
						{floorCountLabel(peers.length)}
					</p>
					<p className="truncate text-xs text-muted-foreground">
						You're visible as <span className="font-mono">{selfName}</span>
					</p>
				</div>
				<Button
					aria-label="Change channel"
					ref={channelButtonRef}
					className="max-md:min-w-11 shrink-0"
					onClick={() => setChannelOpen(true)}
					size="sm"
					variant="ghost"
				>
					<Hash className="size-4" />
					<span className="hidden sm:inline">Channel</span>
				</Button>
				<Button
					className="shrink-0"
					onClick={() => setPeersOpen(true)}
					size="sm"
					variant="secondary"
				>
					<Users className="size-4" data-icon="inline-start" />
					Peers
				</Button>
				<Button
					aria-label="Leave the floor"
					className="max-md:min-w-11 shrink-0"
					onClick={onLeave}
					size="sm"
					variant="ghost"
				>
					<LogOut className="size-4" />
					<span className="hidden sm:inline">Leave</span>
				</Button>
			</FloorBar>

			<Sheet onOpenChange={setPeersOpen} open={peersOpen}>
				<SheetContent
					className="max-h-[80dvh] rounded-t-2xl sm:mx-auto sm:max-w-xl"
					side="bottom"
				>
					<SheetHeader>
						<SheetTitle>On the floor</SheetTitle>
						<SheetDescription>
							Everyone in <span className="font-mono">#{channel}</span> signed
							in with a wallet on the same network as you. Pick someone to ask
							for a trade.
						</SheetDescription>
					</SheetHeader>
					<ul className="min-h-0 flex-1 overflow-y-auto px-2 pb-4">
						{peers.length === 0 ? (
							<li className="px-2 py-6 text-center text-sm text-muted-foreground">
								No one else is here right now. Keep this page open and you'll
								hear a sound when someone asks you to trade.
							</li>
						) : (
							peers.map((peer) => {
								const name = peerName(peer.identity);
								const avatarUrl = peer.identity.profile?.avatarUrl;
								return (
									<li
										className="flex min-h-14 items-center gap-3 rounded-lg px-2"
										key={peer.userId}
									>
										{avatarUrl ? (
											<img
												alt=""
												className="size-8 shrink-0 rounded-full object-cover"
												src={avatarUrl}
											/>
										) : (
											<span className="flex size-8 shrink-0 items-center justify-center rounded-full bg-primary/10 text-primary">
												<Users className="size-4" />
											</span>
										)}
										<div className="min-w-0 flex-1">
											<p className="truncate text-sm font-medium">{name}</p>
											<p className="truncate font-mono text-xs text-muted-foreground">
												{shortIdentityKey(peer.identity.identityKey)}
											</p>
										</div>
										<Button
											aria-label={`Copy ${name}'s identity key`}
											className="max-md:min-w-11"
											onClick={() => copyIdentityKey(peer.identity.identityKey)}
											size="icon"
											variant="ghost"
										>
											<Copy className="size-4" />
										</Button>
										<Button onClick={() => askToTrade(peer.identity)} size="sm">
											<ArrowRightLeft
												className="size-4"
												data-icon="inline-start"
											/>
											Trade
										</Button>
									</li>
								);
							})
						)}
					</ul>
				</SheetContent>
			</Sheet>

			<ChannelDialog
				channel={channel}
				onJoin={onJoinChannel}
				onOpenChange={setChannelOpen}
				returnFocusTo={channelButtonRef}
				open={channelOpen}
			/>

			<SoundAlertDialog
				onOpenChange={(open) => {
					if (!open && !requesting) setConfirming(null);
				}}
				open={Boolean(confirming)}
				openSound={false}
			>
				<AlertDialogContent className="sm:max-w-md">
					<AlertDialogHeader>
						<AlertDialogTitle>
							Ask {confirming ? peerName(confirming) : ""} to trade?
						</AlertDialogTitle>
						<AlertDialogDescription>
							Your wallet signs the request. They see your identity key and can
							accept or decline. Nothing moves until you both lock offers.
						</AlertDialogDescription>
					</AlertDialogHeader>
					<AlertDialogFooter>
						<SoundAlertDialogCancel disabled={requesting}>
							Cancel
						</SoundAlertDialogCancel>
						<SoundAlertDialogAction
							disabled={requesting}
							onClick={(event) => {
								event.preventDefault();
								if (confirming) void sendTradeRequest(confirming);
							}}
						>
							{requesting ? "Sending…" : "Send request"}
						</SoundAlertDialogAction>
					</AlertDialogFooter>
				</AlertDialogContent>
			</SoundAlertDialog>
		</>
	);
}

/** The floor layer: cursors and the floor bar once joined, nothing before. */
export function SharedPresence({ floor }: { floor: LandingFloor }) {
	const { state } = floor;
	if (state.kind === "live" && floor.userId && floor.selfName) {
		return (
			<LiveFloor
				chain={floor.chain}
				channel={floor.channel}
				key={`${floor.userId}:${floor.channel}`}
				onJoinChannel={floor.joinChannel}
				onLeave={floor.leave}
				selfName={floor.selfName}
				userId={floor.userId}
			/>
		);
	}
	if (state.kind === "joining") {
		return (
			<FloorBar>
				<RefreshCw className="size-4 shrink-0 text-muted-foreground motion-safe:animate-spin" />
				<p className="min-h-11 flex-1 content-center text-left text-sm">
					Joining the floor. Approve the signature in your wallet if it asks.
				</p>
			</FloorBar>
		);
	}
	if (state.kind === "error") {
		return (
			<FloorBar>
				<div className="min-w-0 flex-1 text-left">
					<p className="text-sm font-medium">Couldn't join the floor</p>
					<p className="truncate text-xs text-muted-foreground">
						{state.message}
					</p>
				</div>
				<Button className="shrink-0" onClick={floor.retry} size="sm">
					Try again
				</Button>
			</FloorBar>
		);
	}
	if (state.kind === "left") {
		return (
			<FloorBar>
				<p className="min-w-0 flex-1 text-left text-sm text-muted-foreground">
					{floor.channel === GENERAL_FLOOR_CHANNEL ? (
						"You left the floor. No one can see you."
					) : (
						<>
							You're off the floor. Rejoin to enter{" "}
							<span className="font-mono">#{floor.channel}</span>.
						</>
					)}
				</p>
				<Button className="shrink-0" onClick={floor.rejoin} size="sm">
					Rejoin
				</Button>
			</FloorBar>
		);
	}
	return null;
}
