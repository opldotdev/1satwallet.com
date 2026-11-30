import assert from "node:assert/strict";
import { describe, it } from "node:test";
import type { OrdfsMetadata } from "@1sat/types";
import {
	profileEditorPreviewUrl,
	publicDisplayName,
	publicImageUrl,
} from "@/lib/p2p-public-profile";
import { storedImageReference } from "@/lib/wallet/bap-identity";

describe("public profile claims", () => {
	it("turns inscribed images into https content URLs and drops unsafe names", () => {
		assert.equal(
			publicImageUrl(`ord://${"ab".repeat(32)}.2`, "main"),
			`https://api.1sat.app/content/${"ab".repeat(32)}_2`,
		);
		assert.equal(
			publicImageUrl(`1sat://${"cd".repeat(32)}`, "test"),
			`https://testnet.api.1sat.app/content/${"cd".repeat(32)}_0`,
		);
		assert.equal(
			publicImageUrl("https://example.com/me.png?token=secret#x", "main"),
			"https://example.com/me.png",
		);
		assert.equal(
			publicImageUrl(`1sat://${"ef".repeat(32)}.1`, "main"),
			`https://api.1sat.app/content/${"ef".repeat(32)}_1`,
		);
		assert.equal(publicImageUrl("javascript:alert(1)", "main"), undefined);
		assert.equal(publicDisplayName("  Alice  "), "Alice");
		assert.equal(publicDisplayName("Alice\nAdmin"), undefined);
		assert.equal(publicDisplayName("A".repeat(80)), "A".repeat(64));
		assert.equal(publicDisplayName("   "), undefined);
	});
});

describe("Theme Token profile art", () => {
	const origin = "ab".repeat(32);
	const theme = {
		contentType: "ord-fs/json",
		map: { app: "theme-token", name: "metalens" },
	} as unknown as OrdfsMetadata;
	it("draws a Theme Token from its share image, not its package directory", () => {
		const og = `https://themetoken.dev/og/${origin}_1.png?v=2`;
		assert.equal(
			profileEditorPreviewUrl(`1sat://${origin}.1`, "main", theme),
			og,
		);
		assert.equal(publicImageUrl(`1sat://${origin}.1`, "main", theme), og);
	});
	it("still draws any other ordinal from its content", () => {
		const image = {
			contentType: "image/png",
		} as unknown as OrdfsMetadata;
		assert.equal(
			profileEditorPreviewUrl(`1sat://${origin}.1`, "main", image),
			`https://api.1sat.app/content/${origin}_1`,
		);
	});
});

describe("profile editor preview", () => {
	it("previews exactly what is published", () => {
		const typed = `https://example.com/me.png?v=2#crop${"x".repeat(600)}`;
		assert.equal(storedImageReference(typed), typed);
		assert.equal(profileEditorPreviewUrl(` ${typed} `, "main"), typed);
		assert.equal(
			profileEditorPreviewUrl(`1sat://${"ab".repeat(32)}.007`, "test"),
			`https://testnet.api.1sat.app/content/${"ab".repeat(32)}_7`,
		);
		for (const unpublishable of [
			"http://example.com/me.png",
			"ipfs://bafy/me.png",
			"https://user:secret@example.com/me.png",
			"javascript:alert(1)",
		]) {
			assert.equal(storedImageReference(unpublishable), undefined);
			assert.equal(
				profileEditorPreviewUrl(unpublishable, "main"),
				undefined,
				unpublishable,
			);
		}
	});
});
