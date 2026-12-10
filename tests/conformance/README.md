# WalletInterface conformance boundary

`wallet-actions.test.ts` and `wallet-standard.test.ts` run every BRC-100
method through a direct adapter and through the site's real `CWIRelay`.
`getBalance`, `connect` and `pay` are not BRC-100 methods and are not counted.

What these tests do not certify, and so must not be reported as passing:

- the built-in wallet's funded action lifecycle (needs browser storage, keys,
  funds, prompts and network services);
- desktop, injected (Yours) and native WebView wallets (need the real wallet or
  host; the native one-shot payment session is not a full `WalletInterface`);
- `inputBEEF` spend validity and miner responses;
- permission prompt UI and the permission-token lifecycle;
- browser-enforced multi-origin isolation and a hosted-wallet browser flow;
- live certificate issuance and revocation, and chain-service results.

Add live coverage only with a reproducible funded sandbox or a provider-owned
test adapter.
