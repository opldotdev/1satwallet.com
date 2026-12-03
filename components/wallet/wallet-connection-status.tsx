"use client";

import { AtSign, Copy, Inbox, RefreshCw } from "lucide-react";
import { Button } from "@/components/ui/button";
import {
	Card,
	CardContent,
	CardDescription,
	CardHeader,
	CardTitle,
} from "@/components/ui/card";
import { useCopyWithSound } from "@/hooks/use-copy-with-sound";
import { useWalletHandles } from "@/hooks/use-wallet-handles";
import type { SyncTaskState } from "@/providers/hooks/use-sync-engine";
import { useWalletToolbox } from "@/providers/wallet-toolbox-provider";

export function describeSyncTask(task: SyncTaskState) {
	if (task.status === "provider-managed") return "Managed by connected wallet";
	if (task.status === "running") return "Checking now";
	if (task.status === "failed") return task.error ?? "Needs retry";
	if (task.lastRunAt === null) return "Waiting for first check";
	const time = new Date(task.lastRunAt).toISOString().slice(11, 19);
	return `Processed ${task.processed ?? "unknown"}, failed ${task.failed ?? "unknown"} · ${time} UTC`;
}

/**
 * Each sync and delivery check of the wallet, with Sync now. Wallet home
 * keeps only a notice when one fails; the header's status dot opens this.
 */
export function WalletConnectionStatus() {
	const { connectionMode, hasActiveSync, syncStatus, syncTasks, syncWallet } =
		useWalletToolbox();
	const handles = useWalletHandles();
	const holdsHandle = (handles.data?.length ?? 0) > 0;
	const rows = [
		{
			id: "addresses",
			title: "Address sync",
			icon: RefreshCw,
			task: syncTasks.addresses,
		},
		// Only the built-in wallet has its own Receive addresses to sync.
		...(connectionMode !== "external"
			? [
					{
						id: "receive-addresses",
						title: "Receive address sync",
						icon: RefreshCw,
						task: syncTasks.receiveAddresses,
					},
				]
			: []),
		{
			id: "payments",
			title: "Payment inbox",
			icon: Inbox,
			task: syncTasks.payments,
		},
		{
			id: "cosign-deliveries",
			title: "Token inbox",
			icon: Inbox,
			task: syncTasks.cosignDeliveries,
		},
		// Only a wallet holding a handle has a handle inbox.
		...(holdsHandle
			? [
					{
						id: "handle-inbox",
						title: "Handle inbox",
						icon: AtSign,
						task: syncTasks.handleInbox,
					},
				]
			: []),
	];

	return (
		<Card aria-labelledby="wallet-connection-heading" role="region">
			<CardHeader>
				<CardTitle id="wallet-connection-heading">Wallet connection</CardTitle>
				<CardDescription>
					{connectionMode === "external"
						? "Services managed by your connected wallet."
						: "Sync and delivery status for your wallet."}
				</CardDescription>
			</CardHeader>
			<CardContent className="space-y-1">
				{rows.map(({ id, title, icon: Icon, task }) => (
					<div
						className="flex items-start gap-3 border-border/50 border-b py-2 last:border-0"
						key={id}
					>
						<Icon
							aria-hidden="true"
							className={`mt-0.5 size-4 shrink-0 text-primary ${task.status === "running" ? "motion-safe:animate-spin" : ""}`}
						/>
						<div className="min-w-0 flex-1">
							<p className="font-medium text-sm">{title}</p>
							<p className="break-words text-muted-foreground text-xs">
								{describeSyncTask(task)}
							</p>
						</div>
						<span
							className={`shrink-0 font-mono text-xs ${task.status === "failed" ? "text-destructive" : "text-muted-foreground"}`}
							data-state={task.status}
							data-task={id}
							data-testid="wallet-sync-state"
						>
							{task.status === "provider-managed"
								? "Provider managed"
								: task.status === "failed"
									? "Retry available"
									: task.status}
						</span>
					</div>
				))}
				{connectionMode === "built-in" && (
					<Button
						disabled={hasActiveSync}
						onClick={syncWallet}
						size="sm"
						variant="ghost"
					>
						<RefreshCw
							className={hasActiveSync ? "motion-safe:animate-spin" : ""}
						/>
						{syncStatus.error ? "Retry sync" : "Sync now"}
					</Button>
				)}
			</CardContent>
		</Card>
	);
}

/** The identity key this wallet session is authorized with, to copy. */
export function WalletIdentityKey() {
	const { identityKey } = useWalletToolbox();
	const [, copy] = useCopyWithSound();
	if (!identityKey) return null;
	return (
		<div className="flex items-center justify-between gap-4 border-border/50 border-b py-2 last:border-0">
			<span className="text-muted-foreground text-sm">Identity key</span>
			<span className="flex min-w-0 items-center gap-1">
				<code className="truncate rounded bg-muted px-2 py-1 text-xs">
					{`${identityKey.slice(0, 14)}…${identityKey.slice(-10)}`}
				</code>
				<Button
					aria-label="Copy identity key"
					onClick={() => void copy(identityKey)}
					size="icon"
					variant="ghost"
				>
					<Copy />
				</Button>
			</span>
		</div>
	);
}
