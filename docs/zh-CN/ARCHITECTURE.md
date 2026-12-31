# Keelbay 运行架构

[返回中文首页](../../README.zh-CN.md) · [English Version](../ARCHITECTURE.md)

Keelbay 是一个本地优先、零云端代理的多 Agent 协作工作空间，采用严格 TypeScript Monorepo 组织为 5 个子包，并以本地 SQLite WAL 作为唯一权威真相源。

## 工作区包职责

| 子包 | 核心职责 |
| --- | --- |
| `packages/core` | **零运行时依赖**消息总线（`MemoryBus`）、Node 22.13+ 内置 `node:sqlite` WAL 快照与冷热投递分层存储、单调 Schema 降级守卫（`CURRENT_SCHEMA_VERSION = 1`）、精确 `BigInt` 定点表格聚合、补丁/工作树 DTO 及单一版本常量 `KEELBAY_VERSION` |
| `packages/adapters` | Codex CLI、Claude Code CLI、Antigravity ACP 宿主桥接、文件收件箱传输、目录互斥租约与 macOS Seatbelt 隔离执行 |
| `packages/daemon` | 回环 HTTP 与双车道 SSE 服务（`127.0.0.1`）、浏览器一次性配对、权限授权与 `ProjectTrustPolicy`、Work DAG 编排、托管 Git Worktree 注册表、`TraceGraphService`、`AsideService`、`AuditProjectionService`、受控记忆与双层 RSI |
| `packages/mcp` | Stdio MCP 服务（`keelbay-mcp`），按会话、绑定代际与回合实时复核工具调用权限 |
| `apps/web` | 零前端框架原生 TypeScript 工作台（交付与高亮 Diff、侧边多标签阅读器、只读旁问、协作房间、流程图与上下文学习面板） |

## 权威持久化与冷热内存模型

- **SQLite WAL 与失败关闭 Schema 守卫**：所有状态变更在排他 `WriterLease` 下通过原子工作单元落盘；启动及只读 `inspectVault` 巡检在加锁或建 WAL 前先校验 `PRAGMA user_version` 与 `meta.schema_version`。
- **投递冷热分离**：活跃投递与最近有界终态窗口常驻内存，历史投递、回执与大上下文快照通过索引表与有界 LRU 透明按需回读，使 10 万条历史消息常驻内存稳定在 `~161 MiB`。
- **按 Host 隔离的 `SupplyProjectionCache`**：有界版本键控缓存（`512` 条 / `4 MiB`，含墙钟 TTL 与异步漂移校验），在策略、授权或房间信任拓扑变化时立即失效。

## 托管 Git Worktree 并行隔离

- 多步工作 DAG 的每一步均可绑定独立托管 Worktree（`POST /api/worktrees/ensure-managed`）。
- 仓级 `gitRefLock` 串行化分支引用变更，同时借助 OS 内核 `flock`/OFD `fd 3` 目录租约实现不同工作树真并行编辑，并支持跨宿主崩溃热改绑（`POST /api/worktrees/:id/rebind`）完整保留未提交改动。
- `WorktreeRegistry` 强制执行符号链接防逃逸（`O_NOFOLLOW`）、`NUL` 与越界拦截、脏树/未验收清理保护及 UTF-8 安全分段 Diff（按需分段 Diff `<= 14 KiB` 供所有者/API 查阅，浏览器分块 Shiki 高亮）。

## 双车道 SSE 与增量快照

`/api/events/stream` 将服务端事件严格分为两条车道：

1. **车道 1（权威业务状态）**：增量游标快照（较全量省 `95.9%`，中位 `1–2 ms`）叠加有序 `BusEvent` 增量，支持 `Last-Event-ID` 无损补放与慢客户端有界背压（`512` 条 / `2 MiB`）。
2. **车道 2（瞬态宿主进度）**：UTF-8 多字节安全的实时文本与工具帧，按当前尝试围栏过滤，配合 `3 s` 命名心跳与 `7.5 s` 客户端滑动看门狗；瞬态帧绝不覆盖权威交付，断连或撤权即刻停流。

## 零框架原生 TypeScript 工作台

- 直接基于原生 DOM API、键控子节点复用（`syncKeyedChildren`）、`WeakMap` 标记缓存（避免敏感内容残留于 DOM `data-*` 属性）以及按需代码分割（Shiki / Mermaid / KaTeX / 表格解析）。
- **单出口预览格式化（`apps/web/src/format.ts`）**：交付结论卡片与只读旁问引用共享唯一格式化出口，自动将 JSON 裁决转为可读结构化行并附可折叠原始 JSON，正文按句/分句边界截断。
- **单源实时状态投影**：`getActiveRoomTurns()` 与 `getActiveRoomSessionIds()` 同步驱动房间 `working` 计数、`已占用席位`、工位状态与 `在途实时进度`。
- **全站缩放与无障碍**：26 份样式表全量采用 `rem` 相对字号（支持 `200%`–`400%` 文本缩放与 `320px` 移动端零横向溢出），图标按钮全覆盖本地化 `aria-label`，句柄与快捷键具备 RTL 双向隔离，全站零原生 `alert`/`confirm`/`prompt`。
