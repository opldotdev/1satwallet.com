// Builds the feature showcase images in public/download/features/ from full
// screenshots. Usage: bun scripts/make-feature-crops.mjs <source dir>
// Each entry crops a region (source pixels) and writes WebP. Add an entry when
// a new screenshot arrives, then add a Shot for it in app/download/showcase-data.ts.
import { mkdir } from "node:fs/promises";
import { join } from "node:path";
import sharp from "sharp";

const crops = [
	["home-full", "showcase-home.png", [0, 190, 1179, 2366]],
	["passes-collections", "showcase-home.png", [60, 1440, 1059, 476]],
	["handle-field", "showcase-handle.png", [60, 496, 1059, 176]],
	["handle-register", "showcase-handle.png", [60, 1286, 1059, 166]],
	["inscribe-sheet", "showcase-inscribe.png", [0, 181, 1179, 2330]],
	["inscribe-sign", "showcase-inscribe.png", [60, 2250, 1059, 248]],
	["passes-themes", "showcase-home.png", [60, 1916, 1059, 504]],
	["mac-sidebar", "showcase-mac.png", [0, 0, 393, 1055]],
	["mac-activity", "showcase-mac.png", [600, 100, 920, 700]],
];

const source = process.argv[2];
if (!source) {
	console.error("Usage: bun scripts/make-feature-crops.mjs <source dir>");
	process.exit(1);
}
const out = new URL("../public/download/features/", import.meta.url).pathname;
await mkdir(out, { recursive: true });
for (const [name, file, [left, top, width, height]] of crops) {
	const info = await sharp(join(source, file))
		.extract({ left, top, width, height })
		.webp({ quality: 90 })
		.toFile(join(out, `${name}.webp`));
	console.log(`${name}.webp ${info.width}x${info.height} ${info.size} B`);
}
