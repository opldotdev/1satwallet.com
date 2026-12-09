"use client";

import { FileText, Loader2, Music } from "lucide-react";
import dynamic from "next/dynamic";
import Link from "next/link";
import { type SyntheticEvent, useEffect, useState } from "react";
import Markdown from "react-markdown";
import { BitPlanArtifact } from "@/components/artifact/bitplan";
import type { OutpointCard } from "@/lib/outpoint-card";
import { stackContentUrl } from "@/lib/stack";
import {
	ArtifactType,
	artifactKindLabel,
	artifactTypeOf,
	baseContentType,
} from "@/lib/util/artifact";
import { allowedMarkdownImageSrc } from "@/lib/util/markdown-image";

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

/** Markdown in the site's type: headings, lists, code and quotes. */
const MARKDOWN_CLASS = [
	"text-sm leading-relaxed text-foreground wrap-anywhere",
	"[&_h2]:mb-3 [&_h2]:text-2xl [&_h2]:font-semibold [&_h2]:tracking-tight",
	"[&_h3]:mt-5 [&_h3]:mb-2 [&_h3]:text-xl [&_h3]:font-semibold",
	"[&_h4]:mt-4 [&_h4]:mb-2 [&_h4]:font-semibold [&_h5]:font-semibold [&_h6]:font-semibold",
	"[&_p]:my-2 [&_ul]:my-2 [&_ul]:list-disc [&_ul]:pl-5 [&_ol]:my-2 [&_ol]:list-decimal [&_ol]:pl-5",
	"[&_a]:text-primary [&_a]:underline-offset-4 hover:[&_a]:underline",
	"[&_code]:rounded [&_code]:bg-muted [&_code]:px-1 [&_code]:font-mono [&_code]:text-xs",
	"[&_pre]:my-3 [&_pre]:overflow-x-auto [&_pre]:rounded-lg [&_pre]:bg-muted [&_pre]:p-3",
	"[&_blockquote]:border-l-2 [&_blockquote]:border-border [&_blockquote]:pl-3 [&_blockquote]:text-muted-foreground",
	"[&_img]:max-w-full [&_hr]:my-4 [&_hr]:border-border",
].join(" ");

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
function TextView({ src, markdown }: { src: string; markdown: boolean }) {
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
	if (markdown) {
		// react-markdown, as on 1sat.market: raw HTML in the text is dropped,
		// never parsed, and unsafe link schemes are removed.
		return (
			<div className={`absolute inset-0 overflow-auto p-5 ${MARKDOWN_CLASS}`}>
				<Markdown
					skipHtml
					components={{
						// The page's own title is its h1: the file's headings
						// sit a level below it.
						h1: ({ node: _node, ...props }) => <h2 {...props} />,
						h2: ({ node: _node, ...props }) => <h3 {...props} />,
						h3: ({ node: _node, ...props }) => <h4 {...props} />,
						h4: ({ node: _node, ...props }) => <h5 {...props} />,
						h5: ({ node: _node, ...props }) => <h6 {...props} />,
						a: ({ node: _node, ...props }) => (
							<a {...props} target="_blank" rel="noopener noreferrer" />
						),
						// Only OrdFS images load: a remote one would tell its
						// owner who opened the inscription.
						img: ({ node: _node, alt, src: imageSrc, ...props }) => {
							const allowed = allowedMarkdownImageSrc(
								typeof imageSrc === "string" ? imageSrc : undefined,
								src,
							);
							return allowed ? (
								<img
									{...props}
									src={allowed}
									alt={alt ?? ""}
									referrerPolicy="no-referrer"
									// A dead image link shows nothing rather than a
									// broken-image box.
									onError={(event) => {
										event.currentTarget.style.display = "none";
									}}
								/>
							) : (
								<span className="text-muted-foreground">
									[image not loaded{alt ? `: ${alt}` : ""}]
								</span>
							);
						},
					}}
				>
					{state.text}
				</Markdown>
			</div>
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
function CardView({ card }: { card: OutpointCard }) {
	if (card.kind === "empty") {
		return (
			<Centered>
				<p className="text-sm">Nothing is inscribed in this output.</p>
			</Centered>
		);
	}
	if (card.kind === "name") {
		return (
			<Centered>
				<p className="text-xs tracking-wide uppercase">Name</p>
				<p className="text-4xl font-semibold tracking-tight wrap-anywhere text-foreground">
					{card.name}
				</p>
			</Centered>
		);
	}
	return (
		<Centered>
			{card.iconSrc ? (
				<img
					src={card.iconSrc}
					alt=""
					className="size-24 rounded-full bg-muted object-cover"
				/>
			) : (
				<div className="flex size-24 items-center justify-center rounded-full bg-muted text-3xl font-semibold text-foreground">
					{card.symbol.slice(0, 1).toUpperCase()}
				</div>
			)}
			<p className="text-3xl font-semibold tracking-tight wrap-anywhere text-foreground">
				{card.symbol}
			</p>
			{card.amount && (
				<p className="text-sm">
					{card.action} {card.amount}
				</p>
			)}
			{!card.confirmed && (
				<p className="max-w-xs text-xs">
					Not confirmed by the token index. The inscription alone doesn’t prove
					an amount.
				</p>
			)}
			{card.tokenId && (
				<Link
					href={`/market/bsv21/${card.tokenId}`}
					className="text-sm font-medium text-primary underline-offset-4 hover:underline"
				>
					Token page
				</Link>
			)}
		</Centered>
	);
}

/**
 * An HTML inscription in a sandbox of scripts only: never the
 * same-origin grant, so the page runs as an opaque origin and cannot reach this site's storage or
 * cookies, and no popups, forms or top navigation. A card-colored placeholder
 * covers the frame until the page has loaded, so the dark card never flashes
 * the white canvas a blank frame can show. The frame itself is never hidden
 * or faded: pages that draw on load or watch their visibility must see a
 * visible frame.
 */
function HtmlFrame({ src, title }: { src: string; title: string }) {
	// The frame mounts after hydration: a frame the server rendered can finish
	// loading before `onLoad` is attached, and the placeholder would never clear.
	const [mounted, setMounted] = useState(false);
	const [loaded, setLoaded] = useState(false);
	useEffect(() => setMounted(true), []);
	return (
		<>
			{mounted && (
				<iframe
					src={src}
					title={title}
					sandbox="allow-scripts"
					referrerPolicy="no-referrer"
					onLoad={() => setLoaded(true)}
					className="absolute inset-0 size-full border-0"
				/>
			)}
			{!loaded && (
				<div
					aria-hidden
					className="pointer-events-none absolute inset-0 animate-pulse bg-card"
				/>
			)}
		</>
	);
}

export function InscriptionViewer({
	origin,
	contentType,
	name,
	card,
}: {
	origin: string;
	contentType?: string;
	name: string;
	/** Read on the server for tokens, names and empty outputs. */
	card?: OutpointCard | null;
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
	if (card) {
		content = <CardView card={card} />;
	} else if (base === "application/x-bitplan") {
		content = (
			<div className="absolute inset-0 overflow-auto">
				<BitPlanArtifact origin={origin} />
			</div>
		);
	} else if (type === ArtifactType.HTML) {
		content = <HtmlFrame key={src} src={src} title={name} />;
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
		content = <TextView src={src} markdown={type === ArtifactType.MarkDown} />;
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
