/**
 * Audio Theme Constants
 *
 * Subtle, minimal UI sounds for the 1Sat wallet.
 * All sounds should be non-intrusive and refined.
 *
 * Sound Design Philosophy:
 * - Soft, clean digital tones
 * - Short durations (< 0.5s feel)
 * - Low volume: taps stay quiet (about 0.06 - 0.15 of full level, files at half amplitude)
 * - Premium, subtle feedback
 */

export const SOUNDS = {
	// Navigation & Menu
	click: "/sounds/click.mp3", // Soft tap for menu items, sidebar navigation

	// Feedback
	success: "/sounds/success.mp3", // Copy success, sync done
	payChime: "/sounds/pay-chime.mp3", // Broadcast payment complete
	error: "/sounds/error.mp3", // Validation error, transaction failed

	// Existing sounds (trade system)
	alert: "/sounds/alert.mp3", // Trade request notification
	dialog: "/sounds/dialog.mp3", // Dialog open/close
	decline: "/sounds/decline.mp3", // Negative action
} as const;

export type SoundName = keyof typeof SOUNDS;

/**
 * Default volume levels for each sound category.
 * Keep these low for subtle, non-intrusive feedback. The files in public/sounds are mastered at
 * half amplitude, so these levels are double what they would otherwise be: browsers that honour
 * them play each sound at half of this number, and iPhone Safari, which ignores an audio
 * element's volume, plays every sound at half of full level instead of full.
 */
export const SOUND_VOLUMES: Record<SoundName, number> = {
	click: 0.12, // Very subtle
	success: 0.2, // Slightly more noticeable
	payChime: 0.3, // One-second coin chime
	error: 0.24, // Noticeable but not harsh
	alert: 0.6, // Needs attention
	dialog: 0.24, // Open/close and tab changes
	decline: 0.3, // Moderate
};

/**
 * Sound categories for toggling groups
 */
export const SOUND_CATEGORIES = {
	navigation: ["click"] as SoundName[],
	feedback: ["success", "payChime", "error"] as SoundName[],
	notifications: ["alert", "dialog", "decline"] as SoundName[],
} as const;
