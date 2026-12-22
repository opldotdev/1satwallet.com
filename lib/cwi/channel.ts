/** The part of `BroadcastChannel` the relay and the bridge use. */
export type CWIChannel = Pick<
	BroadcastChannel,
	"postMessage" | "addEventListener" | "removeEventListener" | "close"
>;

/**
 * A `BroadcastChannel` that never leaves this page. The connect window runs
 * the bridge and the wallet in one document, so their messages must not reach
 * other tabs: `open` returns one end, and a message goes to every other end.
 *
 * Messages are handed over by reference. They were already copied when they
 * crossed from the app, and are copied again on the way back.
 */
export function createLocalChannel(): { open: () => CWIChannel } {
	const ends = new Set<EventTarget>();
	return {
		open: () => {
			const end = new EventTarget();
			ends.add(end);
			return {
				addEventListener: end.addEventListener.bind(end),
				removeEventListener: end.removeEventListener.bind(end),
				postMessage: (data: unknown) => {
					queueMicrotask(() => {
						if (!ends.has(end)) return;
						for (const other of ends) {
							if (other !== end)
								other.dispatchEvent(new MessageEvent("message", { data }));
						}
					});
				},
				close: () => {
					ends.delete(end);
				},
			};
		},
	};
}
