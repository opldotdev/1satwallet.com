import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { readFileSync } from "node:fs";
import { join } from "node:path";
import { describe, it } from "node:test";

const root = process.cwd();
const read = (path: string) => readFileSync(join(root, path), "utf8");
type PlaybackCases = typeof import("./fixtures/sound-playback");

// Give each case a fresh browser stub and audio singleton.
function runPlaybackCase<Case extends keyof PlaybackCases>(
	name: Case,
	...args: Parameters<PlaybackCases[Case]>
) {
	const result = spawnSync(
		process.execPath,
		[
			"-e",
			`const cases = await import("./tests/fixtures/sound-playback.ts");
			await cases[${JSON.stringify(name)}](...${JSON.stringify(args)});`,
		],
		{ cwd: root, encoding: "utf8", timeout: 10_000 },
	);
	if (result.error) throw result.error;
	assert.equal(result.status, 0, result.stderr);
}

// Exercise deferred audio with browser stubs; never play through the test machine.
describe("Web Audio sound playback", () => {
	it("bundles a dedicated chime while clipboard retains success", async () => {
		const { SOUNDS, SOUND_VOLUMES } = await import("@/lib/sounds");
		assert.equal(SOUNDS.payChime, "/sounds/pay-chime.mp3");
		assert.equal(SOUND_VOLUMES.payChime, 0.15);
		assert.ok(
			readFileSync(join(root, "public", SOUNDS.payChime)).length > 1000,
		);
		assert.match(
			read("hooks/use-copy-with-sound.ts"),
			/successSound = "success"/,
		);
	});

	it("keeps playback non-fatal with mute and volume behavior intact", () => {
		runPlaybackCase("nonFatalPlayback");
	});

	it("initializes Web Audio on first play before the mount effect and keeps playing", () => {
		runPlaybackCase("firstPlay", true);
	});

	it("plays before the mount effect without the user activation API", () => {
		runPlaybackCase("firstPlay", false);
	});

	it("unlocks on confirm without playback, then rechecks mute after decoding", () => {
		runPlaybackCase("paymentChime");
	});

	it("shares one module-level audio context and buffer cache across hooks", () => {
		runPlaybackCase("sharedCache");
	});

	it("retries a failed chime decode on the next confirm", () => {
		runPlaybackCase("retryPaymentChime");
	});
});

describe("sound accessibility preferences", () => {
	for (const muted of [false, true]) {
		it(`keeps reduced motion independent of explicit mute=${muted}`, () => {
			// A fresh process exercises the real module's initial preference read,
			// without sharing sound state with other tests.
			const result = spawnSync(
				process.execPath,
				[
					"-e",
					`
				globalThis.window = {
					matchMedia: () => ({ matches: true }),
					localStorage: { getItem: () => ${muted ? '"1"' : '"0"'} }
				};
				const { isSoundMuted } = await import("./hooks/use-sound-settings.ts");
				if (isSoundMuted() !== ${muted}) process.exit(1);
			`,
				],
				{ cwd: root, encoding: "utf8" },
			);
			assert.equal(result.status, 0, result.stderr);
		});
	}
});

describe("sound levels", () => {
	it("keeps every wallet sound quiet", async () => {
		const { SOUND_VOLUMES } = await import("@/lib/sounds");
		for (const [name, volume] of Object.entries(SOUND_VOLUMES)) {
			assert.ok(volume > 0 && volume <= 0.3, `${name} at ${volume}`);
		}
		assert.ok(SOUND_VOLUMES.click <= 0.06);
		assert.match(
			read("components/sidebar-sound-effects.tsx"),
			/volume = SOUND_VOLUMES\.dialog/,
		);
	});
});
