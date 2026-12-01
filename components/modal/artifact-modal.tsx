"use client";

import { FileQuestion, Info, SquareArrowOutUpRight, X } from "lucide-react";
import { useRouter } from "next/navigation";
import { type SyntheticEvent, useState } from "react";
import { BitPlanArtifact } from "@/components/artifact/bitplan";
import ImageWithFallback from "@/components/image-with-fallback";
import { Button } from "@/components/ui/button";
import {
	DialogContent,
	DialogTitle,
	SoundDialog,
} from "@/components/ui/sound-dialog";
import type { Chain } from "@/lib/chain-endpoints";
import { stackContentUrl } from "@/lib/stack";

/**
 * Minimal artifact shape for the modal.
 * Works with both WalletOutput (via adapter) and OrdUtxo (marketplace).
 */
export interface ArtifactModalItem {
	/** Display outpoint (txid_vout format) */
	outpoint: string;
	/** Origin outpoint for ORDFS content URL */
	originOutpoint: string;
	/** MIME content type */
	contentType: string;
	/** Display name */
	name?: string;
	/** Optional safe preview image instead of raw OrdFS content */
	previewUrl?: string;
	/** Optional canonical application viewer */
	externalUrl?: string;
	/** Chain whose OrdFS serves the content (default mainnet) */
	chain?: Chain;
}

interface ArtifactModalProps {
	artifact: ArtifactModalItem | null;
	onClose: () => void;
}

function classifyContentType(
	ct: string,
): "video" | "audio" | "3d" | "text" | "html" | "image" | "other" {
	if (ct.startsWith("video/")) return "video";
	if (ct.startsWith("audio/")) return "audio";
	if (ct.includes("model/") || ct.includes("gltf")) return "3d";
	if (ct.includes("html")) return "html";
	if (ct.startsWith("text/")) return "text";
	if (ct.startsWith("image/")) return "image";
	return "other";
}

/**
 * Media at its own size and aspect ratio, never past the viewport: the
 * dialog's 2rem margins and borders, less the 3rem header, from sm; the
 * sheet's box on phones.
 */
const MEDIA_FIT =
	"block w-auto h-auto max-w-full max-h-full sm:max-w-[calc(100vw-4rem-2px)] sm:max-h-[calc(100dvh-7rem-3px)]";

type ContentClass = ReturnType<typeof classifyContentType>;

/**
 * Size of the dialog from sm up, by what it shows. Phones always get the
 * full-height sheet. Media fits itself to the viewport at its own aspect
 * ratio; documents get a wide, full-height reader; everything else stays a
 * compact card that is only as tall as its content.
 */
function desktopSize(contentClass: ContentClass, isBitPlan: boolean): string {
	if (isBitPlan) {
		// Locked or loading: a compact card. Once decrypted the plan renders
		// in an iframe, and the dialog opens up into a reader.
		return "sm:max-w-lg sm:h-auto sm:has-[iframe]:max-w-[min(64rem,calc(100vw-4rem))] sm:has-[iframe]:h-[calc(100dvh-4rem)]";
	}
	switch (contentClass) {
		case "image":
		case "video":
			return "sm:w-fit sm:min-w-80 sm:max-w-[calc(100vw-4rem)] sm:h-auto";
		case "html":
			return "sm:max-w-[min(80rem,calc(100vw-4rem))] sm:h-[calc(100dvh-4rem)]";
		case "text":
			return "sm:max-w-[min(56rem,calc(100vw-4rem))] sm:h-[calc(100dvh-4rem)]";
		default:
			return "sm:max-w-lg sm:h-auto";
	}
}

/** Pixel art is often a few dozen pixels across: show it at least this big. */
const SMALL_IMAGE_TARGET_PX = 320;

/**
 * Whole-number upscale for a small image, so pixel art stays crisp. Null when
 * the image is big enough to show at its own size.
 */
function smallImageScale(width: number, height: number): number | null {
	const longest = Math.max(width, height);
	if (longest === 0 || longest >= SMALL_IMAGE_TARGET_PX / 2) return null;
	return Math.floor(SMALL_IMAGE_TARGET_PX / longest);
}

const ArtifactModal = ({ artifact, onClose }: ArtifactModalProps) => {
	const router = useRouter();
	const [upscale, setUpscale] = useState<{
		key: string;
		width: number;
		height: number;
	} | null>(null);

	if (!artifact) return null;

	const {
		outpoint,
		originOutpoint,
		contentType,
		name,
		previewUrl,
		externalUrl,
		chain,
	} = artifact;
	const isBitPlan = contentType === "application/x-bitplan";
	const contentClass = previewUrl ? "image" : classifyContentType(contentType);
	const src = previewUrl ?? stackContentUrl(originOutpoint, chain);
	const openUrl =
		externalUrl ??
		(isBitPlan ? `https://bitplan.dev/d/${originOutpoint}` : src);
	const isMedia = contentClass === "image" || contentClass === "video";
	const imageBoost = upscale?.key === src ? upscale : null;
	const handleImageLoad = (event: SyntheticEvent<HTMLImageElement>) => {
		const { naturalWidth, naturalHeight } = event.currentTarget;
		const scale = smallImageScale(naturalWidth, naturalHeight);
		setUpscale(
			scale
				? {
						key: src,
						width: naturalWidth * scale,
						height: naturalHeight * scale,
					}
				: null,
		);
	};

	return (
		<SoundDialog open={!!artifact} onOpenChange={(open) => !open && onClose()}>
			<DialogContent
				// Its own header holds the close button. Phones get a 96dvh sheet;
				// from sm the size follows the content (desktopSize). The zero
				// spacing keeps the home-indicator padding on phones. Grid rows
				// let the viewer shrink and scroll inside the dialog's max height.
				showCloseButton={false}
				className={`h-[96dvh] max-h-[96dvh] max-sm:max-h-[96dvh] sm:max-h-[calc(100dvh-4rem)] ${desktopSize(contentClass, isBitPlan)} [--dialog-spacing:0px] [--dialog-gap:0px] bg-background border-border overflow-hidden grid grid-rows-[auto_minmax(0,1fr)]`}
			>
				<div className="sr-only">
					<DialogTitle>{name || "Artifact Preview"}</DialogTitle>
				</div>

				<div className="flex items-center justify-between gap-2 px-4 h-12 border-b border-border contain-inline-size">
					<p className="text-sm font-medium text-foreground truncate">
						{name || "\u00A0"}
					</p>
					<div className="flex gap-1 items-center">
						<Button
							aria-label="View artifact details"
							variant="ghost"
							size="icon"
							onClick={() => router.push(`/outpoint/${outpoint}`)}
							className="h-8 w-8"
						>
							<Info className="w-4 h-4" />
						</Button>
						<Button
							aria-label="Open artifact in new tab"
							variant="ghost"
							size="icon"
							onClick={() =>
								window.open(openUrl, "_blank", "noopener,noreferrer")
							}
							className="h-8 w-8"
						>
							<SquareArrowOutUpRight className="w-4 h-4" />
						</Button>
						<Button
							aria-label="Close artifact preview"
							variant="ghost"
							size="icon"
							onClick={onClose}
							className="h-8 w-8"
						>
							<X className="w-4 h-4" />
						</Button>
					</div>
				</div>

				<section
					className={`bg-card min-h-0 flex justify-center ${isMedia ? "items-center overflow-hidden" : "items-stretch overflow-auto"}`}
					aria-label="Artifact viewer"
				>
					{isBitPlan ? (
						<BitPlanArtifact key={originOutpoint} origin={originOutpoint} />
					) : contentClass === "video" ? (
						<video src={src} controls className={MEDIA_FIT} playsInline>
							<track kind="captions" />
						</video>
					) : contentClass === "audio" ? (
						<div className="flex items-center justify-center w-full p-8">
							<audio src={src} controls className="w-full max-w-lg">
								<track kind="captions" />
							</audio>
						</div>
					) : contentClass === "html" ? (
						<iframe
							src={src}
							title="Artifact"
							className="w-full h-full border-0"
							sandbox="allow-scripts"
						/>
					) : contentClass === "text" ? (
						<iframe
							src={src}
							title="Artifact"
							className="w-full h-full border-0"
							sandbox=""
						/>
					) : contentClass === "image" ? (
						<ImageWithFallback
							src={src}
							alt="Full size artifact"
							className={`${MEDIA_FIT} object-contain select-none ${imageBoost ? "[image-rendering:pixelated]" : ""}`}
							draggable={false}
							width={1200}
							height={1200}
							onLoad={handleImageLoad}
							style={{
								viewTransitionName: `artifact-${outpoint}`,
								...(imageBoost && {
									width: imageBoost.width,
									height: imageBoost.height,
								}),
							}}
						/>
					) : (
						<div className="flex flex-col items-center justify-center gap-3 p-8 text-center text-muted-foreground">
							<FileQuestion className="size-16 opacity-60" />
							<p className="text-sm">
								Preview unavailable for this content type.
							</p>
							<code className="max-w-full break-all text-xs">
								{contentType || "unknown"}
							</code>
						</div>
					)}
				</section>
			</DialogContent>
		</SoundDialog>
	);
};

export default ArtifactModal;
