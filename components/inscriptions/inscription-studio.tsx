"use client";

import { inscribe, mintCollection, mintCollectionItem } from "@1sat/actions";
import { HttpError } from "@1sat/client";
import {
	CheckCircle2,
	ChevronDown,
	ExternalLink,
	FileText,
	Image as ImageIcon,
	Loader2,
	RefreshCcw,
	Upload,
} from "lucide-react";
import Image from "next/image";
import Link from "next/link";
import { useCallback, useEffect, useMemo, useState } from "react";
import { Button } from "@/components/ui/button";
import {
	Card,
	CardContent,
	CardDescription,
	CardFooter,
	CardHeader,
	CardTitle,
} from "@/components/ui/card";
import { DetailList, DetailRow } from "@/components/ui/detail-list";
import { Input } from "@/components/ui/input";
import { Label } from "@/components/ui/label";
import { Notice } from "@/components/ui/notice";
import { Tabs, TabsList, TabsTrigger } from "@/components/ui/tabs";
import { Textarea } from "@/components/ui/textarea";
import { SweepToggleRow } from "@/components/wallet/sweep/sweep-toggle-row";
import { useSound } from "@/hooks/use-sound";
import { useStackFeatures } from "@/lib/hooks/use-stack-features";
import {
	ADVANCED_INSCRIPTION_FIELDS,
	DEFAULT_INSCRIPTION_STREAM_CHUNK,
	fileToBase64,
	formatBytes,
	type InscriptionField,
	type InscriptionMode,
	inscriptionFailureMessage,
	normalizeCollectionId,
	parseInscriptionMetadata,
	parseOptionalNonNegativeInteger,
	parsePositiveInteger,
	SINGLE_TX_INSCRIPTION_LIMIT,
	textByteLength,
	textToBase64,
	validateInscriptionDraft,
} from "@/lib/inscriptions";
import { reportDiagnostic } from "@/lib/runtime-diagnostics";
import { toStackOutpoint } from "@/lib/stack";
import { cn } from "@/lib/utils";
import { useWalletToolbox } from "@/providers/wallet-toolbox-provider";

type Stage = "edit" | "review" | "submitting" | "success" | "error";
type IndexingState =
	| "idle"
	| "checking"
	| "confirmed"
	| "pending"
	| "error"
	| "unavailable";

interface MintResult {
	txid: string;
	outpoint: string;
	collectionId?: string;
	contentHash?: string;
	streamed?: boolean;
	txids?: string[];
}

const labels: Record<InscriptionMode, string> = {
	file: "File",
	text: "Text",
	collection: "Collection",
	"collection-item": "Collection item",
};

const descriptions: Record<InscriptionMode, string> = {
	file: "Put a file on chain.",
	text: "Put text on chain.",
	collection: "Create a collection with its cover art.",
	"collection-item": "Add an item to a collection.",
};

const indexingLabels: Record<IndexingState, string> = {
	idle: "Not checked.",
	checking: "Checking…",
	confirmed: "Ready to view.",
	pending: "Not visible yet. It usually shows up shortly.",
	error: "Couldn't check right now.",
	unavailable: "Can't be checked on this network.",
};

/** A validation message under its field, shown after the first Continue. */
function FieldError({ id, message }: { id: string; message?: string }) {
	if (!message) return null;
	return (
		<p id={id} className="text-destructive text-xs" role="alert">
			{message}
		</p>
	);
}

/** Apple-style disclosure, matching the "Transaction details" pattern. */
function Disclosure({
	label,
	open,
	onOpenChange,
	children,
	className,
}: {
	label: string;
	open?: boolean;
	onOpenChange?: (open: boolean) => void;
	children: React.ReactNode;
	className?: string;
}) {
	return (
		<details
			className={cn("group", className)}
			open={open}
			onToggle={(event) => onOpenChange?.(event.currentTarget.open)}
		>
			<summary className="flex min-h-11 cursor-pointer list-none items-center gap-2 rounded-md text-muted-foreground text-sm hover:text-foreground focus-visible:outline-2 focus-visible:outline-ring md:min-h-9 [&::-webkit-details-marker]:hidden">
				{label}
				<ChevronDown
					aria-hidden="true"
					className="size-4 transition-transform group-open:rotate-180 motion-reduce:transition-none"
				/>
			</summary>
			<div className="mt-3 space-y-4">{children}</div>
		</details>
	);
}

function ContentPreview({
	file,
	previewUrl,
	mode,
	text,
}: {
	file: File | null;
	previewUrl: string | null;
	mode: InscriptionMode;
	text: string;
}) {
	if (mode === "text") {
		if (!text) {
			return (
				<p className="text-muted-foreground text-sm">Nothing to preview yet.</p>
			);
		}
		return (
			<pre className="max-h-80 w-full overflow-auto whitespace-pre-wrap break-words rounded-lg bg-muted p-4 text-sm">
				{text}
			</pre>
		);
	}
	if (previewUrl && file?.type.startsWith("image/")) {
		return (
			<div className="relative aspect-square w-full max-w-sm">
				<Image
					src={previewUrl}
					alt="Selected content preview"
					fill
					unoptimized
					sizes="384px"
					className="object-contain"
				/>
			</div>
		);
	}
	if (previewUrl && file?.type.startsWith("video/")) {
		return (
			// biome-ignore lint/a11y/useMediaCaption: A local user-selected preview has no separate caption asset.
			<video src={previewUrl} controls className="max-h-80 w-full" />
		);
	}
	if (previewUrl && file?.type.startsWith("audio/")) {
		return (
			// biome-ignore lint/a11y/useMediaCaption: A local user-selected preview has no separate caption asset.
			<audio src={previewUrl} controls className="w-full" />
		);
	}
	if (file) {
		return (
			<div className="space-y-2 text-center">
				<FileText className="mx-auto size-12 text-muted-foreground" />
				<p className="font-medium">{file.name}</p>
			</div>
		);
	}
	return (
		<div className="space-y-3 text-center text-muted-foreground">
			<ImageIcon className="mx-auto size-12 opacity-30" />
			<p className="text-sm">Nothing to preview yet.</p>
		</div>
	);
}

export function InscriptionStudio() {
	const { play } = useSound();
	const { oneSatContext, services, refreshBalance } = useWalletToolbox();
	const stackFeatures = useStackFeatures();
	const [mode, setMode] = useState<InscriptionMode>("file");
	const [stage, setStage] = useState<Stage>("edit");
	const [file, setFile] = useState<File | null>(null);
	const [previewUrl, setPreviewUrl] = useState<string | null>(null);
	const [dragging, setDragging] = useState(false);
	const [contentType, setContentType] = useState("application/octet-stream");
	const [text, setText] = useState("");
	const [metadata, setMetadata] = useState("");
	const [signWithBap, setSignWithBap] = useState(false);
	const [sendInParts, setSendInParts] = useState(false);
	const [usePermissionModule, setUsePermissionModule] = useState(false);
	const [name, setName] = useState("");
	const [description, setDescription] = useState("");
	const [quantity, setQuantity] = useState("1");
	const [collectionId, setCollectionId] = useState("");
	const [mintNumber, setMintNumber] = useState("");
	const [rank, setRank] = useState("");
	const [advancedOpen, setAdvancedOpen] = useState(false);
	const [showErrors, setShowErrors] = useState(false);
	const [submitAttempt, setSubmitAttempt] = useState(0);
	const [result, setResult] = useState<MintResult | null>(null);
	const [failure, setFailure] = useState("");
	const [partialTxids, setPartialTxids] = useState<string[]>([]);
	const [indexing, setIndexing] = useState<IndexingState>("idle");

	useEffect(
		() => () => {
			if (previewUrl) URL.revokeObjectURL(previewUrl);
		},
		[previewUrl],
	);

	// After a failed Continue, move focus to the first field with an error.
	useEffect(() => {
		if (submitAttempt === 0) return;
		document
			.querySelector<HTMLElement>('[data-inscribe-form] [aria-invalid="true"]')
			?.focus();
	}, [submitAttempt]);

	const byteLength = mode === "text" ? textByteLength(text) : (file?.size ?? 0);
	const collectionMode = mode === "collection" || mode === "collection-item";
	// Streaming is required above the single-transaction limit and turns on by
	// itself there; below it, it stays an opt-in under Advanced. Collections
	// never stream.
	const streamRequired =
		!collectionMode && byteLength > SINGLE_TX_INSCRIPTION_LIMIT;
	const stream = streamRequired || (!collectionMode && sendInParts);
	// A streamed inscription cannot carry the identity signature.
	const sign = signWithBap && !stream;
	const validation = useMemo(
		() =>
			validateInscriptionDraft({
				mode,
				byteLength,
				contentType,
				stream,
				signWithBap: sign,
				metadata,
				name,
				description,
				quantity,
				collectionId,
				mintNumber,
				rank,
			}),
		[
			mode,
			byteLength,
			contentType,
			stream,
			sign,
			metadata,
			name,
			description,
			quantity,
			collectionId,
			mintNumber,
			rank,
		],
	);
	const fieldError = (field: InscriptionField) =>
		showErrors ? validation.fieldErrors[field] : undefined;
	const invalidProps = (field: InscriptionField, id: string) =>
		fieldError(field)
			? { "aria-invalid": true, "aria-describedby": `${id}-error` }
			: {};

	const resetOutcome = () => {
		setStage("edit");
		setFailure("");
		setResult(null);
		setPartialTxids([]);
		setIndexing("idle");
	};

	const selectFile = (selected: File | null) => {
		if (previewUrl) URL.revokeObjectURL(previewUrl);
		setFile(selected);
		setPreviewUrl(selected ? URL.createObjectURL(selected) : null);
		setContentType(selected?.type || "application/octet-stream");
		setStage("edit");
		setFailure("");
	};

	const changeMode = (value: string) => {
		const nextMode = value as InscriptionMode;
		setMode(nextMode);
		setContentType(
			nextMode === "text"
				? "text/plain;charset=utf-8"
				: file?.type || "application/octet-stream",
		);
		setShowErrors(false);
		resetOutcome();
		play("click");
	};

	const checkIndexing = useCallback(
		async (outpoint: string) => {
			if (!stackFeatures.data?.capabilities.has("ordfs") || !services) {
				setIndexing("unavailable");
				return;
			}
			setIndexing("checking");
			try {
				await services.ordfs.getMetadata(toStackOutpoint(outpoint));
				setIndexing("confirmed");
			} catch (error) {
				setIndexing(
					error instanceof HttpError && error.status === 404
						? "pending"
						: "error",
				);
			}
		},
		[services, stackFeatures.data],
	);

	const openReview = () => {
		setShowErrors(true);
		if (!validation.valid) {
			// Never leave an error hidden inside a closed Advanced section.
			if (
				ADVANCED_INSCRIPTION_FIELDS.some(
					(field) => validation.fieldErrors[field],
				)
			) {
				setAdvancedOpen(true);
			}
			setSubmitAttempt((attempt) => attempt + 1);
			return;
		}
		setFailure("");
		setStage("review");
	};

	const execute = async () => {
		if (!oneSatContext || !validation.valid) return;
		setStage("submitting");
		setFailure("");
		setPartialTxids([]);
		setIndexing("idle");
		try {
			const base64Content =
				mode === "text"
					? textToBase64(text)
					: file
						? await fileToBase64(file)
						: "";
			let completed: MintResult;
			if (mode === "file" || mode === "text") {
				const response = await inscribe.execute(oneSatContext, {
					base64Content,
					contentType,
					map: parseInscriptionMetadata(metadata),
					stream: stream || undefined,
					signWithBAP: sign || undefined,
					usePermissionModule: usePermissionModule || undefined,
				});
				if (response.partialTxids) setPartialTxids(response.partialTxids);
				if (response.error || !response.txid)
					throw new Error(response.error || "no-txid-returned");
				completed = {
					txid: response.txid,
					outpoint: `${response.txid}_0`,
					contentHash: response.contentHash,
					streamed: response.streamed,
					txids: response.txids,
				};
			} else if (mode === "collection") {
				const response = await mintCollection.execute(oneSatContext, {
					base64Content,
					contentType,
					name: name.trim(),
					description: description.trim(),
					quantity: parsePositiveInteger(quantity) as number,
					usePermissionModule: usePermissionModule || undefined,
					// 0.0.200's collection Sigma path still reads this deprecated alias.
					useModule: usePermissionModule || undefined,
				});
				if (response.error || !response.txid)
					throw new Error(response.error || "no-txid-returned");
				// A broadcast without a returned collection ID still happened; show
				// it as done rather than inviting a second mint.
				completed = {
					txid: response.txid,
					outpoint: response.collectionId ?? `${response.txid}_0`,
					collectionId: response.collectionId,
				};
			} else {
				const response = await mintCollectionItem.execute(oneSatContext, {
					base64Content,
					contentType,
					name: name.trim(),
					collectionId: normalizeCollectionId(collectionId) as string,
					mintNumber: parseOptionalNonNegativeInteger(mintNumber) ?? undefined,
					rank: parseOptionalNonNegativeInteger(rank) ?? undefined,
					usePermissionModule: usePermissionModule || undefined,
					useModule: usePermissionModule || undefined,
				});
				if (response.error || !response.txid)
					throw new Error(response.error || "no-txid-returned");
				completed = { txid: response.txid, outpoint: `${response.txid}_0` };
			}
			setResult(completed);
			setStage("success");
			play("success");
			refreshBalance?.();
			void checkIndexing(completed.outpoint);
		} catch (error) {
			const message = error instanceof Error ? error.message : undefined;
			reportDiagnostic({
				category: "action",
				code: "action.failed",
				operation: `wallet.${mode}`,
				recoverable: true,
				context: { retryable: true },
			});
			console.error(`[inscribe] ${mode} failed`, error);
			setFailure(inscriptionFailureMessage(message));
			setStage("error");
			play("error");
		}
	};

	const contentUrl =
		result && services
			? services.ordfs.getContentUrl(toStackOutpoint(result.outpoint))
			: null;
	const defaultContentType =
		mode === "text"
			? "text/plain;charset=utf-8"
			: file?.type || "application/octet-stream";

	const contentField =
		mode === "text" ? (
			<div className="space-y-2">
				<Label htmlFor="inscription-text" className="sr-only">
					Text
				</Label>
				<Textarea
					id="inscription-text"
					className="min-h-48"
					value={text}
					onChange={(event) => setText(event.target.value)}
					placeholder="Write something"
					{...invalidProps("content", "inscription-text")}
				/>
				<div className="flex justify-between gap-4 text-xs">
					<FieldError
						id="inscription-text-error"
						message={fieldError("content")}
					/>
					<span className="ml-auto text-muted-foreground tabular-nums">
						{formatBytes(byteLength)}
					</span>
				</div>
			</div>
		) : (
			<div className="space-y-2">
				{collectionMode && <Label htmlFor="inscription-file">Artwork</Label>}
				<label
					htmlFor="inscription-file"
					onDragOver={(event) => {
						event.preventDefault();
						setDragging(true);
					}}
					onDragLeave={() => setDragging(false)}
					onDrop={(event) => {
						event.preventDefault();
						setDragging(false);
						const dropped = event.dataTransfer.files?.[0];
						if (dropped) selectFile(dropped);
					}}
					className={cn(
						"flex cursor-pointer flex-col items-center justify-center gap-1 rounded-xl border border-dashed p-8 text-center text-sm transition-colors hover:bg-muted/40",
						dragging && "border-primary bg-muted/40",
						fieldError("content") && "border-destructive",
					)}
				>
					{file ? (
						<>
							<span className="max-w-full truncate font-medium">
								{file.name}
							</span>
							<span className="text-muted-foreground">
								{formatBytes(file.size)} · Replace
							</span>
						</>
					) : (
						<>
							<Upload className="size-5 text-muted-foreground" />
							<span className="text-muted-foreground">
								Choose or drop a file
							</span>
						</>
					)}
				</label>
				<input
					id="inscription-file"
					type="file"
					className="sr-only"
					onChange={(event) => selectFile(event.target.files?.[0] ?? null)}
					{...invalidProps("content", "inscription-file")}
				/>
				<FieldError
					id="inscription-file-error"
					message={fieldError("content")}
				/>
			</div>
		);

	return (
		<div className="mx-auto grid max-w-5xl gap-6 lg:grid-cols-[1.15fr_0.85fr]">
			<div className="space-y-4">
				<Tabs value={mode} onValueChange={changeMode}>
					<TabsList className="grid h-auto w-full grid-cols-2 md:grid-cols-4">
						{Object.entries(labels).map(([value, label]) => (
							<TabsTrigger key={value} value={value}>
								{label}
							</TabsTrigger>
						))}
					</TabsList>
				</Tabs>
				<Card>
					<CardHeader>
						<CardDescription>{descriptions[mode]}</CardDescription>
					</CardHeader>

					{stage === "edit" && (
						<>
							<CardContent className="space-y-5" data-inscribe-form>
								{contentField}

								{streamRequired && (
									<Notice>
										Large file. It will be sent in parts of{" "}
										{formatBytes(DEFAULT_INSCRIPTION_STREAM_CHUNK)}.
									</Notice>
								)}

								{collectionMode && (
									<div className="space-y-2">
										<Label htmlFor="mint-name">Name</Label>
										<Input
											id="mint-name"
											value={name}
											onChange={(event) => setName(event.target.value)}
											{...invalidProps("name", "mint-name")}
										/>
										<FieldError
											id="mint-name-error"
											message={fieldError("name")}
										/>
									</div>
								)}

								{mode === "collection" && (
									<>
										<div className="space-y-2">
											<Label htmlFor="collection-description">
												Description
											</Label>
											<Textarea
												id="collection-description"
												value={description}
												onChange={(event) => setDescription(event.target.value)}
												{...invalidProps(
													"description",
													"collection-description",
												)}
											/>
											<FieldError
												id="collection-description-error"
												message={fieldError("description")}
											/>
										</div>
										<div className="space-y-2">
											<Label htmlFor="collection-quantity">Quantity</Label>
											<Input
												id="collection-quantity"
												inputMode="numeric"
												value={quantity}
												onChange={(event) =>
													setQuantity(event.target.value.replace(/\D/g, ""))
												}
												{...invalidProps("quantity", "collection-quantity")}
											/>
											<FieldError
												id="collection-quantity-error"
												message={fieldError("quantity")}
											/>
										</div>
									</>
								)}

								{mode === "collection-item" && (
									<div className="space-y-2">
										<Label htmlFor="collection-id">Collection ID</Label>
										<Input
											id="collection-id"
											className="font-mono"
											value={collectionId}
											onChange={(event) => setCollectionId(event.target.value)}
											placeholder="txid_0"
											{...invalidProps("collectionId", "collection-id")}
										/>
										<FieldError
											id="collection-id-error"
											message={fieldError("collectionId")}
										/>
									</div>
								)}

								<Disclosure
									label="Advanced"
									open={advancedOpen}
									onOpenChange={setAdvancedOpen}
								>
									{mode === "collection-item" && (
										<div className="grid grid-cols-2 gap-3">
											<div className="space-y-2">
												<Label htmlFor="mint-number">Mint number</Label>
												<Input
													id="mint-number"
													inputMode="numeric"
													placeholder="Optional"
													value={mintNumber}
													onChange={(event) =>
														setMintNumber(event.target.value.replace(/\D/g, ""))
													}
													{...invalidProps("mintNumber", "mint-number")}
												/>
												<FieldError
													id="mint-number-error"
													message={fieldError("mintNumber")}
												/>
											</div>
											<div className="space-y-2">
												<Label htmlFor="rank">Rank</Label>
												<Input
													id="rank"
													inputMode="numeric"
													placeholder="Optional"
													value={rank}
													onChange={(event) =>
														setRank(event.target.value.replace(/\D/g, ""))
													}
													{...invalidProps("rank", "rank")}
												/>
												<FieldError
													id="rank-error"
													message={fieldError("rank")}
												/>
											</div>
										</div>
									)}
									<div className="space-y-2">
										<Label htmlFor="content-type">File type</Label>
										<Input
											id="content-type"
											className="font-mono"
											value={contentType}
											onChange={(event) => setContentType(event.target.value)}
											{...invalidProps("contentType", "content-type")}
										/>
										<FieldError
											id="content-type-error"
											message={fieldError("contentType")}
										/>
									</div>
									{!collectionMode && (
										<div className="space-y-2">
											<Label htmlFor="metadata">Metadata</Label>
											<Textarea
												id="metadata"
												className="min-h-20 font-mono"
												value={metadata}
												onChange={(event) => setMetadata(event.target.value)}
												placeholder={'{"name":"My inscription"}'}
												{...invalidProps("metadata", "metadata")}
											/>
											<FieldError
												id="metadata-error"
												message={fieldError("metadata")}
											/>
										</div>
									)}
									{!collectionMode && (
										<SweepToggleRow
											label="Send in parts"
											hint={
												streamRequired
													? "On, because this file is over the single-transaction limit."
													: `Only needed above ${formatBytes(SINGLE_TX_INSCRIPTION_LIMIT)}.`
											}
											checked={stream}
											disabled={streamRequired}
											onCheckedChange={setSendInParts}
										/>
									)}
									{!collectionMode && (
										<SweepToggleRow
											label="Sign with your identity"
											hint={
												stream
													? "Not available when sending in parts."
													: "Your wallet asks before signing."
											}
											checked={sign}
											disabled={stream}
											onCheckedChange={setSignWithBap}
										/>
									)}
									<SweepToggleRow
										label="Use the 1Sat permission module"
										hint="Your wallet still approves every step."
										checked={usePermissionModule}
										onCheckedChange={setUsePermissionModule}
									/>
									{collectionMode && (
										<p className="text-muted-foreground text-xs">
											Collections are always signed with your identity. Your
											wallet asks first.
										</p>
									)}
								</Disclosure>
							</CardContent>
							<CardFooter>
								<Button
									className="w-full"
									disabled={!oneSatContext}
									onClick={openReview}
								>
									{oneSatContext ? "Continue" : "Connect a wallet to continue"}
								</Button>
							</CardFooter>
						</>
					)}

					{stage === "review" && (
						<>
							<CardContent className="space-y-4">
								<DetailList>
									<DetailRow label="Type" mono={false}>
										{labels[mode]}
									</DetailRow>
									<DetailRow label="Size">{formatBytes(byteLength)}</DetailRow>
									{contentType !== defaultContentType && (
										<DetailRow label="File type">{contentType}</DetailRow>
									)}
									{stream && (
										<DetailRow label="Sent in parts" mono={false}>
											Yes
										</DetailRow>
									)}
									{(sign || collectionMode) && (
										<DetailRow label="Signed with your identity" mono={false}>
											Yes
										</DetailRow>
									)}
									{usePermissionModule && (
										<DetailRow label="Permission module" mono={false}>
											On
										</DetailRow>
									)}
								</DetailList>
								<p className="text-muted-foreground text-xs">
									Your wallet shows the fee before you approve.
								</p>
							</CardContent>
							<CardFooter className="gap-2">
								<Button variant="outline" onClick={() => setStage("edit")}>
									Back
								</Button>
								<Button className="flex-1" onClick={execute}>
									Confirm
								</Button>
							</CardFooter>
						</>
					)}

					{stage === "submitting" && (
						<CardContent
							className="flex min-h-56 flex-col items-center justify-center gap-4 text-center"
							role="status"
						>
							<Loader2 className="size-8 animate-spin text-muted-foreground" />
							<div>
								<p className="font-medium">Confirm in your wallet</p>
								<p className="text-muted-foreground text-sm">
									Keep this page open.
								</p>
							</div>
						</CardContent>
					)}

					{stage === "error" && (
						<>
							<CardContent className="space-y-3" role="alert">
								<p className="text-destructive text-sm">{failure}</p>
								{partialTxids.length > 0 && (
									<p className="text-muted-foreground text-sm">
										{partialTxids.length} of the parts were prepared but none
										were broadcast. Your draft is kept, so you can try again.
									</p>
								)}
							</CardContent>
							<CardFooter className="gap-2">
								<Button variant="outline" onClick={() => setStage("edit")}>
									Edit
								</Button>
								<Button className="flex-1" onClick={() => setStage("review")}>
									Try again
								</Button>
							</CardFooter>
						</>
					)}

					{stage === "success" && result && (
						<>
							<CardContent className="space-y-4" aria-live="polite">
								<div className="flex flex-col items-center gap-2 py-4 text-center">
									<CheckCircle2 className="size-10 text-primary" />
									<CardTitle>Inscribed</CardTitle>
									<p className="text-muted-foreground text-sm">
										{indexingLabels[indexing]}
									</p>
								</div>
								<div className="flex flex-wrap justify-center gap-2">
									<Button asChild size="sm" variant="outline">
										<Link href={`/tx/${result.txid}`}>
											Transaction
											<ExternalLink
												className="size-3.5"
												data-icon="inline-end"
											/>
										</Link>
									</Button>
									<Button asChild size="sm" variant="outline">
										<Link href={`/outpoint/${result.outpoint}`}>
											Output
											<ExternalLink
												className="size-3.5"
												data-icon="inline-end"
											/>
										</Link>
									</Button>
									{contentUrl && indexing === "confirmed" && (
										<Button asChild size="sm" variant="outline">
											<a href={contentUrl} target="_blank" rel="noreferrer">
												Content
												<ExternalLink
													className="size-3.5"
													data-icon="inline-end"
												/>
											</a>
										</Button>
									)}
									{(indexing === "pending" ||
										indexing === "error" ||
										indexing === "unavailable") &&
										stackFeatures.data?.capabilities.has("ordfs") &&
										services && (
											<Button
												size="sm"
												variant="outline"
												onClick={() => checkIndexing(result.outpoint)}
											>
												<RefreshCcw
													className="size-3.5"
													data-icon="inline-start"
												/>
												Check again
											</Button>
										)}
								</div>
								<Disclosure label="Transaction details" className="text-sm">
									<DetailList>
										<DetailRow label="Transaction" stack>
											{result.txid}
										</DetailRow>
										{result.collectionId && (
											<DetailRow label="Collection ID" stack>
												{result.collectionId}
											</DetailRow>
										)}
										{result.contentHash && (
											<DetailRow label="Content SHA-256" stack>
												{result.contentHash}
											</DetailRow>
										)}
										{result.streamed && (
											<DetailRow label="Parts">
												{result.txids?.length ?? 1}
											</DetailRow>
										)}
									</DetailList>
								</Disclosure>
							</CardContent>
							<CardFooter>
								<Button
									variant="outline"
									className="w-full"
									onClick={() => {
										setShowErrors(false);
										resetOutcome();
									}}
								>
									Start another
								</Button>
							</CardFooter>
						</>
					)}
				</Card>
			</div>

			<Card className="h-fit border-dashed lg:sticky lg:top-6">
				<CardHeader>
					<CardTitle>Preview</CardTitle>
					<CardDescription>
						Nothing leaves this page until you approve.
					</CardDescription>
				</CardHeader>
				<CardContent className="flex min-h-72 items-center justify-center overflow-hidden">
					<ContentPreview
						file={file}
						previewUrl={previewUrl}
						mode={mode}
						text={text}
					/>
				</CardContent>
			</Card>
		</div>
	);
}
