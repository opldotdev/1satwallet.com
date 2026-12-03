"use client";

import * as Dialog from "@radix-ui/react-dialog";
import { HotkeyManager } from "@tanstack/react-hotkeys";
import { ArrowDownRight, X } from "lucide-react";
import {
	useCallback,
	useEffect,
	useLayoutEffect,
	useRef,
	useState,
} from "react";
import { TESTFLIGHT_URL } from "./links";
import styles from "./showcase.module.css";
import { ShowcaseChapters } from "./showcase-chapters";
import { chapters } from "./showcase-data";

const HASH = "#features";
const stops = ["cover", ...chapters.map((chapter) => chapter.id), "closing"];

export function FeatureShowcase() {
	const [open, setOpen] = useState(false);
	const [active, setActive] = useState("cover");
	const scroller = useRef<HTMLDivElement>(null);
	const closing = useRef(false);
	const currentChapter = useRef(0);
	const scrollSettle = useRef<number | undefined>(undefined);
	const waitForScroll = useRef<(() => void) | null>(null);

	useLayoutEffect(() => {
		if (!open) return;
		return HotkeyManager.getInstance().activateScope("feature-showcase", {
			exclusive: true,
		});
	}, [open]);

	// The dialog follows the #features hash so a link can open it and Back closes it.
	useEffect(() => {
		const sync = () => {
			closing.current = false;
			setOpen(window.location.hash === HASH);
		};
		sync();
		window.addEventListener("popstate", sync);
		return () => window.removeEventListener("popstate", sync);
	}, []);

	const changeOpen = useCallback((next: boolean) => {
		if (next) {
			closing.current = false;
			window.history.pushState({ showcase: true }, "", HASH);
			setOpen(true);
			return;
		}
		// A second close during the exit animation must not go back twice.
		if (closing.current) return;
		setOpen(false);
		if (window.history.state?.showcase) {
			closing.current = true;
			window.history.back();
		} else if (window.location.hash === HASH) {
			const { pathname, search } = window.location;
			window.history.replaceState(null, "", pathname + search);
		}
	}, []);

	const clearScrollSettleTimer = useCallback(() => {
		window.clearTimeout(scrollSettle.current);
		scrollSettle.current = undefined;
	}, []);

	// Reveal chapters once as they enter, and track the midpoint during user scrolls.
	// Runs from a ref callback because Radix mounts the content after open flips.
	const observe = useCallback(
		(root: HTMLDivElement | null) => {
			scroller.current = root;
			if (!root) return;
			const sections = root.querySelectorAll<HTMLElement>("[data-chapter]");
			currentChapter.current = 0;
			setActive(stops[0]);
			let interrupted = false;
			const trackChapter = () => {
				const { top, bottom } = root.getBoundingClientRect();
				const midpoint = (top + bottom) / 2;
				for (const [index, section] of sections.entries()) {
					const box = section.getBoundingClientRect();
					if (midpoint < box.top || midpoint >= box.bottom) continue;
					if (index === currentChapter.current) return;
					currentChapter.current = index;
					setActive(stops[index]);
					return;
				}
			};
			const endScroll = () => {
				clearScrollSettleTimer();
				if (interrupted) {
					interrupted = false;
					trackChapter();
				}
			};
			const extendScroll = () => {
				window.clearTimeout(scrollSettle.current);
				// Also handle jumps that do not move and browsers without scrollend.
				scrollSettle.current = window.setTimeout(endScroll, 150);
			};
			waitForScroll.current = () => {
				interrupted = false;
				extendScroll();
			};
			const onUserScroll = () => {
				if (scrollSettle.current !== undefined) interrupted = true;
			};
			const onScroll = () => {
				// Keep the selection during a jump, then reconcile if the user intervened.
				if (scrollSettle.current !== undefined) extendScroll();
				else trackChapter();
			};
			root.addEventListener("wheel", onUserScroll, { passive: true });
			root.addEventListener("touchmove", onUserScroll, { passive: true });
			root.addEventListener("scroll", onScroll);
			root.addEventListener("scrollend", endScroll);

			let reveal: IntersectionObserver | undefined;
			let height = -1;
			const resize = new ResizeObserver(() => {
				if (height === root.clientHeight) return;
				height = root.clientHeight;
				reveal?.disconnect();
				// Any part in view reveals a chapter, however tall it is.
				reveal = new IntersectionObserver(
					(entries, observer) => {
						for (const entry of entries) {
							if (!entry.isIntersecting) continue;
							(entry.target as HTMLElement).dataset.inview = "true";
							observer.unobserve(entry.target);
						}
					},
					{ root, threshold: 0, rootMargin: `0px 0px ${-height * 0.15}px 0px` },
				);
				for (const section of sections) {
					if (!section.dataset.inview) reveal.observe(section);
				}
			});
			resize.observe(root);
			return () => {
				scroller.current = null;
				waitForScroll.current = null;
				root.removeEventListener("wheel", onUserScroll);
				root.removeEventListener("touchmove", onUserScroll);
				root.removeEventListener("scroll", onScroll);
				root.removeEventListener("scrollend", endScroll);
				clearScrollSettleTimer();
				reveal?.disconnect();
				resize.disconnect();
			};
		},
		[clearScrollSettleTimer],
	);

	const jump = (index: number, back = false) => {
		const root = scroller.current;
		const id = stops[index];
		const target = root?.querySelector<HTMLElement>(`[data-chapter="${id}"]`);
		if (!root || !target) return;
		currentChapter.current = index;
		setActive(id);
		waitForScroll.current?.();
		const reduce = window.matchMedia(
			"(prefers-reduced-motion: reduce)",
		).matches;
		target.scrollIntoView({
			behavior: reduce ? "auto" : "smooth",
			block:
				back && target.getBoundingClientRect().height > root.clientHeight
					? "end"
					: "start",
			inline: "nearest",
		});
	};

	const onKeyDown = (event: React.KeyboardEvent) => {
		const page = event.key === "PageDown" || event.key === "PageUp";
		const forward =
			event.key === "ArrowDown" ||
			event.key === "PageDown" ||
			event.key === "j";
		const back =
			event.key === "ArrowUp" || event.key === "PageUp" || event.key === "k";
		if (!forward && !back) return;
		if (event.metaKey || event.ctrlKey || event.altKey) return;
		const root = scroller.current;
		if (!root) return;
		// Fixed controls are outside the scroller's native keyboard scroll chain.
		const fixed =
			event.target instanceof Element &&
			event.target.closest(`.${styles.close}, .${styles.rail}`);
		if (page) {
			if (fixed) {
				event.preventDefault();
				// Match Chromium's page step, including the smaller overlap on Mac.
				const height = root.clientHeight;
				const minimum = Math.max(1, Math.floor(height * 0.875));
				const distance = navigator.platform.startsWith("Mac")
					? Math.max(minimum, height - 40)
					: minimum;
				root.scrollBy({ top: forward ? distance : -distance });
			}
			return;
		}
		const here = root.querySelector<HTMLElement>(
			`[data-chapter="${stops[currentChapter.current]}"]`,
		);
		if (here) {
			const box = here.getBoundingClientRect();
			const viewport = root.getBoundingClientRect();
			const remaining = forward
				? box.bottom - viewport.bottom
				: viewport.top - box.top;
			if (
				remaining > 4 &&
				(scrollSettle.current === undefined || box.height > root.clientHeight)
			) {
				const letter = event.key === "j" || event.key === "k";
				if (letter || fixed) {
					event.preventDefault();
					if (letter) waitForScroll.current?.();
					const distance = letter ? Math.min(root.clientHeight, remaining) : 40;
					root.scrollBy({ top: forward ? distance : -distance });
				}
				return;
			}
		}
		event.preventDefault();
		jump(
			Math.min(
				stops.length - 1,
				Math.max(0, currentChapter.current + (forward ? 1 : -1)),
			),
			back,
		);
	};

	return (
		<Dialog.Root open={open} onOpenChange={changeOpen}>
			<Dialog.Trigger className={styles.trigger}>
				See everything it does <ArrowDownRight size={14} aria-hidden="true" />
			</Dialog.Trigger>
			<Dialog.Portal>
				<Dialog.Overlay />
				<Dialog.Content
					className={styles.showcase}
					onKeyDown={onKeyDown}
					onOpenAutoFocus={(event) => {
						event.preventDefault();
						scroller.current?.focus();
					}}
				>
					<div ref={observe} className={styles.scroller} tabIndex={-1}>
						<Dialog.Close className={styles.close} aria-label="Close features">
							<X size={20} />
						</Dialog.Close>
						<nav className={styles.rail} aria-label="Feature chapters">
							{chapters.map((chapter, index) => (
								<button
									key={chapter.id}
									type="button"
									aria-label={chapter.eyebrow}
									aria-current={active === chapter.id || undefined}
									onClick={() => jump(index + 1)}
									style={{ "--accent": chapter.accent } as React.CSSProperties}
								/>
							))}
						</nav>
						<ShowcaseChapters
							title={
								<Dialog.Title className={styles.coverTitle}>
									One wallet.
									<br />
									Everything on it.
								</Dialog.Title>
							}
							description={
								<Dialog.Description className={styles.coverLine}>
									Bitcoin, ordinals, tokens, names and identity, on iPhone, iPad
									and Mac.
								</Dialog.Description>
							}
							closing={
								<>
									<h3>Try it.</h3>
									<p>The beta is open on TestFlight. Use a test wallet.</p>
									<div className={styles.closingActions}>
										<a className={styles.primary} href={TESTFLIGHT_URL}>
											Download beta
										</a>
										<Dialog.Close className={styles.back}>
											Back to download
										</Dialog.Close>
									</div>
								</>
							}
						/>
					</div>
					<div className={styles.progress} aria-hidden="true" />
				</Dialog.Content>
			</Dialog.Portal>
		</Dialog.Root>
	);
}
