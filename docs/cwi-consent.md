# Hosted CWI consent

Why the consent rules are what they are. The rules themselves live in
`lib/cwi/consent.ts`, `lib/cwi/color-consent.ts`, `lib/wallet/color-module.ts`
and `lib/wallet/module-identifier-guard.ts`, with tests beside them.

## 1Color (testnet)

The BRC-207 color module keeps no grants of its own and asks the host. A
`p color` basket read is answered by a saved per-app basket grant, or a
prompt that saves one. A `listActions` naming `p color` labels, every send,
signature and relinquish prompt every time and save nothing. These routes are
deliberate:

- **Token handoffs are refused to apps.** For a handoff smaller than a held
  output, the module splits that output first and broadcasts the split through
  the raw wallet, outside the manager's spending limits. Apps can't be allowed
  to trigger that, so only the wallet itself may hand off.
- **App token sends are gated by `color_send`, not the spending prompt.** The
  manager computes an app's spend after the module added token inputs, so the
  spending prompt can under-report a token move. The `color_send` prompt in
  `signAction` is the real gate.
- **The identity key never comes through a protocol.** The manager hands a
  `p ` protocol's `getPublicKey` to the module before its own identity-key
  check, so `identityKey` with any `protocolID` is refused for apps. The same
  holds for the 1Sat modules' `p ` schemes.
- **Apps never read custody records or `p color` labels.** Both name the
  wallet's identity key, and a saved basket grant answers reads with no prompt.
- **Receipts are accepted without a prompt**, but only BRC-162 outputs of a
  supported asset whose basket matches the asset and role, owned by this
  wallet, and admitted and unspent in the overlay. Receiving those can't spend
  or reveal anything.

## Known upstream gaps

- A `p color` `createAction` that fails after the module funded it leaves the
  funded outputs staged until the wallet reopens. Nothing is lost. The fix
  belongs upstream (a failure hook in the manager); don't work around it here.
- This UI is not proof that the BRC-116 lifecycle is production-ready.
  OPL-3993 (grants settle only after token creation), OPL-3994 (revoked caches
  cleared at once) and OPL-4005 (trust-anchored hosted transport) are still
  needed, plus external-provider and funded monthly-rollover certification.
