# Release and rollback

The CI gate is `.github/workflows/verify.yml` (install, audit, Biome, types,
tests, routes, build) plus `.github/workflows/e2e.yml`. Response headers,
proxy rules and the build contract are pinned by
`tests/deployment-contract.test.ts` and `tests/vercel-build.test.ts`. This page
holds the calls those checks can't make. The release owner makes them.

## Stop conditions

Don't merge or promote while any of these holds:

- a check is red or didn't run on the candidate commit;
- a money flow can report a possibly broadcast transaction as a retry-safe
  failure;
- a provider mode shown as supported has no real-browser evidence;
- Preview and Production share a `CWI_REDIRECT_SECRET`;
- `1satwallet.com` and `www.1satwallet.com` serve different releases (or `www`
  doesn't redirect to the apex);
- a storage or Convex schema change isn't backward compatible through the
  rollback window, or has no restore rehearsal;
- a blocked capability is described as available in the UI or release notes.

A smaller surface may ship only when the unfinished capability is actually
hidden or rejected, the release notes name it, and no money or security
invariant is waived.

## Environment

- `NEXT_PUBLIC_` values are compiled into the browser and are never secrets.
- Preview and Production get distinct long random `CWI_REDIRECT_SECRET`s and
  their own Convex deployments. The owner enters or rotates secrets; never
  print, pull (`vercel env pull`) or paste their values anywhere.
- Production is public. Preview protection is an explicit, recorded choice.
- Domains, aliases and DNS are release-owner operations.
- A nonce-based CSP forces dynamic rendering, so it needs a rendering and
  wallet-connectivity review first.

## Before promotion

- On the candidate's Preview: create, import and unlock a wallet, connect an
  external provider, and run hosted CWI iframe and redirect approve and deny.
- Record, in the release issue: the candidate and previous known-good Git SHAs,
  their immutable Vercel deployment IDs, the current apex and `www` alias
  targets, and the rollback owner.
- After promotion, smoke both production hostnames read-only: the deployment
  matches the merged SHA, Production is public, CWI pages and APIs are
  `private, no-store`, and a valid CWI preflight reflects only its origin.
- Evidence holds fixed diagnostic codes, correlation IDs and redacted context
  only. Don't paste raw console output: `reportFailure` logs the original error.

## Review

Someone must review money safety, hosted CWI, storage migration and the
disabled-capability list, not only how the UI looks. Quality tools (Shadscan,
React Doctor) are evidence that needs a disposition, not a pass/fail score.
Funded checks use low-value release-test wallets; production fund movement
needs the owner's yes.

## Rollback

Restore traffic first (`vercel rollback` to the recorded previous deployment,
or alias both hostnames to it), then make Git match with a revert PR. Never
force-push or reset `main`. Keep the failed deployment and its logs. Then
check both aliases, let in-flight CWI requests and codes drain or expire (five
minutes), and run a fresh approve and deny exchange against the restored
deployment.

A rollback does not undo broadcast transactions, on-chain permissions,
IndexedDB migrations, remote wallet-storage writes or Convex data. Each needs
its own recovery plan; never retry an ambiguous payment. A browser migration
must keep old-readable data until the rollback window closes, or promotion
stops. Keep old Convex fields and readers until both deployments are safe.
