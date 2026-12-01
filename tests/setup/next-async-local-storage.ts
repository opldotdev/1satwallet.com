import { AsyncLocalStorage } from "node:async_hooks";

// Next's server modules expect the runtime to expose AsyncLocalStorage on
// globalThis, as Next's own Node runtime does. Without it, once one test file
// loads next/server, Next's guards around crypto, Date and Math.random throw
// "AsyncLocalStorage accessed in runtime where it is not available" in every
// later test that touches them.
(
	globalThis as { AsyncLocalStorage?: typeof AsyncLocalStorage }
).AsyncLocalStorage ??= AsyncLocalStorage;
