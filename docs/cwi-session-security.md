# Hosted CWI session security

The hosted bridge relays BRC-100 calls between the iframe and the wallet tab
over a `BroadcastChannel`, inside a v3 envelope scoped to the tuple
`(sessionId, sessionToken, browserOrigin, originator, leaderId)`
(`lib/cwi/relay.ts`, `lib/cwi/bridge.ts`). In-flight requests fail on leader
loss and are never replayed, because a wallet operation may already have had a
side effect.

## Unresolved same-origin threat

`BroadcastChannel` delivers every message to every participant on the wallet
origin, so a passive same-origin participant sees the session capability and
the whole tuple and can then forge a request, permission decision or response
that passes the tuple checks. The capability stops blind forgery only; it is
not authentication when same-origin participants are untrusted.

Unauthenticated ECDH plus AES-GCM is not enough: an active same-origin
participant can replace the handshake and sit in the middle. Web Locks
leadership is coordination, not identity: anyone on the origin can request the
lock.

The fix needs a trust anchor outside the channel:

1. Enroll a wallet-relay signing key with a trusted 1Sat service at built-in
   wallet setup; signing stays behind the unlocked-wallet boundary.
2. The iframe makes an ephemeral P-256 ECDH key and a challenge.
3. The leader tab makes its own ephemeral key and signs both public keys, the
   challenge, the full browser origin, the canonical FQDN, the session ID and
   the leader ID.
4. The iframe checks a server-signed enrollment assertion against a 1Sat key
   pinned in the app, then the transcript signature.
5. Both sides derive directional AES-GCM keys with HKDF and use a strictly
   increasing counter as additional data. Replay, gaps, wrong direction or a
   failed tag end the session.
6. Rotation, revocation, expiry, leader takeover and recovery all need a new
   signed transcript. No plaintext path remains.

Until then hosted CWI is experimental, and OPL-3958 and OPL-4005 stay open.

The connect window (`cwi-window.md`) does not use the shared channel, so this
threat does not apply to it.
