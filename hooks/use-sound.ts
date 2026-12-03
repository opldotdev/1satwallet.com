"use client";

import { useEffect } from "react";
import { isSoundMuted } from "@/hooks/use-sound-settings";
import { SOUND_VOLUMES, SOUNDS, type SoundName } from "@/lib/sounds";

let audioContext: AudioContext | undefined;
let resumed: Promise<void> | undefined;
let listeningForGestures = false;
const buffers = new Map<SoundName, Promise<AudioBuffer | null>>();
const activeSounds = new Map<SoundName, AudioBufferSourceNode>();

function unlockAudio(): AudioContext | undefined {
	if (typeof window === "undefined") return;
	try {
		const AudioContext =
			window.AudioContext ??
			(
				window as Window & {
					webkitAudioContext?: typeof globalThis.AudioContext;
				}
			).webkitAudioContext;
		if (!AudioContext) return;
		audioContext ??= new AudioContext();
		if (audioContext.state !== "running") {
			resumed = audioContext.resume().catch(() => {
				// Playback is skipped if the context is still suspended.
			});
		}
		return audioContext;
	} catch {
		// Audio is optional.
	}
}

function unlockOnGesture(event: Event): void {
	if (!event.isTrusted) return;
	// Touch and pen activate on release. Mouse and keyboard activate on press.
	if (
		event.type === "pointerdown" &&
		(event as PointerEvent).pointerType !== "mouse"
	) {
		return;
	}
	unlockAudio();
}

function loadBuffer(
	context: AudioContext,
	sound: SoundName,
): Promise<AudioBuffer | null> {
	let buffer = buffers.get(sound);
	if (!buffer) {
		buffer = Promise.resolve()
			.then(() => fetch(SOUNDS[sound]))
			.then((response) => {
				if (!response.ok) throw new Error("Audio unavailable");
				return response.arrayBuffer();
			})
			.then((bytes) => context.decodeAudioData(bytes))
			.catch(() => {
				buffers.delete(sound);
				return null;
			});
		buffers.set(sound, buffer);
	}
	return buffer;
}

export function preparePayChime(): void {
	if (isSoundMuted()) return;
	// Resume in the Confirm gesture before the asynchronous wallet request.
	const context = unlockAudio();
	if (context) void loadBuffer(context, "payChime");
}

async function playBuffer(
	context: AudioContext,
	sound: SoundName,
	pending: Promise<AudioBuffer | null>,
	volume: number,
): Promise<void> {
	try {
		const buffer = await pending;
		if (!buffer) return;
		await resumed;
		// Mute can change while the context resumes or audio decodes.
		if (context.state !== "running" || isSoundMuted()) return;
		const source = context.createBufferSource();
		const gain = context.createGain();
		source.buffer = buffer;
		gain.gain.value = Math.max(0, Math.min(1, volume));
		source.connect(gain);
		gain.connect(context.destination);
		source.onended = () => {
			source.disconnect();
			gain.disconnect();
			if (activeSounds.get(sound) === source) activeSounds.delete(sound);
		};
		// Replaying a UI sound restarts it. Payment chimes can play independently.
		activeSounds.get(sound)?.stop();
		source.start();
		if (sound !== "payChime") activeSounds.set(sound, source);
	} catch {
		// Sound playback is non-fatal.
	}
}

export async function playPayChime(
	volume = SOUND_VOLUMES.payChime,
): Promise<void> {
	const payReady = buffers.get("payChime");
	if (!isSoundMuted() && audioContext && payReady) {
		await playBuffer(audioContext, "payChime", payReady, volume);
	}
}

/** Plays UI sounds through a shared browser audio context. */
export function useSound() {
	useEffect(() => {
		if (listeningForGestures) return;
		listeningForGestures = true;
		// Capture activation before click handlers or React effects request sound.
		for (const event of [
			"pointerdown",
			"pointerup",
			"touchend",
			"keydown",
			"click",
		]) {
			window.addEventListener(event, unlockOnGesture, true);
		}
	}, []);

	return { play: playSound, preparePayChime };
}

export const playSound = (sound: SoundName, volumeOverride?: number) => {
	if (isSoundMuted()) return;
	if (sound === "payChime") {
		void playPayChime(volumeOverride);
		return;
	}

	// A caller can play from a gesture before the hook effect is installed.
	// Browsers without userActivation enforce their own autoplay policy.
	const context =
		globalThis.navigator?.userActivation?.isActive === false
			? audioContext
			: unlockAudio();
	if (context) {
		void playBuffer(
			context,
			sound,
			loadBuffer(context, sound),
			volumeOverride ?? SOUND_VOLUMES[sound],
		);
	}
};
