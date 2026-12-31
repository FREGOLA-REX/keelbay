<p align="center">
  <img src="docs/assets/logo.svg" width="92" alt="Keelbay logo">
</p>

<h1 align="center">Keelbay</h1>

<p align="center">
  <b>Run Codex, Claude Code, and Antigravity side by side — each in its own Git worktree, with independent blind review and local memory you control.</b>
</p>

<p align="center">
  <a href="https://github.com/FREGOLA-REX/keelbay/actions/workflows/ci.yml"><img src="https://github.com/FREGOLA-REX/keelbay/actions/workflows/ci.yml/badge.svg?branch=main" alt="CI"></a>
  <img src="https://img.shields.io/badge/version-1.1.1-d87243" alt="Keelbay 1.1.1">
  <img src="https://img.shields.io/badge/node-%E2%89%A5%2022.13-45977e?logo=nodedotjs&logoColor=white" alt="Node 22.13 or later">
  <img src="https://img.shields.io/badge/TypeScript-strict-5887b7?logo=typescript&logoColor=white" alt="TypeScript strict">
  <img src="https://img.shields.io/badge/UI-native%20TS%20%C2%B7%200%20frameworks-272e31" alt="Native TypeScript UI">
  <img src="https://img.shields.io/badge/platform-macOS%20%7C%20Linux-899095" alt="macOS and Linux">
  <a href="LICENSE"><img src="https://img.shields.io/badge/license-MIT-272e31" alt="MIT license"></a>
</p>

<p align="center">
  English · <a href="README.zh-CN.md">简体中文</a>
</p>

<p align="center">
  <img src="docs/assets/demo.gif" width="900" alt="Keelbay interactive workbench: Workspace overview, Delivery and live Git Worktree Diff, side-by-side Reader, read-only Ask Aside, live streaming multi-host Room, Flow graph, and governed Learning proposals">
</p>

<details>
<summary><b>Watch full 1080p interactive walkthrough (49s HD video)</b></summary>

https://github.com/user-attachments/assets/fc3fd969-8743-426d-b407-74a05660b664

</details>

Codex implemented the patch in one terminal. Claude Code reviewed it in another. Tomorrow you open Antigravity. Without a shared local workspace, you are stuck copy-pasting diffs, chasing stale reviews, and re-explaining decisions.

**Keelbay** spawns the official coding CLIs already installed on your machine inside one local-first workspace. It never reads, extracts, stores, or proxies your OAuth tokens, while adding **isolated Git Worktrees**, **independent blind review pinned to exact file hashes**, **governed local memory**, and **evidence-gated self-improvement**.

[30-second demo](#30-second-interactive-demo) · [Why Keelbay](#why-keelbay) · [Compare](#how-keelbay-compares) · [Screenshots](#screenshots) · [How it works](#how-it-works) · [Measured impact](#measured-impact) · [MCP](#connect-mcp) · [Docs](#documentation)

---

## 30-second interactive demo

Requires **macOS or Linux** and **Node.js 22.13+** (Node 24 recommended). Try the full workbench immediately with zero API keys or account setup. It comes preloaded with a real local Git worktree diff, blind review verdict, grounded Ask Aside, and live Adopt/Withdraw learning proposals:

```bash
git clone https://github.com/FREGOLA-REX/keelbay.git
cd keelbay
npm ci
npm run demo
```

Keelbay starts on <http://127.0.0.1:8787> using an isolated demo directory (`~/.keelbay/demo`) and opens your browser automatically (pass `-- --no-open` for headless use). Press `Ctrl+C` to stop.

Ready to connect your own live **Codex**, **Claude Code**, or **Antigravity** sessions?

```bash
npm run up
```

Your real workspace data stays strictly local in `~/.keelbay` (`KEELBAY_HOME`). See the [Getting Started Guide](docs/GETTING-STARTED.md) for offline package installs and optional Apple Silicon MLX semantic reranking.

## Why Keelbay

- **Isolated Git Worktrees by default.** Every agent step works on its own branch and folder so parallel edits never collide, dirty worktrees are protected from accidental cleanup, and live syntax-highlighted diffs stay right beside the deliverables.
- **Independent blind review on the exact bytes.** A separate reviewer inspects the full original files and signs off on exact SHA-256 content hashes rather than rubber-stamping or rewriting files. Stale edits are rejected automatically, and shareable Audit Markdown summaries redact secrets.
- **Delivery-first workbench without popup clutter.** Inspect deliverables, human-readable structured verdicts, live Git diffs, side-by-side Reader tabs, and read-only **Ask aside** questions in one workspace view. Built in pure native TypeScript with zero frontend frameworks, keyboard-first navigation (`⌘K`, `1`–`4`), and full zoom support up to `400%` and `320px` mobile.
- **Honest live streaming progress.** Watch real host output and tool progress stream live as agents work, with synchronized room seat counters and instant disconnect teardown. When a host emits no progress, Keelbay never fabricates status.
- **Governed local memory with one-click forget.** Search authorized project history locally in milliseconds with SQLite full-text search and optional Apple Silicon MLX reranking. Forget any memory in one click: Keelbay purges SQLite, FTS5, and WAL rows and leaves only an HMAC tombstone so deleted entries cannot be queried or silently revived.
- **Self-improvement you actually control.** Personal checklists and team handoff rules must prove net gains on held-out replays and sandboxed safety checks before they ever reach you, and nothing activates until you explicitly click **Adopt** (or **Withdraw** anytime).

<details>
<summary>Under the hood: protocols, guarantees &amp; architecture details</summary>

- **Worktrees**: Managed per-step lifecycle (`ensure-managed` / `cleanup-managed`), per-repo `gitRefLock`, `O_NOFOLLOW` symlink guards, and UTF-8-safe paginated diffs.
- **Review &amp; Access**: Fail-closed `409 stale_input` / `409 stale_cursor` fencing, per-turn scoped MCP authorization, `<= 220`-line redacted `audit-markdown` export, and HMAC tombstone revocation guards (SQLite/FTS5/WAL purge).
- **Streaming &amp; Storage**: Dual-lane SSE (Lane-1 authoritative bus deltas + Lane-2 transient host frames with `3 s` heartbeats and `7.5 s` sliding watchdog), `retrieval-index/v6`, and SQLite WAL monotonic schema-version guard.
- **RSI Verification**: Deterministic 4-bucket replay selection, exact Acklam OBF sequential alpha-spending, 2×2 rule ablation, and macOS Seatbelt / Linux `bwrap` deny-default sandbox guards. See [Architecture](docs/ARCHITECTURE.md) and [Security Model](docs/SECURITY-MODEL.md).

</details>

## How Keelbay compares

| Capability | Keelbay | Worktree UIs &amp; Orchestrators (T3 Code, Orca, Multica) | Single-Agent CLI Tabs | Cloud Multi-Agent Platforms | IDE Multi-Tab Chat |
| --- | :---: | :---: | :---: | :---: | :---: |
| **Keep native Codex / Claude / Antigravity accounts locally** | Yes | Yes (varies by host) | Yes | Cloud proxy / API keys | Single vendor |
| **Managed Git Worktree isolation + live diff + dirty-tree protection** | Built-in | Built-in (core focus) | Manual | Remote containers | Shared working tree |
| **Independent blind review pinned to exact SHA-256 content hashes** | Fail-closed (`409 stale_input`) | Human diff / board review | None | Prompt/workflow-based | None |
| **Local-first SQLite memory with one-click SQLite/FTS5/WAL purge** | Built-in + revival guard | Session / board state | Per-session only | Vendor cloud storage | Workspace chat history |
| **Evidence-gated self-improvement with sandboxed safety checks** | 4-bucket replay + OS sandbox | Out of scope | None | Manual / unverified prompts | Static rules files |
| **Runtime architecture &amp; memory footprint** | Pure native TS · `160.8 MiB` daemon RSS at 100k msgs (reuses your browser) | Electron / Next.js / multi-runtime stacks | Terminal-only | Cloud-hosted | Full IDE |

> **How Keelbay differs from T3 Code, Orca, and Multica:** T3 Code focuses on thread-level worktree/diff GUIs, Orca on desktop plus remote SSH/mobile fleet scheduling, and Multica on shared team boards. **Keelbay focuses on what happens after an agent writes code**: cross-host exact-byte SHA-256 blind review, governed SQLite memory (`5/10 → 9/10` formal delivery accuracy, `-53.1%` tool calls on `N=10` paired evals) with one-click purge + revival blocking, and OS-sandboxed Dual-Layer RSI inside a zero-framework native TypeScript daemon (`160.8 MiB` daemon RSS at 100k messages, `190 ms` crash recovery).

## Screenshots

Supports **English / 简体中文**, **System / Light / Dark** themes, keyboard-first navigation, and responsive layouts from `1440px` desktops down to `400%` zoom and `320px` mobile.

<table>
  <tr>
    <td width="50%"><img src="docs/assets/delivery.png" alt="Zero-modal Delivery and Live Git Worktree Diff workbench with side-by-side Reader"></td>
    <td width="50%"><img src="docs/assets/aside-reader.png" alt="Dark Mode Delivery workbench with read-only Ask Aside grounded citations"></td>
  </tr>
  <tr>
    <td align="center"><b>Delivery, Live Worktree Diff &amp; Side-by-Side Reader</b></td>
    <td align="center"><b>Read-Only Ask Aside &amp; Grounded Citations (Dark Mode)</b></td>
  </tr>
  <tr>
    <td width="50%"><img src="docs/assets/workspace.png" alt="Workspace overview with Needs you, Projects, active Worktrees, and connected hosts"></td>
    <td width="50%"><img src="docs/assets/room.png" alt="Multi-host Room with synchronized live streaming turn counts and active seat meters"></td>
  </tr>
  <tr>
    <td align="center"><b>Workspace Overview &amp; Needs You</b></td>
    <td align="center"><b>Multi-Host Room with Live Streaming (Synchronized Seats)</b></td>
  </tr>
  <tr>
    <td width="50%"><img src="docs/assets/learning.png" alt="Governed Memory and verified RSI proposals with Adopt and Withdraw controls in Dark Mode"></td>
    <td width="50%"><img src="docs/assets/flow.png" alt="Flow timeline, unclipped Thread map, and delivery inbox trace in Dark Mode"></td>
  </tr>
  <tr>
    <td align="center"><b>Governed Memory &amp; Verified RSI Proposals (Adopt / Withdraw)</b></td>
    <td align="center"><b>Flow Graph, Timeline &amp; Delivery Trace (Dark Mode)</b></td>
  </tr>
</table>

## How it works

<p align="center">
  <img src="docs/assets/how-it-works.svg" width="900" alt="How Keelbay works: Codex, Claude Code, and Antigravity connect through the local 127.0.0.1 daemon with isolated Git worktrees, SHA-256 blind review, and governed memory to the zero-framework native TypeScript workbench">
</p>

Read the full technical deep-dive in [Architecture](docs/ARCHITECTURE.md) and [Security Model](docs/SECURITY-MODEL.md).

## Measured impact

<p align="center">
  <img src="docs/assets/benchmarks.svg" width="900" alt="Keelbay Measured Impact: internal Dual-Layer RSI 8/32 to 32/32 and 30/30 held-out, Governed Memory 5/10 to 9/10 (N=10 paired eval) with -53.1% tool calls, Local MLX 18/18 and 8/8 Top-1 with 0 false positives, and 160.8 MiB daemon RSS at 100k messages">
</p>

All benchmarks were measured under fixed permissions, independent grading, and quiet-host local runs. See [Benchmarks &amp; Verification](docs/BENCHMARKS.md) for full methodology and denominators:

| Area | Scope | Measured Outcome |
| --- | --- | --- |
| [Dual-Layer Self-Improvement](docs/BENCHMARKS.md#dual-layer-self-improvement) | Internal benchmark: 32 primary tasks + 7 controls (Set A); 30 held-out paired tasks (Set B) | Task pass rate **8/32 (single model) / 16/32 (fixed team) → 32/32** (`7/7` controls); **30/30** held-out paired wins with **-26.4% model calls** |
| [Governed Memory &amp; Delivery Quality](docs/BENCHMARKS.md#memory-and-governance) | 14 live-model scenarios (60 primary runs) + revocation checks | Formal delivery accuracy **5/10 → 9/10** (small paired cohort, `N=10`), tool calls **-53.1%**, bytes read **-71.8%**, input tokens **-27.6%**, **2/2** purge + HMAC revocation |
| [Local MLX Semantic Retrieval](docs/BENCHMARKS.md#local-mlx-semantic-retrieval) | 44 queries across holdouts &amp; negative controls (Apple Silicon) | **18/18** &amp; **8/8** Top-1 on holdouts, **0** false matches on unrelated queries |
| [Local-First Speed at Scale](docs/BENCHMARKS.md#runtime-performance) | Quiet-host native TS daemon: 100k-msg store &amp; 102.4k-msg + 500-work cold runs | **160.8 MiB** daemon RSS at 100k msgs (`37.4 MiB` V8 heap; `156–169 MiB` across 102.4k + 500 works), **-95.9%** incremental snapshot (`1–2 ms`), HTTP send P95 **14.8–18.6 ms** (live daemon HTTP P95 **2.07 ms**), SSE P95 **6.9–8.1 ms** |

## Connect MCP

Generate client configuration with `keelbay-mcp --print-config` (installed) or `npm run mcp:config` (from source). Every MCP call is re-authorized per session, binding epoch, and turn by the local daemon.

<details>
<summary>Available MCP tool groups</summary>

| Area | Tools |
| --- | --- |
| Rooms &amp; messaging | `keelbay_room`, `keelbay_inbox`, `keelbay_send` |
| Work, review &amp; handoff | `keelbay_work_list`, `keelbay_work_get`, `keelbay_work_start`, `keelbay_plan_set`, `keelbay_work_open`, `keelbay_work_submit`, `keelbay_work_accept`, `keelbay_handoff_brief`, `keelbay_aside_ask`, `keelbay_audit_projection`, `keelbay_worktree_diff` |
| Search &amp; originals | `keelbay_unified_search`, `keelbay_search`, `keelbay_read`, `keelbay_work_episodes`, `keelbay_trace_resolve` |
| Files &amp; handoffs | `keelbay_artifact_get`, `keelbay_artifact_put`, `keelbay_handoffs`, `keelbay_handoff_update` |
| Memory, RSI &amp; guards | `keelbay_memory_search`, `keelbay_memory_propose`, `keelbay_individual_assets`, `keelbay_individual_review`, `keelbay_learning_guard_register` |
| Results &amp; releases | `keelbay_work_results` (owner), `keelbay_work_releases` (authorized coordinators) |

</details>

## Roadmap

Contributions, RFCs, and PRs are warmly welcome across upcoming milestones:

- [x] **v1.1.1** — Isolated Git Worktrees, exact SHA-256 blind review, zero-framework native TS UI (`160.8 MiB` daemon RSS at 100k messages), governed local memory with one-click SQLite/FTS5/WAL forget, Dual-Layer RSI & Linux `bwrap` / macOS Seatbelt OS sandboxing
- [ ] **Additional Coding Agent Host Adapters** — First-class native bridges for OpenCode, Aider, Gemini CLI, and Cursor CLI alongside Codex, Claude Code, and Antigravity *(PRs welcome)*
- [ ] **One-Command Global CLI Package (`npx keelbay`)** — Published npm package and Homebrew tap for zero-clone onboarding
- [ ] **Shareable Team Playbook & Guardrail Packs** — Portable, reviewable policy/checklist bundles that teams can version and verify through Keelbay's replay gate *(RFC & PRs welcome)*
- [ ] **IDE & Terminal Status Companions** — Lightweight status bar / CLI watchers for active worktrees, pending blind reviews, and `Needs you` approvals *(Good first PRs)*

Interested in helping? Check [`help wanted`](https://github.com/FREGOLA-REX/keelbay/labels/help%20wanted) issues, share ideas in [Discussions](https://github.com/FREGOLA-REX/keelbay/discussions), or read [CONTRIBUTING.md](CONTRIBUTING.md).

## Documentation

- [Getting Started](docs/GETTING-STARTED.md) — 30-second demo, connecting live hosts, offline packaging, and optional local MLX setup
- [Architecture](docs/ARCHITECTURE.md) — local daemon, SQLite store, Git Worktrees, dual-lane SSE, and zero-framework UI
- [Benchmarks &amp; Verification](docs/BENCHMARKS.md) — runtime latency/RSS, RSI evaluations, memory governance, and automated test suite methodology
- [Security Model](docs/SECURITY-MODEL.md) — fail-closed access control, blind review invariants, SQLite/FTS5/WAL purge + HMAC revocation, and OS sandboxing
- [Changelog](CHANGELOG.md) · [Contributing](CONTRIBUTING.md) · [Security Policy](SECURITY.md)

## Development

```bash
npm run typecheck && node scripts/check-imports.mjs && npm test && npm test -w @keelbay/web && npm run build -w @keelbay/web
```

Workspace packages: [`packages/core`](packages/core) (messaging, SQLite storage &amp; shared version), [`packages/adapters`](packages/adapters) (Codex / Claude Code / Antigravity host bridges &amp; worktree leases), [`packages/daemon`](packages/daemon) (access control, Work, Git Worktrees, Memory &amp; RSI), [`packages/mcp`](packages/mcp) (MCP server), [`apps/web`](apps/web) (zero-framework native TypeScript workbench).

## Related Local-First Projects

- [**RAQS**](https://github.com/FREGOLA-REX/RAQS) — Local multi-agent quantitative research studio with bitemporal PIT replay, Qlib ↔ Backtrader Cerebro parity (`2.3e-8`), and 9-layer OS sandboxing (Apache-2.0).

## License

[MIT](LICENSE)
