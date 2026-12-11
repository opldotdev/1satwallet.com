# CWI redirect contract

The redirect fallback for apps that can't use the hosted iframe. The
validation rules are enforced in `app/api/cwi/` and `convex/cwiAuth.ts` and
pinned by `tests/cwi-redirect-contract.test.ts`.

1. `POST /api/cwi/authorize/init` with an `Origin` header and
   `{ call, args, redirect_uri, state, nonce, code_challenge, code_challenge_method: "S256" }`.
   `call` is a standard BRC-100 method; an omitted `code_challenge_method`
   means `S256`. The reply is
   `{ requestId, authorizeUrl, expiresAt, supportedMethods }`.
2. Send the user to `authorizeUrl`. After an unlock and approval the wallet
   redirects to `redirect_uri` with `?code=…&state=…`. A denial or error
   redirects with `?error=…&error_description=…&error_code=…&state=…`. No
   result is ever put in the URL.
3. `POST /api/cwi/token` with the same `Origin` and
   `{ code, code_verifier, redirect_uri }`. The reply is `{ result }`, or
   `{ error: "invalid_grant", error_description }` when the exchange fails. A
   malformed request gets `{ error }` alone (for example
   `invalid_code_verifier`). A code works once.

Local harness, with the app and Convex running: `bun run cwi:e2e:redirect`
(`scripts/cwi-redirect-e2e.mjs`).
