# Contributing to Keelbay

Thank you for considering contributing to Keelbay!

## Development Setup

Requires **macOS or Linux** and **Node.js 22.13+** (Node 24 recommended).

```bash
git clone https://github.com/FREGOLA-REX/keelbay.git
cd keelbay
npm ci
npm run demo
```

## Verification Before Opening a Pull Request

Run the full local verification suite from the repository root:

```bash
npm run typecheck
node scripts/check-imports.mjs
npm test
npm test -w @keelbay/web
npm run build -w @keelbay/web
```

### Engineering Principles

1. **Local-first & zero-framework UI**: Keep the web workbench in pure native TypeScript with zero frontend framework dependencies, relative `rem` typography (`200%`–`400%` zoom safe), and zero source maps in production bundles.
2. **Fail-closed security boundaries**: Permission checks, worktree path guards, stale-version checks (`409 stale_input`), and memory revocation must fail closed and be backed by automated negative tests.
3. **Isolated test data**: Automated tests and verification scripts must use temporary `KEELBAY_HOME` directories and never read or write the user's real `~/.keelbay` directory.
4. **Honest documentation**: Update the relevant English (`docs/`) and Chinese (`docs/zh-CN/`) docs when changing user-visible behavior or contracts.

## Pull Request Checklist

- [ ] Changes are scoped to a clear problem with unit or integration regression tests.
- [ ] `npm run typecheck`, `node scripts/check-imports.mjs`, `npm test`, `npm test -w @keelbay/web`, and `npm run build -w @keelbay/web` all pass.
- [ ] No personal filesystem paths, credentials, or debug artifacts are committed.
- [ ] Documentation and changelog entries are updated where appropriate.
