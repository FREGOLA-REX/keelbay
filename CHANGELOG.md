# Keelbay 1.1.1

[English](README.md) · [简体中文](README.zh-CN.md) · [Benchmarks](docs/BENCHMARKS.md)

## Highlights

- **Interactive 30-second demo & refreshed geometric identity**: Running `npm run demo` launches a self-contained isolated demo workspace (`~/.keelbay/demo`) with real managed Git worktrees, a multi-file diff, an independent blind review verdict, grounded Ask Aside citations, governed memories, and ready-to-review RSI proposals with live **Adopt** and **Withdraw** controls.
- **Single-exit structured conclusion & Aside excerpt formatting**: Shared preview formatting in `apps/web/src/format.ts` renders raw JSON verdict payloads as clean labeled summaries with an expandable raw JSON drawer, strips Markdown tables/headings cleanly, clips prose at sentence or clause boundaries across both Delivery cards and Ask Aside citations, adds full-objective expansion disclosures for long/truncated objectives, and clarifies the 3-tier Chinese delivery status badges (`已完成`, `已验收 · 生效中`, `复核通过`).
- **Room & Flow visual precision**: Unified live-turn state across Room summary (`working`), inspector (`Seats in use`), and `Live turns`; widened Flow Thread map nodes so full host labels never clip; improved horizontal-scroll table layout inside the side-by-side Delivery Reader.
- **Zero-exemption review & access-boundary hardening**: Enforced strict `inlineOnly` and active-version SHA-256 verification on `workfile:` reads, post-`await` authorization re-validation in `AsideService.ask()`, cross-scope live SQLite row redaction + FTS5 purge + polarity-aware HMAC revival guards for revoked multi-line/compound memories across `HandoffBrief` and `AsideService`, fail-closed monotonic SQLite schema-version checks (`CURRENT_SCHEMA_VERSION = 1`) on startup and vault inspection, and strict `409 stale_input` / `409 stale_cursor` fencing.
- **Relative typography scaling, accessibility & live transport resilience**: Migrated all 26 web stylesheets to relative `rem` units (`200%`–`400%` zoom, `320px` mobile, zero horizontal overflow), completed localized `aria-label` coverage and RTL bidi isolation, added `3 s` SSE heartbeats with a `7.5 s` sliding watchdog, and synchronized offline/reconnect indicators across sidebar, banner, and inspector.
- **Progressive on-demand context supply & RSI statistical closure**: Trimmed scoped worker tool schemas to `6–9 KiB`, defaulted agent `keelbay_work_get` to a compact view with explicit history pagination, added UTF-8-safe paginated worktree diffs (`<= 14 KiB`), completed OBF sequential alpha-spending stopping rules and `retrieval-index/v6` CJK-aware deduplication, and unified `KEELBAY_VERSION = "1.1.1"` across CLI, MCP, and workspace packages.

## 中文摘要（1.1.1）

- **30 秒开箱交互演示与全新几何标识**：执行 `npm run demo` 即在隔离演示目录（`~/.keelbay/demo`）启动包含真实托管 Git Worktree Diff、独立盲审裁决、只读旁问引用、受控记忆以及可交互 **采用 / 撤回** 演进提案的完整工作台。
- **交付与旁问单出口结构化排版**：`apps/web/src/format.ts` 统一承接交付卡片与只读旁问引用排版——原始 JSON 裁决自动转为结构化摘要并附可折叠原文，正文按句/分句边界平滑截断，超长/截断工作目标支持原地展开，中文徽章清晰区分 `已完成`、`已验收 · 生效中` 与 `复核通过`。
- **房间、流程图与阅读器体验精修**：统一 `working` 计数、`Seats in use` 席位占用与 `Live turns` 在途流单源投影；拓宽协作流程图节点防止长宿主名截断；优化右侧原件阅读器表格列宽排版。
- **审阅与权限边界零豁免加固**：`workfile:` 严格执行 `inlineOnly` 与现役 SHA-256 校验，`AsideService.ask()` 异步等待后全路径重验权限，撤回复合/多行记忆跨作用域清除 SQLite 活跃明文与 FTS5 索引并写入极性感知 HMAC 防复活守卫，启动与只读巡检统一接入 SQLite 单调 Schema 版本降级守卫。
- **全站相对字号、无障碍与断线自愈**：26 份样式表全量迁移为 `rem`，补齐本地化 `aria-label` 与双向文字隔离，新增 `3 s` SSE 心跳与 `7.5 s` 滑动看门狗。
- **按需渐进供给与 RSI 统计闭环**：单步工具 Schema 压至 `6–9 KiB`，支持精简 `keelbay_work_get` 与 UTF-8 安全分段 Diff，补齐 OBF 顺序检验停机闭环与 `retrieval-index/v6` 简繁去重，全仓统一至 `KEELBAY_VERSION = "1.1.1"`。

---

# Keelbay 1.1.0

- **No-nested-modal delivery-first unified workbench**: Inline Delivery & Diff stage, side-by-side Reader tabs, read-only Ask Aside, full-page Context view, and zero native browser popups (`confirm`/`prompt`/`alert`).
- **Isolated Git Worktrees & Live Diff**: Managed per-step worktrees (`ensure-managed`, virtualized Shiki diff, per-repo `gitRefLock`, dirty-tree protection, and safe `cleanup-managed`).
- **Live Lane-2 Streaming Progress**: UTF-8 safe streaming host output over `/api/events/stream`, attempt-fenced replay, bounded backpressure, and instant teardown on owner revocation.
- **Exact-Version Blind Review & Bounded Audit Export**: Reviewers attest exact `(ref, contentHash)` originals (`409 stale_input` on drift), with read-only `GET /api/works/:id/audit-markdown` exports redacting quoted and unquoted secrets.
- **Governed Memory, Project Trust Policies & OS-Sandboxed RSI**: Controlled `ProjectTrustPolicy`, graph-first `TraceGraphService`, deterministic 4-bucket replay selection, exact Acklam OBF alpha-spending, 2×2 rule ablation, 4-tier ROI gating, and macOS Seatbelt deny-default `NegativeGuard`.

---

# Keelbay 1.0.0

- Initial local-first multi-agent workspace connecting Codex, Claude Code, and Antigravity sessions with explicit permissions, original-bound work items, controlled cross-room result sharing, local FTS5 / optional MLX search, and explicit human adoption for personal methods and team policies.
