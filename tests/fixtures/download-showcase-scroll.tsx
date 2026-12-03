import assert from "node:assert/strict";
import { GlobalRegistrator } from "@happy-dom/global-registrator";
import { act } from "react";

GlobalRegistrator.register({ url: "http://localhost/download#features" });
const globals = globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean };
globals.IS_REACT_ACT_ENVIRONMENT = true;
let mounted: import("react-dom/client").Root | undefined;
try {
	const { createRoot } = await import("react-dom/client");
	const { FeatureShowcase } = await import(
		"../../app/download/feature-showcase"
	);
	const container = document.createElement("div");
	document.body.append(container);
	const view = createRoot(container);
	mounted = view;
	await act(() => view.render(<FeatureShowcase />));

	const rail = document.querySelector('nav[aria-label="Feature chapters"]');
	const scroller = rail?.parentElement;
	assert.ok(scroller);
	const dots = scroller.querySelectorAll<HTMLButtonElement>("nav button");
	const sections = scroller.querySelectorAll<HTMLElement>("[data-chapter]");
	let scrollTop = 0;
	scroller.getBoundingClientRect = () => new DOMRect(0, 0, 100, 100);
	for (const [index, section] of sections.entries()) {
		section.getBoundingClientRect = () =>
			new DOMRect(0, index * 100 - scrollTop, 100, 100);
		section.scrollIntoView = () => {};
	}
	const activeDot = () => rail?.querySelector('[aria-current="true"]');
	const scrollTo = (top: number) => {
		scrollTop = top;
		scroller.dispatchEvent(new Event("scroll"));
	};

	await act(() => {
		dots[3].click();
		scrollTo(400);
		scroller.dispatchEvent(new Event("scrollend"));
	});
	assert.equal(activeDot(), dots[3]);

	await act(() => {
		dots[2].click();
		scroller.dispatchEvent(new WheelEvent("wheel", { deltaY: 100 }));
		scrollTo(100);
	});
	assert.equal(activeDot(), dots[2]);
	await act(() => {
		scroller.dispatchEvent(new Event("scrollend"));
	});
	assert.equal(activeDot(), dots[0]);

	await act(() => {
		scroller.dispatchEvent(
			new KeyboardEvent("keydown", { key: "ArrowDown", bubbles: true }),
		);
		scroller.dispatchEvent(new Event("touchmove"));
		scrollTo(300);
	});
	assert.equal(activeDot(), dots[1]);
	await act(async () => {
		await new Promise((resolve) => setTimeout(resolve, 180));
	});
	assert.equal(activeDot(), dots[2]);

	await act(() => scrollTo(200));
	assert.equal(activeDot(), dots[1]);

	await act(() => {
		dots[3].click();
		const pageDown = new KeyboardEvent("keydown", {
			key: "PageDown",
			bubbles: true,
			cancelable: true,
		});
		assert.ok(scroller.dispatchEvent(pageDown));
		// Happy DOM does not perform the browser's default Page Down scroll.
		scrollTo(300);
	});
	assert.equal(activeDot(), dots[3]);
	await act(() => {
		scroller.dispatchEvent(new Event("scrollend"));
	});
	assert.equal(activeDot(), dots[2]);
} finally {
	try {
		await act(() => mounted?.unmount());
	} finally {
		delete globals.IS_REACT_ACT_ENVIRONMENT;
		await GlobalRegistrator.unregister();
	}
}
