<p align="center">
  <img src="docs/assets/logo.svg" width="92" alt="Keelbay 图标">
</p>

<h1 align="center">Keelbay</h1>

<p align="center">
  <b>让 Codex、Claude Code 与 Antigravity 在本地并肩协作——保留原生持久会话、跨工具共享受控本地记忆、双层自我演进（RSI），并配独立 Git Worktree 与盲审交付闭环。</b>
</p>

<p align="center">
  <a href="https://github.com/FREGOLA-REX/keelbay/actions/workflows/ci.yml"><img src="https://github.com/FREGOLA-REX/keelbay/actions/workflows/ci.yml/badge.svg?branch=main" alt="CI"></a>
  <img src="https://img.shields.io/badge/version-1.1.1-d87243" alt="Keelbay 1.1.1">
  <img src="https://img.shields.io/badge/node-%E2%89%A5%2022.13-45977e?logo=nodedotjs&logoColor=white" alt="Node 22.13 及以上">
  <img src="https://img.shields.io/badge/TypeScript-strict-5887b7?logo=typescript&logoColor=white" alt="TypeScript strict">
  <img src="https://img.shields.io/badge/UI-native%20TS%20%C2%B7%200%20frameworks-272e31" alt="原生 TypeScript 界面">
  <img src="https://img.shields.io/badge/platform-macOS%20%7C%20Linux-899095" alt="macOS 与 Linux">
  <a href="LICENSE"><img src="https://img.shields.io/badge/license-AGPL--3.0-272e31" alt="AGPL-3.0 许可证"></a>
</p>

<p align="center">
  <a href="README.md">English</a> · 简体中文
</p>

<p align="center">
  <img src="docs/assets/demo.gif" width="900" alt="Keelbay 交互式工作台演示：工作空间总览、交付与实时 Git Worktree Diff、右侧阅读器、只读旁问、多宿主实时房间、协作流程图与受控学习提案">
</p>

<details>
<summary><b>观看 1080p 完整真实交互演示视频（49 秒高清）</b></summary>

https://github.com/user-attachments/assets/fc3fd969-8743-426d-b407-74a05660b664

</details>

Codex 在一个终端改完了补丁，Claude Code 在另一个终端做了盲审，第二天你切到 Antigravity 继续推进。如果没有统一的本地协作工作空间，你只能反复复制 Diff、追查旧版本评论并重新解释上下文。

**Keelbay** 直接拉起本机已有的编程 CLI 接入同一个持久化的本地优先工作台：不读取、不提取也不代理你的 OAuth token，保留各自原生账号、会话与沙箱，同时补齐 **持久多宿主会话与隔离 Git Worktree**、**跨会话共享的受控本地记忆**、**经过沙箱与统计门禁验证的双层自我演进（RSI）**，以及 **基于精确文件哈希的独立交付盲审**。

[30 秒交互体验](#30-秒交互体验) · [核心优势](#核心优势) · [方案对比](#方案对比) · [界面预览](#界面预览) · [工作原理](#工作原理) · [实测效果](#实测效果) · [接入 MCP](#接入-mcp) · [文档](#文档)

---

## 30 秒交互体验

需要 **macOS 或 Linux** 以及 **Node.js 22.13+**（推荐 Node 24）。无需任何 API Key 或账号配置即可立即体验完整工作台——内置真实本地 Git Worktree Diff、独立盲审裁决、带原件引用的只读旁问以及可交互的采用/撤回学习提案：

```bash
git clone https://github.com/FREGOLA-REX/keelbay.git
cd keelbay
npm ci
npm run demo
```

Keelbay 会在独立演示目录（`~/.keelbay/demo`）启动 <http://127.0.0.1:8787> 并自动打开浏览器（无头环境可附加 `-- --no-open`），按 `Ctrl+C` 停止。

准备接入你本机已登录的 **Codex**、**Claude Code** 或 **Antigravity** 会话？

```bash
npm run up
```

你的真实工作区数据完全保存在本机 `~/.keelbay`（`KEELBAY_HOME`）。离线安装包构建与可选 Apple Silicon 本地 MLX 语义精排详见 [快速上手指南](docs/zh-CN/GETTING-STARTED.md)。

## 核心优势

- **原生多宿主持久会话 + 隔离 Git Worktree 热接管。** 保留 Codex、Claude Code 与 Antigravity 各自本机原生会话、权限与沙箱，在共享项目房间中无缝接力；每步任务运行在独立分支与 Worktree 中并配 OS 内核目录锁，宿主中途卡死可将脏 Worktree 热改绑给另一宿主续跑，未提交改动零丢失。
- **跨工具共享的受控本地记忆与极性感知遗忘。** 毫秒级本地 SQLite FTS5 与可选 Apple Silicon MLX 精排沉淀项目规范与决策（`N=10` 内部配对评测：正式交付正确率 `5/10 → 9/10`、工具调用 `-53.1%`、输入 Token `-27.6%`）；一键遗忘清除 SQLite 活跃明文与 FTS5 索引，并写入极性及数值阈值感知 HMAC 墓碑防复活。
- **统计门禁双层自我演进（RSI）。** 将自我演进实现为带统计门禁、沙箱验真与单条可回滚的闭环算法（而非启发式改提示词）：从真实协作轨迹提炼个人检查清单与团队路由规则（内部基准 `16/32 → 32/32`、`7/7` 对照通过、留出配对 `30/30`、调用 `-26.4%`），须先过四桶留出回放、OBF 序贯停止与 OS 沙箱校验，支持隔离 **仅试用一次（Try once）**、显式 **采用** 或随时撤销单条规则（**Take back / 撤回**）。
- **交付级独立盲审与同屏阅读工作台。** 编写与审阅分离，支持执行前封存盲审初稿、通读原件并绑定 SHA-256（`409 stale_input`）与跨修订防自审，同屏集成实时高亮 Diff、14 格式阅读器、只读旁问及 Codex 与 Antigravity（Gemini）实时额度查询。
- **如实流式进度与认知权威溯源。** 实时进度与席位占用单源同步、断连即停流；`keelbay_trace_resolve` 严格区分口头自述与已验收事实，逐字锚定用户原话的 `HandoffBrief` 在记忆撤回时自动标脏。
- **零框架原生 TS + 零依赖内核。** 不套 Electron、React 与原生 SQLite 编译依赖（`@keelbay/core` 零运行时 npm 依赖，直用内置 `node:sqlite`），复用现有浏览器，10 万条消息下守护进程常驻仅 `160.8 MiB`，支持 `400%` 缩放与 `320px` 窄屏。

<details>
<summary>技术细节：底层协议、安全门禁与统计机制</summary>

- **零依赖内核与工作树**：`@keelbay/core` **零运行时 npm 依赖**（直用 Node 22.13+ 内置 `node:sqlite`，零原生 SQLite 编译依赖），托管 Worktree（`ensure-managed` / `cleanup-managed`）、OS 内核 `flock`/OFD `fd 3` 租约、跨宿主崩溃热改绑、仓级 `gitRefLock`、`O_NOFOLLOW` 符号链接防护、零执行 `node --check` 语法与 base85 二进制补丁校验，以及面向 Agent 的精确 `BigInt` 表格聚合查询。
- **审阅、策略与权限**：执行前盲审初稿封存、跨修订三维防自审（`sessionId` / 原生 CLI 身份 / 版本化 `AgentIdentity`）、多候选分歧裁决、可执行 YAML `collaboration.md` 防失控预算（`max_wakeups_per_trace`）、`409 stale_input` / `409 stale_cursor` / `409 room_audience_changed` 围栏、按回合授权 MCP（列表/搜索硬限 `16 KiB` 载荷）与 `<= 220` 行脱敏 `audit-markdown` 导出。
- **记忆与实时流**：按调用者独立计算 BM25 统计（零跨房 IDF 侧信道泄露）、项目记忆晋升全局防泄露（`project_local_identifier_detected`）、清除 SQLite 活跃明文与 FTS5 索引 + 带密钥极性/数值阈值感知 HMAC 墓碑、双车道 SSE（剥离思考原文、`3 s` 心跳、`7.5 s` 看门狗）、`retrieval-index/v6` 与 SQLite WAL Schema 单调递增守卫。
- **RSI 验证**：确定性 4 桶回放、精确 Acklam OBF 顺序检验、2×2 规则消融、候选实践清单隔离 `Try once` 试跑、单规则回退与 macOS Seatbelt / Linux `bwrap` 断网拒默认 `NegativeGuard` 沙箱。详见 [运行架构](docs/zh-CN/ARCHITECTURE.md) 与 [安全与权限模型](docs/zh-CN/SECURITY-MODEL.md)。

</details>

## 方案对比

| 能力维度 | Keelbay | Worktree 编排界面（T3 Code / Orca / Multica） | 独立多终端 CLI 标签 | 云端多 Agent 平台 |
| --- | :---: | :---: | :---: | :---: |
| **本地直连自有 Codex / Claude / Antigravity 账号** | **支持（macOS + Linux）** | 支持（随宿主而异） | 支持 | 云端中转 / API Key |
| **托管 Git Worktree + `flock`/OFD `fd 3` 租约 + 崩溃热接管** | **内置** | 内置工作树（无跨宿主崩溃热改绑） | 手工操作 | 远程容器 |
| **绑定精确 SHA-256 哈希的独立盲审 + 跨修订防自审** | **默认拒绝（`409 stale_input`）** | 人工看 Diff / 看板 | 无 | 基于提示词 / 工作流 |
| **本地 SQLite/MLX 记忆 + 清除活跃明文/FTS5 + 极性 HMAC** | **内置（`5/10 → 9/10`）** | 会话 / 看板状态（或静态 `SKILL.md`） | 仅限单会话 | 厂商云端存储 |
| **统计门禁双层 RSI + OS 沙箱 `NegativeGuard`** | **四桶回放 + OBF + Seatbelt/`bwrap`** | 不在定位范围 | 无 | 手动 / 未验证提示词 |
| **运行时栈与内存占用** | **零框架 TS · 0 依赖内核（`node:sqlite`）· 10 万消息守护进程 `160.8 MiB` RSS** | React / Next.js / Electron / Tauri 栈 | 仅终端 | 云端托管 |

> **与 T3 Code、Orca、Multica 的分工差异：** T3 Code 专注线程级 Worktree / Diff 界面，Orca 侧重桌面与远程 SSH / 移动端调度，Multica 面向多人共享看板。**Keelbay 不止于多开工作树标签，而是补齐长期多 Agent 协作的完整本地底座**：原生多宿主持久会话与脏 Worktree 崩溃热接管、跨工具共享的受控本地 SQLite/MLX 记忆（`N=10` 配对评测正式交付正确率 `5/10 → 9/10`、工具调用 `-53.1%`）与极性感知遗忘、OS 沙箱门禁双层自我演进 RSI（`16/32 → 32/32`、留出配对 `30/30`），以及交付级 SHA-256 独立盲审——全部装进零框架、零原生 SQLite 编译依赖的原生 TypeScript 守护进程（10 万消息守护进程常驻 `160.8 MiB`、`190 ms` 强杀恢复）。

## 界面预览

原生支持 **简体中文 / English**、**跟随系统 / 浅色 / 深色** 主题、纯键盘操作以及从 `1440px` 宽屏到 `400%` 文本缩放与 `320px` 窄屏的自适应排版。

<table>
  <tr>
    <td width="50%"><img src="docs/assets/zh-CN/delivery.png" alt="简体中文交付主舞台、实时 Git Worktree Diff、结构化审阅结论与右侧原件阅读器"></td>
    <td width="50%"><img src="docs/assets/zh-CN/aside-reader.png" alt="深色主题简体中文交付工作台与只读旁问引用证据"></td>
  </tr>
  <tr>
    <td align="center"><b>交付、实时 Worktree Diff 与侧边原件阅读器</b></td>
    <td align="center"><b>只读旁问与授权引用证据（深色主题）</b></td>
  </tr>
  <tr>
    <td width="50%"><img src="docs/assets/zh-CN/workspace.png" alt="简体中文工作空间总览、待你决定、活跃工作树与已连宿主"></td>
    <td width="50%"><img src="docs/assets/room.png" alt="多宿主协作工作室，实时流式在途计数与席位占用单源同步"></td>
  </tr>
  <tr>
    <td align="center"><b>工作空间总览与待你决定</b></td>
    <td align="center"><b>多宿主实时协作房间（席位同步 · 英文界面预览）</b></td>
  </tr>
  <tr>
    <td width="50%"><img src="docs/assets/zh-CN/learning.png" alt="深色主题受控记忆与带采用/撤回操作的双层演进提案"></td>
    <td width="50%"><img src="docs/assets/flow.png" alt="深色主题协作流程图、完整无截断节点名与投递追踪"></td>
  </tr>
  <tr>
    <td align="center"><b>已验证的 RSI 演进提案（仅试用一次 / 采用 / 撤回）</b></td>
    <td align="center"><b>协作关系图、时间线与投递追踪（深色 · 英文界面预览）</b></td>
  </tr>
</table>

## 工作原理

<p align="center">
  <img src="docs/assets/zh-CN/how-it-works.svg" width="900" alt="Keelbay 工作原理与完整架构：本机编程 Agent 通过本地 127.0.0.1 守护进程（隔离 Git Worktree、SHA-256 独立盲审、受控记忆与门禁演进）连接至零框架原生 TypeScript 工作台">
</p>

详细系统设计见 [运行架构](docs/zh-CN/ARCHITECTURE.md) 与 [安全与权限模型](docs/zh-CN/SECURITY-MODEL.md)。

## 实测效果

<p align="center">
  <img src="docs/assets/zh-CN/benchmarks.svg" width="900" alt="Keelbay 实测效果：内部双层 RSI 从 8/32 提升至 32/32 且留出配对 30/30、受控记忆正确率 5/10 至 9/10（N=10 配对评测）且工具调用减少 53.1%、本地 MLX 18/18 与 8/8 首位命中且 0 误召回、10 万消息守护进程常驻 160.8 MiB">
</p>

全部数据均在固定权限边界、独立判分与本机空载环境下测得，完整方法与分母详见 [实测基准与验证说明](docs/zh-CN/BENCHMARKS.md)：

| 维度 | 评测范围 | 实测结果 |
| --- | --- | --- |
| [双层自我演进](docs/zh-CN/BENCHMARKS.md#双层自我演进评估) | 内部基准：A 组 32 项主测 + 7 项对照；B 组 30 项留出配对任务 | 任务通过率 **8/32（单模型基线）/ 16/32（固定团队基线）→ 32/32**（`7/7` 对照）；B 组 **30/30** 配对全胜且 **模型调用减少 26.4%** |
| [受控记忆与交付质量](docs/zh-CN/BENCHMARKS.md#记忆与治理评估) | 14 个真模型场景（60 次主测）+ 清除防复活校验 | 正式交付正确率 **5/10 → 9/10**（小样本配对 `N=10`），工具调用 **-53.1%**，读取字节 **-71.8%**，输入 Token **-27.6%**，**2/2** 清除与防复活验证 |
| [本地 MLX 语义精排](docs/zh-CN/BENCHMARKS.md#本地-mlx-语义精排) | 44 项留出查询与负向对照（Apple Silicon） | 两组留出集首位命中 **18/18** 与 **8/8**，无关查询 **0** 误召回 |
| [大规模本地性能](docs/zh-CN/BENCHMARKS.md#运行时性能) | 本机空载原生 TS 守护进程：10 万消息基准与 10.24 万消息 + 500 项工作冷启 | 10 万消息守护进程 RSS **160.8 MiB**（V8 堆 `37.4 MiB`；10.24 万消息 + 500 工作冷启 `156–169 MiB`），增量快照体积 **-95.9%**（`1–2 ms`），HTTP 发送 P95 **14.8–18.6 ms**（实机交互 HTTP P95 **2.07 ms**），SSE P95 **6.9–8.1 ms** |

## 接入 MCP

安装版运行 `keelbay-mcp --print-config`，源码目录运行 `npm run mcp:config` 即可生成配置。每次 MCP 调用均由本地守护进程按当前会话、绑定版本与回合实时复核权限。

<details>
<summary>查看可用 MCP 工具分组</summary>

| 场景 | 工具 |
| --- | --- |
| 房间、配对与状态 | `keelbay_room`、`keelbay_inbox`、`keelbay_send`、`keelbay_status`、`keelbay_pair` |
| 工作、盲审与交接 | `keelbay_work_list`、`keelbay_work_get`、`keelbay_work_start`、`keelbay_plan_set`、`keelbay_work_open`、`keelbay_work_submit`、`keelbay_work_revise`、`keelbay_work_ask`、`keelbay_work_accept`、`keelbay_handoff_brief`、`keelbay_aside_ask`、`keelbay_audit_projection`、`keelbay_blind_seal`（本人）、`keelbay_blind_adjudicate`（本人）、`keelbay_worktree_diff`（本人） |
| 检索与权威溯源 | `keelbay_unified_search`、`keelbay_search`、`keelbay_read`、`keelbay_work_episodes`、`keelbay_trace_resolve` |
| 文件与跨会话交接 | `keelbay_artifact_get`、`keelbay_artifact_put`、`keelbay_handoffs`、`keelbay_handoff_update` |
| 记忆、团队与 RSI | `keelbay_memory_search`、`keelbay_team_policies`、`keelbay_team_start`、`keelbay_individual_assets`、`keelbay_individual_review`、`keelbay_memory_propose`（本人）、`keelbay_learning_guard_register`（本人） |
| 成果与共享 | `keelbay_work_results`（本人）、`keelbay_work_releases`（获准统筹者） |

</details>

## 演进路线图（Roadmap）

欢迎社区参与设计讨论、提交 RFC 或 Pull Request：

- [x] **v1.1.1** — 隔离 Git Worktree、精确 SHA-256 独立盲审、零框架原生 TS 界面（10 万消息守护进程常驻 `160.8 MiB`）、受控本地记忆与一键清除活跃明文/FTS5、双层 RSI 以及 macOS Seatbelt / Linux `bwrap` 沙箱
- [ ] **更多编程 Agent 宿主适配器** — 在 Codex、Claude Code、Antigravity 之外，扩展原生支持 OpenCode、Aider、Gemini CLI 与 Cursor CLI *（欢迎 PR）*
- [ ] **一键全局安装分发（`npx keelbay`）** — 发布 npm 官方包与 Homebrew Tap，实现零克隆安装
- [ ] **可共享团队规则包与安全护栏集** — 支持团队将经过回放门禁验证的审查清单与协作规范导出、版本化与复用 *（欢迎参与 RFC 与 PR）*
- [ ] **IDE 与终端轻量状态伴侣** — 实时展示活跃 Worktree、待盲审交付件与「待你决定」审批提醒 *（适合首次 PR）*

欢迎查看 [`help wanted`](https://github.com/FREGOLA-REX/keelbay/labels/help%20wanted) 议题、在 [Discussions](https://github.com/FREGOLA-REX/keelbay/discussions) 交流想法，或阅读 [贡献指南](CONTRIBUTING.md)。

## 文档

- [快速上手指南](docs/zh-CN/GETTING-STARTED.md) —— 30 秒交互体验、接入本机宿主、离线打包与可选 MLX 语义精排
- [运行架构](docs/zh-CN/ARCHITECTURE.md) —— 本地守护进程、SQLite 存储、Git Worktree、双车道 SSE 与零框架前端
- [实测基准与验证说明](docs/zh-CN/BENCHMARKS.md) —— 运行时内存/延迟、双层 RSI、记忆治理与自动化测试体系说明
- [安全与权限模型](docs/zh-CN/SECURITY-MODEL.md) —— 默认拒绝（fail-closed）访问控制、盲审不变量、SQLite 活跃明文清除 + FTS5 清理 + HMAC 撤权与 OS 沙箱
- [更新日志](CHANGELOG.md) · [参与贡献](CONTRIBUTING.md) · [安全策略](SECURITY.md)

## 本地开发

```bash
npm run typecheck && node scripts/check-imports.mjs && npm test && npm test -w @keelbay/web && npm run build -w @keelbay/web
```

核心包结构：[`packages/core`](packages/core)（消息总线、SQLite 存储与统一版本常量）、[`packages/adapters`](packages/adapters)（Codex / Claude Code / Antigravity 宿主桥接与工作树租约）、[`packages/daemon`](packages/daemon)（权限控制、Work、Git Worktrees、记忆与 RSI）、[`packages/mcp`](packages/mcp)（MCP 服务）、[`apps/web`](apps/web)（零框架原生 TypeScript 工作台）。

## 同系列本地优先开源项目

- [**RAQS**](https://github.com/FREGOLA-REX/RAQS) —— 本地多智能体量化研究工作室：双时态 PIT 逐日因果回放、Qlib ↔ Backtrader Cerebro 复算一致性（`2.3e-8`）与 9 层 OS 沙箱（AGPL-3.0）。

## 许可证与商业授权

Keelbay 采用 **[GNU Affero General Public License v3.0 (AGPL-3.0)](LICENSE)** 开源协议，并同步提供 **商业双授权**（用于闭源集成或非开源托管服务，详见 [NOTICE](NOTICE)）。**Keelbay** 名称与图标商标归 `FREGOLA-REX` 所有。
