"use client";

import { CheckCircle, Loader2, Lock, LockKeyhole } from "lucide-react";
import Link from "next/link";
import {
	type ReactNode,
	useEffect,
	useRef,
	useState,
	useSyncExternalStore,
} from "react";
import { Button } from "@/components/ui/button";
import {
	Card,
	CardContent,
	CardDescription,
	CardHeader,
	CardTitle,
} from "@/components/ui/card";
import {
	activePromptId,
	CWIPrompt,
	centeredScreenClassName,
} from "@/components/wallet/cwi-prompts";
import { UnlockForm } from "@/components/wallet/full-screen-unlock";
import { getCWIClient } from "@/lib/cwi/bridge";
import { createLocalChannel } from "@/lib/cwi/channel";
import { useCWIBridge } from "@/lib/hooks/use-cwi-bridge";
import { useCWIRelay } from "@/lib/hooks/use-cwi-relay";
import { useWallet } from "@/providers/wallet-provider";
import {
	useWalletToolbox,
	WALLET_CONNECTION_MODE_KEY,
} from "@/providers/wallet-toolbox-provider";

/** Changes when this window reloads, so the app knows its open calls are gone. */
const INSTANCE_ID = crypto.randomUUID();
/** How often the app hears from this window; a reloaded app finds it this way. */
const HEARTBEAT_MS = 2_000;
/** A prompt ignores taps this long, so one meant for what it replaced is lost. */
const PROMPT_SETTLE_MS = 600;

const { open: openChannel } = createLocalChannel();
const noChange = () => () => {};

/**
 * The wallet in its own window, for browsers whose embedded pages can't reach a
 * wallet tab (every browser on iPhone). The app opens it with one tap; the
 * person unlocks here, under the wallet's own address, and it answers the app
 * for as long as it stays open. See docs/cwi-window.md.
 *
 * proxy.ts keeps every site from framing this page.
 */
export default function CWIWindowPage() {
	const mounted = useSyncExternalStore(
		noChange,
		() => true,
		() => false,
	);
	return mounted ? (
		<CWIWindow />
	) : (
		<WindowScreen icon={<Loader2 className="animate-spin" />} title="Opening" />
	);
}

function CWIWindow() {
	const [working, setWorking] = useState(false);
	useCWIRelay(openChannel, setWorking);
	const bridge = useCWIBridge(openChannel);
	const { status, appConnected, appHellos } = bridge;
	const { hasWallet, isWalletInitialized, isWalletLocked, lockWalletHere } =
		useWallet();
	const { permissionsManager, initError } = useWalletToolbox();
	const [client] = useState(getCWIClient);
	const [siteClosed, setSiteClosed] = useState(false);
	const promptId = activePromptId(bridge);
	const needsApproval = promptId !== null;
	// The app must not close or replace this window meanwhile.
	const busy = working || (hasWallet && !isWalletLocked && !permissionsManager);

	// Tell the app how the wallet stands: on every change, when its page asks,
	// and at intervals. Only a page on the expected origin can read it.
	// biome-ignore lint/correctness/useExhaustiveDependencies: a hello asks for a fresh report
	useEffect(() => {
		const origin = client?.identity?.browserOrigin;
		if (!client || !origin) return;
		const report = () => {
			setSiteClosed(client.window.closed);
			client.window.postMessage(
				{
					type: "CWI",
					cwiState: {
						status,
						hasPermission: needsApproval,
						transport: "window",
						fallbackRecommended: false,
						instance: INSTANCE_ID,
						busy,
					},
				},
				origin,
			);
		};
		report();
		const timer = setInterval(report, HEARTBEAT_MS);
		return () => clearInterval(timer);
	}, [client, status, needsApproval, busy, appHellos]);

	// The tab list is where someone looks for a prompt waiting in this tab.
	useEffect(() => {
		document.title = needsApproval
			? "Approve request - 1Sat Wallet"
			: "1Sat Wallet";
	}, [needsApproval]);

	if (promptId)
		return (
			<SettledPrompt key={promptId}>
				<CWIPrompt bridge={bridge} />
			</SettledPrompt>
		);

	if (window.parent !== window || !client?.identity)
		return (
			<WindowScreen
				icon={<LockKeyhole />}
				title="Open this from a site"
				description="A site opens this page when you connect your wallet to it. Go back to the site and tap connect."
			>
				<WalletLink>Open wallet</WalletLink>
			</WindowScreen>
		);

	const host = new URL(client.identity.browserOrigin).host;
	// Named only once a message proved which site this is.
	const site = appConnected ? host : null;

	if (!isWalletInitialized)
		return (
			<WindowScreen
				icon={<Loader2 className="animate-spin" />}
				title="Opening"
			/>
		);

	if (localStorage.getItem(WALLET_CONNECTION_MODE_KEY) === "external")
		return (
			<WindowScreen
				icon={<LockKeyhole />}
				title="Another wallet is in use"
				description="1Sat Wallet is connected to another wallet in this browser. Disconnect it first, then connect from the site again."
			>
				<WalletLink>Open wallet</WalletLink>
			</WindowScreen>
		);

	if (!hasWallet)
		return (
			<WindowScreen
				icon={<LockKeyhole />}
				title="No wallet in this browser"
				description="Create or import a wallet, then go back to the site and connect again."
			>
				<WalletLink>Set up a wallet</WalletLink>
			</WindowScreen>
		);

	if (isWalletLocked)
		return (
			<WindowScreen
				icon={<Lock />}
				title="Unlock wallet"
				description={
					site ? `To connect to ${site}` : "Checking which site opened this…"
				}
			>
				<UnlockForm />
			</WindowScreen>
		);

	const lock = (
		<Button className="w-full" onClick={lockWalletHere} variant="outline">
			<LockKeyhole data-icon="inline-start" />
			Lock
		</Button>
	);

	if (!permissionsManager)
		return (
			<WindowScreen
				icon={initError ? <Lock /> : <Loader2 className="animate-spin" />}
				title={initError ? "The wallet didn't open" : "Opening your wallet"}
				description={initError ?? "This can take a moment."}
			>
				{lock}
			</WindowScreen>
		);

	return (
		<WindowScreen
			icon={<CheckCircle />}
			title={site ? `Connected to ${site}` : "Wallet unlocked"}
			description={
				siteClosed
					? "The site's tab was closed. You can close this one too."
					: site
						? "Keep this tab open and switch back to the site. When it asks for something, come back here to approve it."
						: "Waiting for the site to answer."
			}
		>
			{lock}
		</WindowScreen>
	);
}

/**
 * Shows a prompt that takes no taps until it has been in view for a moment. The
 * wait starts over when the window comes to the front: a site can raise it
 * between the two clicks of a double-click.
 */
function SettledPrompt({ children }: { children: ReactNode }) {
	const ref = useRef<HTMLDivElement>(null);
	useEffect(() => {
		const element = ref.current;
		if (!element) return;
		let timer: ReturnType<typeof setTimeout> | undefined;
		// Set on the element: a click right behind the event can't wait for a
		// render.
		const settle = () => {
			element.inert = true;
			clearTimeout(timer);
			if (document.visibilityState === "hidden") return;
			timer = setTimeout(() => {
				element.inert = false;
			}, PROMPT_SETTLE_MS);
		};
		settle();
		window.addEventListener("focus", settle);
		document.addEventListener("visibilitychange", settle);
		return () => {
			clearTimeout(timer);
			window.removeEventListener("focus", settle);
			document.removeEventListener("visibilitychange", settle);
		};
	}, []);
	return (
		<div inert ref={ref}>
			{children}
		</div>
	);
}

function WalletLink({ children }: { children: ReactNode }) {
	return (
		<Button asChild className="w-full">
			<Link href="/wallet">{children}</Link>
		</Button>
	);
}

/** One card whose heading stays put while what is under it changes. */
function WindowScreen({
	icon,
	title,
	description,
	children,
}: {
	icon: ReactNode;
	title: string;
	description?: string;
	children?: ReactNode;
}) {
	return (
		<main className={centeredScreenClassName}>
			<Card className="min-h-88 w-full max-w-sm">
				<CardHeader className="justify-items-center text-center">
					<div
						aria-hidden="true"
						className="flex size-12 items-center justify-center rounded-full bg-primary/10 text-primary [&>svg]:size-6"
					>
						{icon}
					</div>
					<CardTitle className="text-lg break-all">
						<h1>{title}</h1>
					</CardTitle>
					<CardDescription className="min-h-15 break-words">
						{description}
					</CardDescription>
				</CardHeader>
				<CardContent>{children}</CardContent>
			</Card>
		</main>
	);
}
