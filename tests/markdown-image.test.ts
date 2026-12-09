import assert from "node:assert/strict";
import { describe, it } from "node:test";
import { allowedMarkdownImageSrc } from "@/lib/util/markdown-image";

const SAMPLE = "https://api.1sat.app/content/abc_0";

describe("markdown inscription images", () => {
	it("loads OrdFS content, absolute or as a relative /content/ path", () => {
		assert.equal(
			allowedMarkdownImageSrc("https://api.1sat.app/content/def_1", SAMPLE),
			"https://api.1sat.app/content/def_1",
		);
		assert.equal(
			allowedMarkdownImageSrc("/content/def_1", SAMPLE),
			"https://api.1sat.app/content/def_1",
		);
	});

	it("blocks a remote image, so its owner can't see who opened the inscription", () => {
		for (const src of [
			"https://tracker.example/pixel.gif",
			"http://api.1sat.app.evil.example/content/x",
			"https://evil.example/content/x",
			"//evil.example/content/x",
			"/\\evil.example/content/x",
			"https://user:pw@api.1sat.app/content/x",
			"data:image/gif;base64,R0lGODlhAQABAAAAACw=",
			"javascript:alert(1)",
			"relative.png",
			"/other/path.png",
			"https://api.1sat.app/other/x",
			"",
		]) {
			assert.equal(allowedMarkdownImageSrc(src, SAMPLE), null, src);
		}
		assert.equal(allowedMarkdownImageSrc(undefined, SAMPLE), null);
	});
});
