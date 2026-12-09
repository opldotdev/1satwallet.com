import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { join } from "node:path";
import { describe, test } from "node:test";
import {
	ArtifactType,
	artifactKindLabel,
	artifactTypeOf,
	baseContentType,
	fileSizeLabel,
} from "../lib/util/artifact";

const read = (path: string) => readFileSync(join(process.cwd(), path), "utf8");

describe("content types with parameters", () => {
	test("OrdFS's text/html;charset=utf-8 renders as HTML, not as source text", () => {
		assert.equal(baseContentType("text/html;charset=utf-8"), "text/html");
		assert.equal(baseContentType(" Text/HTML ; charset=UTF-8"), "text/html");
		assert.equal(artifactTypeOf("text/html;charset=utf-8"), ArtifactType.HTML);
		assert.equal(artifactTypeOf("text/plain;charset=utf-8"), ArtifactType.Text);
		assert.equal(
			artifactTypeOf("text/markdown; charset=utf-8"),
			ArtifactType.MarkDown,
		);
		assert.equal(
			artifactTypeOf("application/json; charset=utf-8"),
			ArtifactType.JSON,
		);
		assert.equal(artifactTypeOf("image/svg+xml"), ArtifactType.SVG);
		assert.equal(artifactTypeOf("application/pdf"), ArtifactType.PDF);
		assert.equal(artifactTypeOf(""), ArtifactType.Unknown);
		assert.equal(artifactTypeOf(undefined), ArtifactType.Unknown);
	});

	test("plain names and sizes", () => {
		assert.equal(artifactKindLabel("text/html;charset=utf-8"), "HTML page");
		assert.equal(artifactKindLabel("image/png"), "PNG image");
		assert.equal(artifactKindLabel("video/mp4"), "Video");
		assert.equal(artifactKindLabel("model/gltf-binary"), "3D model");
		assert.equal(artifactKindLabel("application/pdf"), "PDF");
		assert.equal(artifactKindLabel(undefined), "File");
		assert.equal(fileSizeLabel(6327), "6.3 KB");
		assert.equal(fileSizeLabel(3_715_951), "3.7 MB");
		assert.equal(fileSizeLabel(7), "7 bytes");
		assert.equal(fileSizeLabel(0), null);
	});
});

describe("outpoint page layout", () => {
	test("history asks the stack for spends, so moved versions are not shown as current", () => {
		const page = read("app/(main)/outpoint/[outpoint]/page.tsx");
		assert.match(page, /ev:origin:\$\{origin\}`,\s*\{[^}]*spend: true/);
	});

	test("the viewer is a square sized before content loads, and loading uses the same grid", () => {
		const viewer = read("components/outpoint/inscription-viewer.tsx");
		const page = read("app/(main)/outpoint/[outpoint]/page.tsx");
		const loading = read("app/(main)/outpoint/[outpoint]/loading.tsx");
		assert.match(viewer, /relative aspect-square w-full/);
		const grid = "md:grid-cols-[minmax(0,1fr)_20rem]";
		assert.ok(page.includes(grid));
		assert.ok(loading.includes(grid));
		assert.match(loading, /aspect-square w-full/);
	});

	test("HTML runs only in a scripts-only sandbox; SVG is an image", () => {
		const viewer = read("components/outpoint/inscription-viewer.tsx");
		assert.match(viewer, /sandbox="allow-scripts"/);
		assert.doesNotMatch(viewer, /allow-same-origin/);
		assert.match(viewer, /referrerPolicy="no-referrer"/);
		// A placeholder covers the frame until loaded; the frame is never faded,
		// since pages that draw on load or watch visibility stay blank at opacity 0.
		assert.match(viewer, /onLoad=\{\(\) => setLoaded\(true\)\}/);
		assert.match(viewer, /\{!loaded && \(/);
		assert.doesNotMatch(viewer, /opacity-0/);
		assert.doesNotMatch(viewer, /dangerouslySetInnerHTML/);
		assert.match(
			viewer,
			/type === ArtifactType\.SVG\) \{\s*content = \(\s*<img/,
		);
	});

	test("markdown images go through the OrdFS-only filter", () => {
		const viewer = read("components/outpoint/inscription-viewer.tsx");
		assert.match(viewer, /allowedMarkdownImageSrc\(/);
	});

	test("a failed metadata read is not shown as an empty output", () => {
		const page = read("app/(main)/outpoint/[outpoint]/page.tsx");
		assert.match(page, /error instanceof HttpError && error\.status === 404/);
		assert.match(page, /METADATA_FAILED/);
		assert.match(page, /available\.has\("ordfs"\) && !metadataFailed/);
	});

	test("the HTML frame mounts after hydration so its load is always seen", () => {
		const viewer = read("components/outpoint/inscription-viewer.tsx");
		assert.match(viewer, /useEffect\(\(\) => setMounted\(true\), \[\]\)/);
		assert.match(viewer, /\{mounted && \(\s*<iframe/);
	});

	test("long history entries shrink and truncate instead of widening the popover", () => {
		const details = read("components/outpoint/item-details.tsx");
		assert.match(
			details,
			/className="flex min-w-0 items-center justify-between gap-3"/,
		);
		assert.match(details, /className="min-w-0 truncate/);
	});
});
