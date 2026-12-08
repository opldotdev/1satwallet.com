import type { OrdUtxo } from "@/lib/types/ordinals";

export enum ArtifactType {
	All = "All",
	Image = "Image",
	Model = "Model",
	PDF = "PDF",
	Video = "Video",
	Javascript = "Javascript",
	HTML = "HTML",
	MarkDown = "MarkDown",
	Text = "Text",
	JSON = "JSON",
	BSV20 = "BSV20",
	OPNS = "OPNS",
	Unknown = "Unknown",
	LRC20 = "LRC20",
	Audio = "Audio",
	Audio2 = "AppleAudio",
	SVG = "SVG",
}

/**
 * The media type without its parameters, lower-cased: OrdFS serves
 * "text/html;charset=utf-8", and only "text/html" names the kind of file.
 */
export const baseContentType = (
	contentType: string | null | undefined,
): string | undefined => {
	const base = contentType?.split(";")[0]?.trim().toLowerCase();
	return base ? base : undefined;
};

/** Which renderer a media type gets. `protocol` is the MAP "p" field. */
export const artifactTypeOf = (
	contentType: string | null | undefined,
	protocol?: string,
): ArtifactType => {
	let artifactType: ArtifactType = ArtifactType.Unknown;
	const t = baseContentType(contentType);
	if (!t) {
		return artifactType;
	}
	if (t?.startsWith("audio")) {
		artifactType = ArtifactType.Audio;
	} else if (t === "application/vnd.apple.mpegurl") {
		artifactType = ArtifactType.Audio2;
	} else if (t.startsWith("video")) {
		artifactType = ArtifactType.Video;
	} else if (t.startsWith("model")) {
		artifactType = ArtifactType.Model;
	} else if (t === "application/pdf") {
		artifactType = ArtifactType.PDF;
	} else if (t === "application/javascript") {
		artifactType = ArtifactType.Javascript;
	} else if (t === "text/plain") {
		artifactType = ArtifactType.Text;
	} else if (t === "text/markdown") {
		artifactType = ArtifactType.MarkDown;
	} else if (t === "text/html") {
		artifactType = ArtifactType.HTML;
	} else if (t.startsWith("text/")) {
		artifactType = ArtifactType.Text;
	} else if (t === "application/bsv-20") {
		artifactType = ArtifactType.BSV20;
	} else if (t === "application/lrc-20" || protocol === "lrc-20") {
		artifactType = ArtifactType.LRC20;
	} else if (t === "application/op-ns") {
		artifactType = ArtifactType.OPNS;
	} else if (t === "application/json") {
		artifactType = ArtifactType.JSON;
	} else if (t.startsWith("image/svg")) {
		artifactType = ArtifactType.SVG;
	} else if (t.startsWith("image")) {
		artifactType = ArtifactType.Image;
	}
	return artifactType;
};

export const getArtifactType = (txo: OrdUtxo, latest: boolean): ArtifactType =>
	artifactTypeOf(
		latest ? txo?.data?.insc?.file.type : txo?.origin?.data?.insc?.file.type,
		typeof txo.origin?.data?.map?.p === "string"
			? txo.origin.data.map.p
			: undefined,
	);

const IMAGE_NAMES = new Map<string, string>(
	Object.entries({
		"image/png": "PNG image",
		"image/jpeg": "JPEG image",
		"image/gif": "GIF",
		"image/webp": "WebP image",
		"image/avif": "AVIF image",
		"image/svg+xml": "SVG image",
	}),
);

/** A short, plain name for what a file is: "HTML page", "PNG image", "Video". */
export const artifactKindLabel = (
	contentType: string | null | undefined,
): string => {
	const t = baseContentType(contentType);
	if (!t) return "File";
	const imageName = IMAGE_NAMES.get(t);
	if (imageName) return imageName;
	switch (artifactTypeOf(t)) {
		case ArtifactType.HTML:
			return "HTML page";
		case ArtifactType.Image:
		case ArtifactType.SVG:
			return "Image";
		case ArtifactType.Video:
			return "Video";
		case ArtifactType.Audio:
		case ArtifactType.Audio2:
			return "Audio";
		case ArtifactType.Model:
			return "3D model";
		case ArtifactType.PDF:
			return "PDF";
		case ArtifactType.MarkDown:
			return "Markdown";
		case ArtifactType.BSV20:
		case ArtifactType.LRC20:
			return "Token";
		case ArtifactType.JSON:
			return "JSON";
		case ArtifactType.Javascript:
			return "JavaScript";
		case ArtifactType.OPNS:
			return "Name";
		case ArtifactType.Text:
			return "Text";
		default:
			return "File";
	}
};

/** "6.3 KB", "3.7 MB": a file size in plain words. */
export const fileSizeLabel = (
	bytes: number | null | undefined,
): string | null => {
	if (bytes == null || !Number.isFinite(bytes) || bytes <= 0) return null;
	if (bytes < 1000) return `${bytes} bytes`;
	if (bytes < 1_000_000) return `${(bytes / 1000).toFixed(1)} KB`;
	return `${(bytes / 1_000_000).toFixed(1)} MB`;
};
