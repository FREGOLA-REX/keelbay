# Keelbay Architecture

[Back to README](../README.md) · [简体中文版本](zh-CN/ARCHITECTURE.md)

Keelbay is a local-first, zero-cloud-proxy multi-agent workspace built as a strict TypeScript monorepo with five workspaces and a single authoritative SQLite WAL database.

## Workspace Layout

| Package | Responsibility |
| --- | --- |
| `packages/core` | **Zero-runtime-dependency** message bus (`MemoryBus`), Node 22.13+ built-in `node:sqlite` WAL snapshot & cold/hot delivery store, monotonic schema guard (`CURRENT_SCHEMA_VERSION = 1`), exact `BigInt` fixed-point table aggregation, patch/worktree DTOs, and single-source `KEELBAY_VERSION` |
| `packages/adapters` | Host bridges for Codex CLI, Claude Code CLI, Antigravity ACP, file-inbox transport, per-directory workdir leases, and macOS Seatbelt isolated execution |
| `packages/daemon` | Loopback HTTP & dual-lane SSE server (`127.0.0.1`), owner pairing, access grants & `ProjectTrustPolicy`, Work DAG orchestration, managed Git Worktree registry, `TraceGraphService`, `AsideService`, `AuditProjectionService`, governed Memory, and dual-layer RSI |
| `packages/mcp` | Stdio MCP server (`keelbay-mcp`) enforcing per-session, per-binding-epoch, and per-turn scoped tool authorization |
| `apps/web` | Zero-framework native TypeScript workbench (Delivery & Diff, Reader tabs, Ask Aside, Studio Room, Flow graph, Context & Learning) |

## Authoritative Persistence & Cold/Hot Memory Model

- **SQLite WAL with Fail-Closed Schema Guard**: Every state mutation executes through atomic units of work (`SqliteSnapshotStore`) under an exclusive `WriterLease`. Startup and read-only `inspectVault` preflight checks verify `PRAGMA user_version` and `meta.schema_version` before acquiring locks or creating WAL files.
- **Cold/Hot Delivery Separation**: Active deliveries and a bounded recent terminal window stay in RAM while historical deliveries, receipts, and large context snapshots read transparently on demand via indexed SQLite tables and bounded LRUs — keeping 100k-message resident RSS around `161 MiB`.
- **Per-Host `SupplyProjectionCache`**: Bounded version-keyed cache (`512` entries / `4 MiB`, isolated per `Host` instance with wall-clock `minExpiresAtMs` TTL and async drift checks) eliminates redundant compilation while invalidating immediately on policy, grant, or room trust changes.

## Managed Git Worktrees & Parallel Execution

- Each step in a multi-step Work DAG can bind its own managed Git worktree (`POST /api/worktrees/ensure-managed`) under a dedicated isolation root.
- A per-repository `gitRefLock` serializes ref creation/cleanup while allowing concurrent edits across distinct worktrees via OS-kernel `flock`/OFD `fd 3` workdir leases, with live cross-host crash takeover (`POST /api/worktrees/:id/rebind`) preserving uncommitted edits.
- `WorktreeRegistry` enforces symlink-safe path checks (`O_NOFOLLOW`), rejects `NUL` or out-of-bounds paths, protects dirty or unaccepted worktrees during cleanup, and supports UTF-8-safe paginated diffs (`<= 14 KiB` per page for owner/API inspection, chunked Shiki rendering for the browser).

## Dual-Lane SSE & Incremental Snapshots

Keelbay streams state to browsers over `/api/events/stream` on two cleanly separated lanes:

1. **Lane 1 (Authoritative Bus & Workspace State)**: Cursor-based incremental snapshots (`95.9%` smaller than full snapshots, `1–2 ms` median) plus ordered `BusEvent` deltas with `Last-Event-ID` lossless catch-up and bounded slow-client backpressure (`512` events / `2 MiB`).
2. **Lane 2 (Transient Host Progress)**: Multi-byte UTF-8-safe streaming host text and tool-call frames, filtered by current attempt fence, paired with `3 s` named heartbeats and a `7.5 s` sliding client watchdog. Transient frames never overwrite authoritative deliveries and tear down immediately upon owner disconnect or revocation.

## Zero-Framework Native TypeScript Workbench

- Built directly on DOM APIs, keyed child reconciliation (`syncKeyedChildren`), `WeakMap` HTML caching (avoiding sensitive content duplication on DOM `data-*` attributes), and Vite code-splitting for Shiki, Mermaid, KaTeX, and spreadsheets.
- **Single-exit preview formatting (`apps/web/src/format.ts`)**: Delivery conclusion cards and Ask Aside citations share one formatter that converts JSON verdicts into structured labeled rows with an expandable raw JSON drawer and clips Markdown/prose cleanly at sentence or clause boundaries.
- **Single-source live state**: `getActiveRoomTurns()` and `getActiveRoomSessionIds()` synchronize `working` counts, `Seats in use`, workstation pills, and `Live turns` in real time.
- **Accessibility & Responsive Scaling**: All 26 stylesheets use relative `rem` typography (`200%`–`400%` text zoom and `320px` mobile with zero horizontal overflow), localized `aria-label` coverage on all icon controls, `dir="ltr"` / `unicode-bidi: isolate` bidi isolation on handles and shortcuts, and zero native `alert`/`confirm`/`prompt` popups.
