"use client";

import * as Dialog from "@radix-ui/react-dialog";
import { ArrowDownRight, X } from "lucide-react";
import { useCallback, useEffect, useRef, useState } from "react";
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
	const target = useRef(0);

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

	// Reveal chapters once as they enter, and track the one in view for the rail.
	// Runs from a ref callback because Radix mounts the content after open flips.
	const observe = useCallback((root: HTMLDivElement | null) => {
		scroller.current = root;
		if (!root) return;
		const sections = root.querySelectorAll<HTMLElement>("[data-chapter]");
		// Any part in view reveals a chapter, however tall it is.
		const reveal = new IntersectionObserver(
			(entries) => {
				for (const entry of entries) {
					if (!entry.isIntersecting) continue;
					(entry.target as HTMLElement).dataset.inview = "true";
					reveal.unobserve(entry.target);
				}
			},
			{ root, threshold: 0, rootMargin: "0px 0px -15% 0px" },
		);
		for (const section of sections) reveal.observe(section);

		let current: IntersectionObserver | undefined;
		let height = -1;
		const resize = new ResizeObserver(() => {
			if (height === root.clientHeight) return;
			height = root.clientHeight;
			current?.disconnect();
			// Leave a two-pixel band at the vertical midpoint.
			const inset = Math.max(0, (height - 2) / 2);
			const inBand = new Set<HTMLElement>();
			current = new IntersectionObserver(
				(entries) => {
					for (const entry of entries) {
						const section = entry.target as HTMLElement;
						if (entry.isIntersecting) inBand.add(section);
						else inBand.delete(section);
					}
					const id = inBand.values().next().value?.dataset.chapter;
					if (!id) return;
					target.current = Math.max(0, stops.indexOf(id));
					setActive(id);
				},
				{ root, rootMargin: `-${inset}px 0px -${inset}px 0px` },
			);
			for (const section of sections) current.observe(section);
		});
		resize.observe(root);
		return () => {
			reveal.disconnect();
			resize.disconnect();
			current?.disconnect();
		};
	}, []);

	const jump = useCallback((id: string) => {
		const root = scroller.current;
		const target = root?.querySelector<HTMLElement>(`[data-chapter="${id}"]`);
		if (!root || !target) return;
		const reduce = window.matchMedia(
			"(prefers-reduced-motion: reduce)",
		).matches;
		target.scrollIntoView({
			behavior: reduce ? "auto" : "smooth",
			block: "start",
		});
	}, []);

	const onKeyDown = (event: React.KeyboardEvent) => {
		const forward = event.key === "ArrowDown" || event.key === "j";
		const back = event.key === "ArrowUp" || event.key === "k";
		if (!forward && !back) return;
		if (event.metaKey || event.ctrlKey || event.altKey) return;
		const root = scroller.current;
		const here = root?.querySelector<HTMLElement>(
			`[data-chapter="${stops[target.current]}"]`,
		);
		if (root && here) {
			const box = here.getBoundingClientRect();
			const remaining = forward ? box.bottom - root.clientHeight : -box.top;
			if (remaining > 4) {
				// Arrows scroll natively. Letter keys stop at the chapter edge.
				if (event.key === "j" || event.key === "k") {
					event.preventDefault();
					const distance = Math.min(root.clientHeight, remaining);
					root.scrollBy({ top: forward ? distance : -distance });
				}
				return;
			}
		}
		event.preventDefault();
		target.current = Math.min(
			stops.length - 1,
			Math.max(0, target.current + (forward ? 1 : -1)),
		);
		jump(stops[target.current]);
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
							{chapters.map((chapter) => (
								<button
									key={chapter.id}
									type="button"
									aria-label={chapter.eyebrow}
									aria-current={active === chapter.id || undefined}
									onClick={() => jump(chapter.id)}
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
