"use client";

import { FileText, Loader2, Music } from "lucide-react";
import dynamic from "next/dynamic";
import { type SyntheticEvent, useEffect, useState } from "react";
import { BitPlanArtifact } from "@/components/artifact/bitplan";
import { stackContentUrl } from "@/lib/stack";
import {
	ArtifactType,
	artifactKindLabel,
	artifactTypeOf,
	baseContentType,
} from "@/lib/util/artifact";

const ModelArtifact = dynamic(() => import("@/components/artifact/model"), {
	ssr: false,
	loading: () => (
		<Centered>
			<Loader2 className="size-6 animate-spin" />
		</Centered>
	),
});

/** Text up to this long, on one line, is shown centered and large. */
const SHORT_TEXT_MAX = 120;

/** Below this many pixels on its longest side, an image is drawn pixelated. */
const PIXEL_ART_MAX_PX = 160;

const TEXT_TYPES = new Set([
	ArtifactType.Text,
	ArtifactType.MarkDown,
	ArtifactType.JSON,
	ArtifactType.BSV20,
	ArtifactType.LRC20,
	ArtifactType.OPNS,
	ArtifactType.Javascript,
]);

function Centered({ children }: { children: React.ReactNode }) {
	return (
		<div className="absolute inset-0 flex flex-col items-center justify-center gap-3 p-6 text-center text-muted-foreground">
			{children}
		</div>
	);
}

/**
 * Text inscriptions read as text: JSON is indented, everything else keeps
 * its own line breaks. The text goes in as a React text node, never as markup.
 */
function TextView({ src }: { src: string }) {
	const [state, setState] = useState<
		{ phase: "loading" } | { phase: "ready"; text: string } | { phase: "error" }
	>({ phase: "loading" });

	useEffect(() => {
		const controller = new AbortController();
		setState({ phase: "loading" });
		fetch(src, { signal: controller.signal })
			.then(async (response) => {
				if (!response.ok) throw new Error(`HTTP ${response.status}`);
				const raw = await response.text();
				let text = raw;
				try {
					text = JSON.stringify(JSON.parse(raw), null, 2);
				} catch {
					// not JSON: show it as written
				}
				setState({ phase: "ready", text });
			})
			.catch((error: unknown) => {
				if (controller.signal.aborted) return;
				console.error("[outpoint] text content failed", { src, error });
				setState({ phase: "error" });
			});
		return () => controller.abort();
	}, [src]);

	if (state.phase === "loading") {
		return (
			<Centered>
				<Loader2 className="size-6 animate-spin" />
			</Centered>
		);
	}
	if (state.phase === "error") {
		return (
			<Centered>
				<p role="alert" className="text-sm">
					Couldn’t load this file.
				</p>
			</Centered>
		);
	}
	// A short line (a name, a color, a word) sits in the middle like a
	// title; anything longer reads from the top left.
	const short =
		state.text.length <= SHORT_TEXT_MAX && !state.text.includes("\n");
	return (
		<pre
			className={`absolute inset-0 overflow-auto p-4 font-mono whitespace-pre-wrap wrap-anywhere text-foreground ${short ? "flex items-center justify-center text-center text-2xl" : "text-sm leading-relaxed"}`}
		>
			{state.text}
		</pre>
	);
}

/**
 * The inscription itself, drawn the way 1sat.market draws it: HTML in an
 * iframe sandboxed to scripts only (OrdFS is another origin, so the page
 * cannot reach this site), images and SVG as <img> (no script runs there),
 * video and audio with their own controls, text as text.
 *
 * The frame is square and sized before anything loads, so the page never
 * moves when the content arrives.
 */
export function InscriptionViewer({
	origin,
	contentType,
	name,
}: {
	origin: string;
	contentType?: string;
	name: string;
}) {
	const src = stackContentUrl(origin);
	const base = baseContentType(contentType);
	const type = artifactTypeOf(contentType);
	const [pixelated, setPixelated] = useState(false);

	const onImageLoad = (event: SyntheticEvent<HTMLImageElement>) => {
		const { naturalWidth, naturalHeight } = event.currentTarget;
		const longest = Math.max(naturalWidth, naturalHeight);
		setPixelated(longest > 0 && longest < PIXEL_ART_MAX_PX);
	};

	let content: React.ReactNode;
	if (base === "application/x-bitplan") {
		content = (
			<div className="absolute inset-0 overflow-auto">
				<BitPlanArtifact origin={origin} />
			</div>
		);
	} else if (type === ArtifactType.HTML) {
		content = (
			<iframe
				src={src}
				title={name}
				sandbox="allow-scripts"
				className="absolute inset-0 size-full border-0"
			/>
		);
	} else if (type === ArtifactType.Image || type === ArtifactType.SVG) {
		content = (
			<img
				src={src}
				alt={name}
				onLoad={onImageLoad}
				draggable={false}
				className={`absolute inset-0 size-full object-contain select-none ${pixelated ? "[image-rendering:pixelated]" : ""}`}
			/>
		);
	} else if (type === ArtifactType.Video) {
		content = (
			<video
				src={src}
				controls
				playsInline
				preload="metadata"
				className="absolute inset-0 size-full bg-black object-contain"
			>
				<track kind="captions" />
			</video>
		);
	} else if (type === ArtifactType.Audio || type === ArtifactType.Audio2) {
		content = (
			<Centered>
				<Music className="size-12 opacity-60" />
				<audio
					src={src}
					controls
					preload="metadata"
					className="w-full max-w-sm"
				>
					<track kind="captions" />
				</audio>
			</Centered>
		);
	} else if (type === ArtifactType.Model) {
		content = (
			<div className="absolute inset-0">
				<ModelArtifact src={src} className="size-full" />
			</div>
		);
	} else if (TEXT_TYPES.has(type)) {
		content = <TextView src={src} />;
	} else {
		content = (
			<Centered>
				<FileText className="size-12 opacity-60" />
				<p className="text-sm">
					{type === ArtifactType.PDF
						? "PDFs open in a new tab."
						: `No preview for this ${artifactKindLabel(contentType).toLowerCase()}.`}
				</p>
				<a
					href={src}
					target="_blank"
					rel="noopener noreferrer"
					className="text-sm font-medium text-primary underline-offset-4 hover:underline"
				>
					Open file
				</a>
			</Centered>
		);
	}

	return (
		<section
			aria-label={name}
			className="relative aspect-square w-full overflow-hidden rounded-xl border border-border bg-card"
		>
			{content}
		</section>
	);
}
