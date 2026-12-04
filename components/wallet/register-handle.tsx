"use client";

import { useQueryClient } from "@tanstack/react-query";
import { AtSign, ExternalLink, Loader2, Shuffle } from "lucide-react";
import { useCallback, useEffect, useRef, useState } from "react";
import { Button } from "@/components/ui/button";
import { Input } from "@/components/ui/input";
import { Label } from "@/components/ui/label";
import { Notice } from "@/components/ui/notice";
import { Skeleton } from "@/components/ui/skeleton";
import { accountMessageboxesQueryKey } from "@/hooks/use-account-messageboxes";
import { useSound } from "@/hooks/use-sound";
import { walletHandlesQueryKey } from "@/hooks/use-wallet-handles";
import { endpointsOf } from "@/lib/chain-endpoints";
import {
	allowsRegistration,
	availabilityMessage,
	checkHandleAvailability,
	HANDLE_MIN_LENGTH,
	type HandleAvailability,
	HandleRegistrationError,
	normalizeHandleUsername,
	registerHandle,
} from "@/lib/wallet/handle-registration";
import {
	type HandleSuggestion,
	SUGGESTION_CHECK_TIMEOUT_MS,
	suggestAvailableHandles,
} from "@/lib/wallet/handle-suggestions";
import { formatHandle } from "@/lib/wallet/handles";
import { useWalletToolbox } from "@/providers/wallet-toolbox-provider";

const IDEA_COUNT = 3;

/** Handle ideas: three chips and More ideas, with placeholders while loading. */
export function HandleIdeas({
	ideas,
	loading,
	disabled,
	onPick,
	onMore,
}: {
	ideas: HandleSuggestion[];
	loading: boolean;
	disabled: boolean;
	onPick: (idea: HandleSuggestion) => void;
	onMore: () => void;
}) {
	return (
		<fieldset className="min-w-0" aria-busy={loading}>
			<legend className="mb-2 font-medium text-muted-foreground text-xs">
				Ideas
			</legend>
			<div className="flex flex-wrap items-center gap-2">
				{loading
					? ["a", "b", "c"].map((key) => (
							<Skeleton className="h-8 w-28 max-md:h-11" key={key} />
						))
					: ideas.map((idea, i) => (
							<Button
								className="font-mono"
								data-testid={`handleSuggestion-${i}`}
								disabled={disabled}
								key={idea.name}
								onClick={() => onPick(idea)}
								size="sm"
								type="button"
								variant="outline"
							>
								{idea.name}
							</Button>
						))}
				{!loading && ideas.length === 0 ? (
					<span className="text-muted-foreground text-xs">
						No free ideas this time.
					</span>
				) : null}
				<Button
					data-testid="handleSuggestionsShuffle"
					disabled={loading || disabled}
					onClick={onMore}
					size="sm"
					type="button"
					variant="ghost"
				>
					{loading ? (
						<Loader2 className="animate-spin" data-icon="inline-start" />
					) : (
						<Shuffle data-icon="inline-start" />
					)}
					More ideas
				</Button>
			</div>
		</fieldset>
	);
}

/** The account's one handle, from the host's refusal, with Restore. */
export function AccountHandleCard({
	handle,
	name,
	busy,
	error,
	onRestore,
}: {
	handle: string;
	name: string;
	busy: boolean;
	error: string | null;
	onRestore: () => void;
}) {
	return (
		<div className="flex flex-col gap-3 text-sm">
			<div
				className="flex items-start gap-3 rounded-lg border bg-muted/50 p-3"
				data-testid="accountHandleCard"
			>
				<AtSign
					aria-hidden="true"
					className="mt-0.5 size-4 shrink-0 text-muted-foreground"
				/>
				<div className="flex min-w-0 flex-col gap-1">
					<p className="font-medium">
						This account&apos;s handle is{" "}
						<span className="break-all font-mono">{handle}</span>
					</p>
					<p className="text-muted-foreground text-xs">
						Each account gets one handle. Restore it to keep its certificate in
						this wallet.
					</p>
				</div>
			</div>
			{error ? (
				<Notice className="text-xs" tone="danger">
					{error}
				</Notice>
			) : null}
			<Button
				className="self-start"
				disabled={busy}
				onClick={onRestore}
				type="button"
			>
				{busy ? (
					<Loader2 className="animate-spin" data-icon="inline-start" />
				) : null}
				Restore @{name}
			</Button>
		</div>
	);
}

/**
 * Register a handle at this chain's handle domain, in the built-in wallet
 * (iOS Settings > Identity). Check first, then Register: a handle is
 * permanent and one per account, at least `HANDLE_MIN_LENGTH` characters.
 * Ideas steer away from short or generic names. When the host says this
 * account already has a handle, the form gives way to that handle and a
 * Restore that fetches its certificate. The registration site stays linked.
 */
export function RegisterHandle() {
	const { wallet, chain, identityKey, connectionMode } = useWalletToolbox();
	const queryClient = useQueryClient();
	const { play } = useSound();
	const [name, setName] = useState("");
	const [checked, setChecked] = useState<{
		name: string;
		availability: HandleAvailability;
	} | null>(null);
	const [busy, setBusy] = useState<"check" | "register" | "restore" | null>(
		null,
	);
	const [error, setError] = useState<string | null>(null);
	/** The account's own handle name, once the host has said it has one. */
	const [existing, setExisting] = useState<string | null>(null);
	const [ideas, setIdeas] = useState<HandleSuggestion[]>([]);
	const [ideasLoading, setIdeasLoading] = useState(false);
	const shownIdeas = useRef(new Set<string>());
	const ideasRequest = useRef(0);
	const inFlight = useRef(false);
	const { handleDomain, handleRegistration } = endpointsOf(chain);
	const builtIn = connectionMode === "built-in" && !!wallet && !!identityKey;
	const current =
		checked && checked.name === (normalizeHandleUsername(name) ?? name)
			? checked.availability
			: null;

	const loadIdeas = useCallback(async () => {
		if (!identityKey) return;
		const request = ++ideasRequest.current;
		setIdeasLoading(true);
		try {
			const next = await suggestAvailableHandles({
				seed: null,
				domain: handleDomain,
				count: IDEA_COUNT,
				shown: shownIdeas.current,
				check: (idea) =>
					checkHandleAvailability(idea, chain, identityKey, {
						timeoutMs: SUGGESTION_CHECK_TIMEOUT_MS,
					}),
			});
			if (request !== ideasRequest.current) return;
			for (const idea of next) shownIdeas.current.add(idea.name);
			setIdeas(next);
		} catch (caught) {
			console.error("[handles] suggesting handles failed", {
				chain,
				error: caught,
			});
			if (request === ideasRequest.current) setIdeas([]);
		} finally {
			if (request === ideasRequest.current) setIdeasLoading(false);
		}
	}, [chain, handleDomain, identityKey]);

	useEffect(() => {
		if (!builtIn) return;
		shownIdeas.current = new Set();
		void loadIdeas();
		return () => {
			ideasRequest.current++;
		};
	}, [builtIn, loadIdeas]);

	const check = async (target: string = name) => {
		if (!identityKey || inFlight.current) return;
		inFlight.current = true;
		setBusy("check");
		setError(null);
		const availability = await checkHandleAvailability(
			target,
			chain,
			identityKey,
		);
		setChecked({
			name: normalizeHandleUsername(target) ?? target,
			availability,
		});
		setBusy(null);
		inFlight.current = false;
	};

	const pickIdea = (idea: HandleSuggestion) => {
		setName(idea.name);
		setError(null);
		if (idea.availability.kind === "available") {
			setChecked({ name: idea.name, availability: idea.availability });
		} else {
			void check(idea.name);
		}
	};

	const run = async (
		kind: "register" | "restore",
		target: string,
		ownName: boolean,
	) => {
		if (!wallet || !identityKey || inFlight.current) return;
		inFlight.current = true;
		setBusy(kind);
		setError(null);
		try {
			await registerHandle(target, { wallet, chain, identityKey }, { ownName });
			play("success");
			// The handle list replaces this form once it refetches, so the
			// form keeps its state until then rather than flashing back.
			await Promise.all([
				queryClient.invalidateQueries({
					queryKey: walletHandlesQueryKey(chain, identityKey),
				}),
				queryClient.invalidateQueries({
					queryKey: accountMessageboxesQueryKey(chain, identityKey),
				}),
			]);
			setName("");
			setChecked(null);
			setExisting(null);
		} catch (caught) {
			console.error(`[handles] ${kind} failed`, { chain, error: caught });
			if (
				caught instanceof HandleRegistrationError &&
				caught.code === "accountHasHandle" &&
				caught.existing
			) {
				// Not a failure: the account already has its one handle.
				setExisting(caught.existing);
				return;
			}
			setError(
				caught instanceof HandleRegistrationError
					? caught.message
					: kind === "restore"
						? "The handle couldn't be restored. Try again."
						: "The handle couldn't be registered. Try again.",
			);
			play("error");
		} finally {
			setBusy(null);
			inFlight.current = false;
		}
	};

	const registrationSite = (
		<Button asChild className="self-start" size="sm" variant="ghost">
			<a href={handleRegistration} rel="noopener noreferrer" target="_blank">
				Register on the handle site <ExternalLink data-icon="inline-end" />
			</a>
		</Button>
	);

	if (builtIn && existing) {
		return (
			<AccountHandleCard
				busy={busy !== null}
				error={error}
				handle={formatHandle({ handle: existing, domain: handleDomain })}
				name={existing}
				onRestore={() => void run("restore", existing, true)}
			/>
		);
	}

	const refused = current?.kind === "taken" || current?.kind === "invalid";
	return (
		<div className="flex flex-col gap-3 text-sm">
			{builtIn ? (
				<form
					className="flex flex-col gap-4"
					onSubmit={(event) => {
						event.preventDefault();
						void (current && allowsRegistration(current)
							? run("register", name, false)
							: check());
					}}
				>
					<div className="space-y-2">
						<Label htmlFor="register-handle-name">Pick a handle</Label>
						<div className="flex items-center gap-2">
							<Input
								aria-describedby="register-handle-status"
								aria-invalid={refused ? true : undefined}
								autoCapitalize="none"
								autoComplete="off"
								className="font-mono"
								disabled={busy !== null}
								id="register-handle-name"
								onChange={(event) => setName(event.target.value)}
								placeholder="name"
								spellCheck={false}
								value={name}
							/>
							<span className="shrink-0 font-mono text-muted-foreground">
								@{handleDomain}
							</span>
						</div>
						<p
							className={
								refused
									? "text-destructive text-xs"
									: current?.kind === "available"
										? "text-success text-xs"
										: "text-muted-foreground text-xs"
							}
							id="register-handle-status"
							role="status"
						>
							{current
								? availabilityMessage(current)
								: `A handle is permanent, at least ${HANDLE_MIN_LENGTH} characters, and each account gets one.`}
						</p>
					</div>
					<HandleIdeas
						disabled={busy !== null}
						ideas={ideas}
						loading={ideasLoading}
						onMore={() => void loadIdeas()}
						onPick={pickIdea}
					/>
					{error ? (
						<Notice className="text-xs" tone="danger">
							{error}
						</Notice>
					) : null}
					<div className="flex flex-wrap gap-2">
						<Button
							disabled={busy !== null || !name.trim()}
							onClick={() => void check()}
							type="button"
							variant="outline"
						>
							{busy === "check" ? (
								<Loader2 className="animate-spin" data-icon="inline-start" />
							) : null}
							Check
						</Button>
						<Button
							disabled={busy !== null || !allowsRegistration(current)}
							type="submit"
						>
							{busy === "register" ? (
								<Loader2 className="animate-spin" data-icon="inline-start" />
							) : null}
							Register
						</Button>
					</div>
				</form>
			) : null}
			{registrationSite}
		</div>
	);
}
