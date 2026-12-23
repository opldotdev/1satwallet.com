"use client";

import { type ReactNode, useEffect, useRef } from "react";

/** A prompt ignores taps this long, so one meant for what it replaced is lost. */
export const PROMPT_SETTLE_MS = 600;
/** The focus a touch brings arrives within this time. */
const PRESS_FOCUS_MS = 1000;

/**
 * Shows a prompt that takes no tap or key until it has been in view, and left
 * alone, for a moment. The wait starts over when the window comes to the front,
 * since a site can raise it between the two clicks of a double-click, and on
 * every tap or key before then, so rapid ones never run into the prompt.
 *
 * Enter reaches only the control in focus: the asset prompt would take it
 * anywhere in the window as approval. A key held down never answers.
 */
export function SettledPrompt({ children }: { children: ReactNode }) {
	const ref = useRef<HTMLDivElement>(null);
	useEffect(() => {
		const element = ref.current;
		if (!element) return;
		let timer: ReturnType<typeof setTimeout> | undefined;
		// Set on the element: a click right behind the event can't wait for a
		// render.
		const settle = () => {
			element.inert = true;
			clearTimeout(timer);
			if (document.visibilityState === "hidden") return;
			timer = setTimeout(() => {
				element.inert = false;
				// Announces it. Not a button: Enter must not answer by accident.
				// Without scrolling, which would move a long prompt under a tap.
				if (!element.contains(document.activeElement))
					element.focus({ preventScroll: true });
			}, PROMPT_SETTLE_MS);
		};
		// A touch on the settled prompt counts, whatever it does to the focus:
		// after a tab switch, iPhone Safari focuses the page between the touch and
		// its click. A mouse press doesn't: it can come before the focus of a
		// window that a site has just raised.
		let pressedAt = Number.NEGATIVE_INFINITY;
		const onPointer = (event: PointerEvent) => {
			if (!element.inert && event.pointerType === "touch")
				pressedAt = performance.now();
		};
		const onPointerDown = (event: PointerEvent) => {
			if (element.inert) settle();
			else onPointer(event);
		};
		const onFocus = () => {
			if (performance.now() - pressedAt > PRESS_FOCUS_MS) settle();
		};
		const onKeyDown = (event: KeyboardEvent) => {
			const answers = event.key === "Enter" || event.key === " ";
			if (element.inert || (answers && event.repeat)) event.preventDefault();
			if (element.inert || answers) event.stopImmediatePropagation();
			if (element.inert) settle();
		};
		settle();
		window.addEventListener("focus", onFocus);
		document.addEventListener("visibilitychange", settle);
		// Capturing on the window comes before any listener of the prompt's own.
		window.addEventListener("pointerdown", onPointerDown, true);
		window.addEventListener("pointerup", onPointer, true);
		window.addEventListener("keydown", onKeyDown, true);
		return () => {
			clearTimeout(timer);
			window.removeEventListener("focus", onFocus);
			document.removeEventListener("visibilitychange", settle);
			window.removeEventListener("pointerdown", onPointerDown, true);
			window.removeEventListener("pointerup", onPointer, true);
			window.removeEventListener("keydown", onKeyDown, true);
		};
	}, []);
	return (
		<div
			aria-label="Request from the site"
			aria-modal="true"
			className="outline-none"
			inert
			ref={ref}
			role="dialog"
			tabIndex={-1}
		>
			{children}
		</div>
	);
}
