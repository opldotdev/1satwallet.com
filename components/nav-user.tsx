"use client";

import {
	ChevronsUpDown,
	Laptop,
	LogOut,
	Puzzle,
	Smartphone,
	Wallet,
} from "lucide-react";
import Link from "next/link";
import { useEffect, useState } from "react";
import { toast } from "sonner";

import {
	DropdownMenu,
	DropdownMenuContent,
	DropdownMenuItem,
	DropdownMenuLabel,
	DropdownMenuRadioGroup,
	DropdownMenuRadioItem,
	DropdownMenuSeparator,
	DropdownMenuTrigger,
} from "@/components/ui/dropdown-menu";
import {
	SidebarMenu,
	SidebarMenuButton,
	SidebarMenuItem,
	useSidebar,
} from "@/components/ui/sidebar";
import {
	LocalWalletDialog,
	STOP_WAITING,
} from "@/components/wallet/local-wallet-access";
import { useSound } from "@/hooks/use-sound";
import { useWalletDiscovery } from "@/hooks/use-wallet-discovery";
import { CONNECTION_OPTION_KEY } from "@/lib/wallet/connection-mode";
import {
	switchFailureReason,
	type WalletConnectionOption,
} from "@/lib/wallet/connection-options";
import { coverageFor } from "@/lib/wallet/discovery/discovery";
import { readLoopbackPermission } from "@/lib/wallet/discovery/loopback-permission";
import { canReachLocalWallet } from "@/lib/wallet/discovery/platform";
import { useWallet } from "@/providers/wallet-provider";
import { useWalletToolbox } from "@/providers/wallet-toolbox-provider";

export function NavUser({
	user,
}: {
	user: {
		name: string;
		email: string;
		address: string;
	};
}) {
	const { play } = useSound();
	const { isMobile } = useSidebar();
	const {
		connectionMode,
		disconnectExternalWallet,
		isInitializing,
		switchWallet,
	} = useWalletToolbox();
	const { hasWallet: hasBuiltInWallet } = useWallet();
	const [menuOpen, setMenuOpen] = useState(false);
	const discovery = useWalletDiscovery(menuOpen);
	const { snapshot, phase } = discovery;
	const [localPanel, setLocalPanel] = useState<"primer" | "help" | null>(null);
	const [host, setHost] = useState("");
	useEffect(() => setHost(window.location.host), []);

	const found = (option: "injected" | "desktop") =>
		!!snapshot?.candidates.some((candidate) => candidate.option === option);
	const windowCoverage = coverageFor(snapshot, "window.CWI");
	const local = coverageFor(snapshot, "loopback");
	const localNeedsAsk =
		local?.cause === "permission-required" ||
		local?.cause === "permission-declined";
	const localDenied = local?.cause === "permission-denied";
	const waiting = phase === "waiting";
	// Phones reach a wallet by app; there is no desktop wallet to switch to.
	const showDesktop =
		discovery.platform !== null && canReachLocalWallet(discovery.platform);

	// The wallet in use: the built-in one, or the external option this
	// browser connected with.
	const [savedOption, setSavedOption] = useState<string | null>(null);
	useEffect(() => {
		if (!menuOpen) return;
		try {
			setSavedOption(localStorage.getItem(CONNECTION_OPTION_KEY));
		} catch (error) {
			console.warn("[nav-user] could not read the connection option", error);
			setSavedOption(null);
		}
	}, [menuOpen]);
	const activeOption: WalletConnectionOption | null =
		connectionMode === "built-in"
			? "embedded"
			: connectionMode === "external" &&
					(savedOption === "injected" || savedOption === "desktop")
				? savedOption
				: null;
	// The menu sizes to its rows (see DropdownMenuContent), so a status
	// sits on the same line as its wallet, never wrapped under it.
	const rowStatusClass = (option: WalletConnectionOption) =>
		option === activeOption
			? "ml-auto pl-4 text-xs font-medium text-primary"
			: "ml-auto pl-4 text-xs text-muted-foreground";

	const statusText = (option: WalletConnectionOption) => {
		if (option === activeOption) return "In use";
		if (option === "embedded") return hasBuiltInWallet ? "" : "Not set up";
		const coverage = option === "injected" ? windowCoverage : local;
		if (found(option)) return "Available";
		if (option === "desktop" && waiting) return "Waiting";
		if (!coverage || phase === "scanning") return "Checking";
		if (option === "desktop" && localNeedsAsk) return "Look for it";
		if (option === "desktop" && localDenied) return "Blocked";
		if (coverage.state === "unsupported") return "Not found";
		return "Not detected";
	};

	// A failed switch keeps the current wallet and says why; the provider
	// logs the full error.
	const switchTo = async (option: WalletConnectionOption) => {
		play("click");
		try {
			const outcome = await switchWallet(option);
			if (!outcome.ok) toast.error(outcome.reason);
		} catch (error) {
			console.error("[nav-user] wallet switch threw", { option, error });
			toast.error(switchFailureReason(option, error));
		}
	};

	// Read the permission at the click, not from a scan that may not have
	// landed: switching probes this computer, which must never be the request
	// that raises the browser's question (BRC-325).
	const selectDesktop = async () => {
		const { state } = await readLoopbackPermission();
		setMenuOpen(false);
		if (state === "prompt" || state === "denied") {
			// Open the dialog after the menu has closed, so the two modal
			// layers don't hand the page's pointer lock to each other.
			const panel = state === "prompt" ? "primer" : "help";
			setTimeout(() => setLocalPanel(panel), 0);
			return;
		}
		void switchTo("desktop");
	};

	const lookForLocalWallet = async () => {
		setLocalPanel(null);
		toast("Answer your browser's question near the top of the window.");
		try {
			const result = await discovery.elicit();
			if (!result) return;
			if (result.outcome === "denied") {
				setLocalPanel("help");
				return;
			}
			if (
				result.snapshot.candidates.some(({ adapter }) => adapter === "loopback")
			) {
				void switchTo("desktop");
			} else {
				toast.error("No desktop wallet found. Open it, then try again.");
			}
		} catch (error) {
			// The hook logs the full error; the toast names the step.
			toast.error(
				error instanceof Error
					? `Couldn't look for a desktop wallet: ${error.message.slice(0, 120)}`
					: "Couldn't look for a desktop wallet.",
			);
		}
	};

	return (
		<SidebarMenu>
			<SidebarMenuItem>
				<DropdownMenu open={menuOpen} onOpenChange={setMenuOpen}>
					<DropdownMenuTrigger asChild>
						<SidebarMenuButton
							size="lg"
							className="data-[state=open]:bg-sidebar-accent data-[state=open]:text-sidebar-accent-foreground"
						>
							<div className="flex h-8 w-8 items-center justify-center rounded-lg bg-muted">
								<Wallet className="h-4 w-4" />
							</div>
							<div className="grid flex-1 text-left text-sm leading-tight">
								<span className="truncate font-medium">{user.name}</span>
								<span className="truncate text-xs">{user.email}</span>
							</div>
							<ChevronsUpDown className="ml-auto size-4" />
						</SidebarMenuButton>
					</DropdownMenuTrigger>
					<DropdownMenuContent
						className="w-max min-w-(--radix-dropdown-menu-trigger-width) max-w-[calc(100vw-2rem)] rounded-lg"
						side={isMobile ? "bottom" : "right"}
						align="end"
						sideOffset={4}
					>
						<DropdownMenuLabel className="p-0 font-normal">
							<div className="flex items-center gap-2 px-1 py-1.5 text-left text-sm">
								<div className="flex h-8 w-8 items-center justify-center rounded-lg bg-muted">
									<Wallet className="h-4 w-4" />
								</div>
								<div className="grid flex-1 text-left text-sm leading-tight">
									<span className="truncate font-medium">{user.name}</span>
									<span className="truncate text-xs">{user.email}</span>
								</div>
							</div>
						</DropdownMenuLabel>
						<DropdownMenuSeparator />
						<DropdownMenuLabel className="text-xs text-muted-foreground">
							Use one wallet
						</DropdownMenuLabel>
						<DropdownMenuRadioGroup value={activeOption ?? ""}>
							<DropdownMenuRadioItem
								disabled={isInitializing}
								onSelect={() => {
									if (activeOption !== "injected") void switchTo("injected");
								}}
								value="injected"
							>
								<Puzzle />
								Browser extension
								<span className={rowStatusClass("injected")}>
									{statusText("injected")}
								</span>
							</DropdownMenuRadioItem>
							{showDesktop && (
								<DropdownMenuRadioItem
									disabled={isInitializing || waiting}
									onSelect={(event) => {
										if (activeOption === "desktop") return;
										event.preventDefault();
										void selectDesktop();
									}}
									value="desktop"
								>
									<Laptop />
									Desktop app
									<span className={rowStatusClass("desktop")}>
										{statusText("desktop")}
									</span>
								</DropdownMenuRadioItem>
							)}
							{waiting && (
								<DropdownMenuItem
									className="pl-8"
									onSelect={(event) => {
										event.preventDefault();
										discovery.stopWaiting();
									}}
								>
									{STOP_WAITING}
								</DropdownMenuItem>
							)}
							<DropdownMenuRadioItem
								disabled={isInitializing}
								onSelect={() => {
									if (activeOption !== "embedded") void switchTo("embedded");
								}}
								value="embedded"
							>
								<Smartphone />
								Built-in
								<span className={rowStatusClass("embedded")}>
									{statusText("embedded")}
								</span>
							</DropdownMenuRadioItem>
						</DropdownMenuRadioGroup>
						<DropdownMenuSeparator />

						{connectionMode === "external" ? (
							<DropdownMenuItem
								onSelect={() => {
									play("click");
									void disconnectExternalWallet();
								}}
							>
								<LogOut className="mr-2 h-4 w-4" />
								Disconnect Wallet
							</DropdownMenuItem>
						) : (
							<DropdownMenuItem asChild onClick={() => play("click")}>
								<Link
									href="/wallet/delete"
									className="flex w-full items-center text-destructive focus:text-destructive cursor-pointer"
								>
									<LogOut className="mr-2 h-4 w-4" />
									Delete Wallet
								</Link>
							</DropdownMenuItem>
						)}
					</DropdownMenuContent>
				</DropdownMenu>
				<LocalWalletDialog
					host={host}
					onClose={() => setLocalPanel(null)}
					onLook={() => void lookForLocalWallet()}
					panel={localPanel}
				/>
			</SidebarMenuItem>
		</SidebarMenu>
	);
}
