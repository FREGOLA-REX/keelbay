# Benchmarks & Verification

[Back to README](../README.md) · [简体中文版本](zh-CN/BENCHMARKS.md)

Keelbay separates deterministic offline engineering checks, quiet-host performance benchmarks, and live-model evaluations. Offline tests never count as live model quality claims, and denominators are reported explicitly without pooling across cohorts.

<p align="center">
  <img src="assets/benchmarks.svg" width="900" alt="Keelbay Measured Impact visual benchmark summary">
</p>

## Runtime Performance

Measured on Apple Silicon (`macOS`, Node.js 24, quiet host) with native TypeScript UI and SQLite WAL persistence:

| Benchmark | Workload | Measured Result |
| --- | --- | --- |
| 100k-message resident store (`scripts/bench.ts 100000 --resident --incremental --search`) | 100,000 messages, 10 incremental refreshes, 300 HTTP sends, 300 SSE deliveries, 3,000 receipts | Build throughput **13,338 msg/s**; `accept+persist` **P95 3.6 ms**; 10-refresh RSS **160.8 MiB** (idle+GC **162.7 MiB**, V8 heap **37.4 MiB** — down **-69.4%** from the `526.5 MiB` initial unoptimized baseline); incremental snapshot **82.2 KiB** (**95.9%** smaller, **1–2 ms**); stored page **P95 0.3 ms**; HTTP send **P95 14.8–18.6 ms**; event -> SSE **P95 6.9–8.1 ms** |
| Cold 500-work + 102.4k-message daemon benchmark (3 cold restarts) | 102,400 messages + 500 historical works + 50 sessions + 10 rooms (3 cold runs) | Peak RSS **156.3–168.7 MiB** (post-GC **138.2–143.9 MiB**); unchanged incremental snapshot **2.15–2.59 ms** median |
| Crash recovery, revocation & live multi-host E2E | Dual-instance isolated self-bootstrap (`SIGKILL` recovery + revocation probes) + live 4-call multi-host blind-review run | `SIGKILL` crash recovery **189.9 ms** (**0** duplicate dispatches, **0** lost state; `168 ms` on Node 24 residency audit); instant revocation **2.98 ms** (**0** leaks); live 4-call multi-host E2E **52 s** with **0 retries** (`61,008` tokens) |
| Live daemon end-to-end telemetry | Sustained interactive HTTP + SQLite + SSE + 45-message UI burst + FTS5 search + Ask Aside | Peak RSS **181.3 MiB**; HTTP **P95 2.07 ms**; `POST + SQLite + SSE` roundtrip **P95 5.37 ms**; 45-burst UI render **P95 45.7–48.0 ms**; search **P95 4.30 ms**; Ask Aside **P95 3.14 ms** |
| Progressive context supply budget | Single-step scoped worker tool catalog + paginated diffs | Scoped worker tool schema **8.4 KiB** (`<= 9 KiB`, vs `20.0 KiB` untrimmed); large worktree diff summary **< 4 KiB** with UTF-8-safe `<= 14 KiB` pagination |
| SSE drain backpressure livelock regression (`commit 092f9fe`, `turn-progress-and-sse.test.ts`) | `90 × 60 KiB` loopback TCP saturation followed by 64-message Lane-1 flood on Node 24 (`nodejs/node#66924` workaround active) | Pre-fix: `65 KiB` active snapshot > `64 KiB` `highWaterMark` self-triggered `onDrain` at `droppedFrames = 0` (**12,133** frames, **+469 MiB** heap). Post-fix (`droppedFrames > 0` gate): **354** frames, locked in CI at `heapDeltaMiB < 64` and `healthySnapshots <= 95` |

## Dual-Layer Self-Improvement

Evaluated under fixed authorization boundaries, explicit original reading, and independent grading:

| Cohort | Design | Measured Outcome |
| --- | --- | --- |
| **Set A (Capability Decomposition)** | 32 pre-registered primary tasks across 6 task families + 7 structural controls | Combined individual + team RSI achieved **32/32** formal deliveries vs **8/32** for strong single-model baseline and **16/32** for fixed multi-agent team baseline; **7/7** structural controls passed |
| **Set B (Held-Out Paired Comparison)** | 30 independent held-out tasks (paired runs, evaluated at task level without inflating `N`) | **30/30** paired wins for the combined system with **-26.4%** overall model calls (`212 → 156`) and **-66.7%** single-file calls (first run missed 1 task due to a recorded harness condition; re-verified after single-item repair, both recorded transparently) |

## Memory and Governance

Evaluated across 14 live-model scenarios (60 primary runs), including the 10-task paired Memory Harness M1 cohort (`N=10`), plus deterministic revocation and isolation checks:

- **Formal delivery accuracy (`N=10` paired cohort, Memory Harness M1)**: improved from **5/10** (memory off; `9/10` answer-only) to **9/10** (`auto-hybrid` governed memory; `10/10` answer-only).
- **Context efficiency (`auto-hybrid` vs `off`, same `N=10` paired cohort)**: tool calls **-53.1%**, original bytes read **-71.8%**, input tokens **-27.6%**.
- **Revocation boundary**: **2/2** live revocation scenarios cleared downstream access immediately, redacting active SQLite rows, purging the FTS5 search index, and leaving only a keyed polarity-aware HMAC tombstone to block revival (uncheckpointed SQLite WAL/freelist pages and filesystem layers such as APFS snapshots or SSD wear leveling remain outside userspace redaction).

## Local MLX Semantic Retrieval

Evaluated across 44 queries covering held-out positives and unrelated negative controls on Apple Silicon:

- **Held-out Top-1 precision**: **18/18** and **8/8** across both holdout splits.
- **Negative controls**: **0** false-positive recalls on unrelated queries.
- When local MLX weights are absent, Keelbay falls back transparently to SQLite FTS5 (`retrieval-index/v6`) lexical and exact matching with zero degradation to core collaboration.

## Automated Test Coverage

Reproduce the complete offline engineering suite locally on Node.js `22.13+` or `24`:

```bash
npm run typecheck
node scripts/check-imports.mjs
npm test
npm test -w @keelbay/web
npm run build -w @keelbay/web
```

- **Package & Web Unit Tests (`156` files / `1,555` tests)**:
  - `@keelbay/core`: `19` files / `177` tests
  - `@keelbay/adapters`: `8` files / `109` tests
  - `@keelbay/mcp`: `6` files / `38` tests
  - `@keelbay/daemon`: `122` files / `1,225` tests
  - `@keelbay/web`: `1` file / `6` tests (`apps/web/tests/delivery-conclusion.test.mjs`)
  - End-to-end deterministic path scripts: `scripts/refund-path.mjs` and `scripts/snapshot-path.mjs`
- **No-Nested-Modal Chromium E2E (`npm run test:web`)**: **34** active browser suites (**68** invocations across EN/ZH, Light/Dark, keyboard navigation, CJK IME, `320–1440px` viewports, `200%`/`400%` text zoom, disconnect revocation, and crash recovery).
- **OS Sandbox & Packaging**: **6/6** OS kernel probes verified live on both **macOS Seatbelt** (`sandbox-exec`) and **Linux `bwrap`** (Ubuntu GitHub Actions CI: network denial, read-only mounts, `RLIMIT_CPU` `SIGXCPU`, zero orphans) plus clean empty-cache offline tarball acceptance (`npm run test:package`).
