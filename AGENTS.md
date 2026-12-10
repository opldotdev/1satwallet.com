<!-- BEGIN:nextjs-agent-rules -->

## This is NOT the Next.js you know

This version has breaking changes — APIs, conventions, and file structure may all differ from your training data. Read the relevant guide in `node_modules/next/dist/docs/` (resolved from this file's directory; in monorepos the `next` package may not be visible from the repo root) before writing any code. Heed deprecation notices.

This block is written and re-added by `next dev` — verify at `node_modules/next/dist/server/lib/generate-agent-files.js`. Removing it from a diff only re-creates the uncommitted change; committing it with your work keeps the tree clean.

<!-- END:nextjs-agent-rules -->

## Judgment calls

Checks run in CI (`.github/workflows/verify.yml`); `bun test` holds the repo rules. These are the calls no check makes:

- Money paths: never show an invented fee or total. When a send may already have broadcast, don't offer a retry; say the outcome is unknown.
- Local unit and contract tests are not provider, funded or browser certification. Don't describe a flow as certified on their evidence.
- Hosted CWI stays experimental until the transport in `docs/cwi-session-security.md` exists.
- Checks that spend or sign run on testnet or fixtures. Read-only smoke checks against production are fine; mainnet funds, signing and production changes need the owner's approval.
