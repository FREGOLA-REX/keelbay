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

## Where Contributions Are Most Welcome

Check open [`help wanted`](https://github.com/FREGOLA-REX/keelbay/labels/help%20wanted) and [`good first issue`](https://github.com/FREGOLA-REX/keelbay/labels/good%20first%20issue) issues before starting larger features. High-impact areas include:

- **Host Adapters (`packages/adapters`)**: Native bridges for additional local coding agents (OpenCode, Aider, Gemini CLI, Cursor CLI) preserving each tool's native auth and sandbox.
- **Worktree & Git Ergonomics**: Cross-platform Git edge cases, submodule/monorepo workflows, and diff viewer enhancements.
- **Replay & Guardrail Packs**: Reusable deterministic verifiers and review checklists under Keelbay's OS-sandboxed gate.
- **Lightweight Companion Tooling & Localization**: Terminal status watchers, IDE extensions, and additional UI locales while keeping `apps/web` strictly zero-framework native TypeScript.

## Pull Request Checklist

- [ ] Changes are scoped to a clear problem with unit or integration regression tests.
- [ ] `npm run typecheck`, `node scripts/check-imports.mjs`, `npm test`, `npm test -w @keelbay/web`, and `npm run build -w @keelbay/web` all pass.
- [ ] No personal filesystem paths, credentials, or debug artifacts are committed.
- [ ] Documentation and changelog entries are updated where appropriate.

## License

Keelbay is dual-licensed under the [GNU Affero General Public License v3.0](LICENSE) (`AGPL-3.0-only`) and commercial licenses as described in [NOTICE](NOTICE). By submitting a contribution (such as a pull request, patch, or issue attachment), you represent that you have the right to submit it and grant `FREGOLA-REX` a perpetual, worldwide, non-exclusive, royalty-free, irrevocable copyright and patent license to use, modify, reproduce, distribute, and sublicense your contribution under both `AGPL-3.0-only` and commercial license terms.
