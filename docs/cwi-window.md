# The connect window

How a site reaches the built-in wallet in Safari, on every browser on iPhone
and iPad, and in Firefox. An embedded page there can't open a
`BroadcastChannel` to the wallet tab: `requestStorageAccess` covers cookies
only, so the iframe route (`cwi-session-security.md`) ends in
`channel_unavailable` whatever the person allows.

`/wallet/cwi/window?origin=<site>` is the wallet in a window of its own. The
site opens it from a tap (`createWebCWI` in `@1sat/wallet`), the person unlocks
it there, and it answers the site by `postMessage` until it closes. The page
runs the same `CWIBridge` and `CWIRelay` as the iframe route, joined by a
channel that never leaves the page (`lib/cwi/channel.ts`), so permission and
spending prompts are the same ones. `/wallet/cwi` opened as a window goes there
when no unlocked wallet tab answers.

## Rules it keeps

- The site is `event.origin`. The `origin` in the address only says who to
  answer: a message from any other origin is ignored, and every reply names
  that exact origin, so a false claim gets nothing. The page names the site
  only after a message proved it.
- `event.source` must be the opener. An opener that moved to another site has
  another origin and is ignored.
- Nobody may frame the page (`frame-ancestors 'none'` in `proxy.ts`).
- A prompt takes no tap or key until it has been in view, and left alone, for a
  moment, and again when the window comes to the front, so one meant for what
  was there before can't approve it. Enter presses the focused button and
  nothing else, and a key held down never answers.
- The window serves the tab that opened it, read once as the page loads. Another
  tab of the site that finds it by name is told `in-use` and opens its own.
- A reloaded site is a new session, and so is a page that comes back from the
  back-forward cache. Prompts the old page left open are denied, and its calls
  are answered as cut off. A call it left running finishes before the next one starts, and whatever it
  still asks for is denied, never shown as the new page's.
- Locking denies open prompts and ends running and queued calls, also while the
  wallet is still opening. A queued send does not run after the next unlock.
- An id is served once for as long as the window is open.

## Was it sent?

The browser can close, reload or drop the window at any moment. A call cut off
that way fails with `outcomeUnknown` set, in the window (locked, or an error that
doesn't rule out a broadcast) or in the SDK (closed, reloaded, timed out).
Nothing is sent again. The window reports `busy` while the wallet works on
anything, for whatever page, and the SDK neither closes nor reloads it then. A
window that hasn't reported counts as busy unless the page just made it, and so
does one that was asked for something since its last report or has gone quiet.
One that says nothing for a minute is given up and left open; if it was working,
only once a call has run out of time. A window that is locked, or in which someone is setting up a wallet, is
left to them. The site reads
`listActions` by the label it gave the action: the record is written to the
wallet's storage before anything is broadcast, and outlives the window.

## What iPhone Safari does

Seen in Safari on iOS 26.5, in a simulator:

- No page can bring an open tab to the front: `focus()`, a named
  `window.open` and a new fragment all leave it where it is. People switch tabs
  themselves; the site learns when with `needsApproval`. A tab that is closed
  returns to the site, and a new window does come to the front, so a tap on
  connect replaces a wallet tab that is locked.
- The site and its wallet window share one process. The hidden one answered at
  once for over six minutes while the other was in front, and for 40 seconds
  with Safari itself in the background. With a third tab in front both pause,
  and carry on when one of them comes back.
- After a tab switch a page shows without the focus and gets it from the first
  tap, between the press and its click. The prompt guard counts such a
  touch, but not a mouse press.
- Going to another page and back keeps the site's page whole
  (`pageshow` with `persisted`), with its calls still open; they end then.
- A second tab of a site needs a second tap for its own window: Safari opens
  none from the message that says the first is `in-use`.
- After a reload of either page the window and its opener still have each other.
  After the process is killed they don't: the site connects again with a tap,
  and the person unlocks again.

## Size

`CWI_WINDOW_MAX_PAYLOAD_BYTES` holds one request, and all open requests
together, to 32 MiB by the guard's count. A value that appears twice counts
twice, and one that contains itself is refused. Measured with `createAction` and one
picture: 1 MB peaked at 0.3 GB of memory, 2 MB at 0.6 GB, 4 MB at 0.7 GB; the
storage server refused 6 MB (HTTP 413), and 8 MB took 2.6 GB before it timed
out. The channel itself carries far more. The wallet's own work is what a phone
runs out of memory for, so raising the limit starts there. The page can't
respond while the wallet prepares a large transaction.
