<p align="center">
  <img src="docs/assets/logo.svg" width="92" alt="Keelbay 图标">
</p>

<h1 align="center">Keelbay</h1>

<p align="center">
  <b>让 Codex、Claude Code 与 Antigravity 在本地并肩协作——各自运行在隔离 Git Worktree 中，具备独立盲审签收与完全由你掌控的本地记忆。</b>
</p>

<p align="center">
  <a href="https://github.com/FREGOLA-REX/keelbay/actions/workflows/ci.yml"><img src="https://github.com/FREGOLA-REX/keelbay/actions/workflows/ci.yml/badge.svg?branch=main" alt="CI"></a>
  <img src="https://img.shields.io/badge/version-1.1.1-d87243" alt="Keelbay 1.1.1">
  <img src="https://img.shields.io/badge/node-%E2%89%A5%2022.13-45977e?logo=nodedotjs&logoColor=white" alt="Node 22.13 及以上">
  <img src="https://img.shields.io/badge/TypeScript-strict-5887b7?logo=typescript&logoColor=white" alt="TypeScript strict">
  <img src="https://img.shields.io/badge/UI-native%20TS%20%C2%B7%200%20frameworks-272e31" alt="原生 TypeScript 界面">
  <img src="https://img.shields.io/badge/platform-macOS%20%7C%20Linux-899095" alt="macOS 与 Linux">
  <a href="LICENSE"><img src="https://img.shields.io/badge/license-MIT-272e31" alt="MIT 许可证"></a>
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

**Keelbay** 直接拉起本机已有的编程 CLI 接入同一个本地优先工作台：不读取、不提取也不代理你的 OAuth token，保留各自原生账号与沙箱，同时补齐 **隔离 Git Worktree**、**基于精确文件哈希的独立盲审**、**受控本地记忆与一键清除**，以及 **经过实证验证的自我演进**。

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

- **默认隔离的 Git Worktree。** 每步任务都在独立分支和工作目录中并行执行，避免多 Agent 相互覆盖修改；自动保护未提交与未验收的工作树，高亮 Diff 紧贴交付成果同屏展示。
- **针对精确字节的独立盲审。** 独立审阅者完整通读原件后直接签收精确 SHA-256 哈希，既不靠口头复述也不重写文件；旧版本或篡改内容自动拒收，导出的审阅快照自动脱敏各类密钥凭据。
- **交付优先、无弹窗嵌套的工作台。** 交付成果、结构化审阅结论、实时 Diff、侧边多标签阅读器与零副作用**只读旁问**同屏协作。使用纯原生 TypeScript 编写，零前端框架负担，支持键盘快捷导航（`⌘K`、`1`–`4`）及高达 `400%` 文本缩放与 `320px` 移动端。
- **如实呈现实时流式进度。** 实时观测各宿主的输出与工具执行进展，房间席位占用与流式进度实时同步，断连或撤销授权后即刻停流；宿主无进展时不伪造状态。
- **受控本地记忆与一键清除。** 毫秒级本机全文检索与可选 Apple Silicon MLX 语义精排，所有记忆均标明来源；一键遗忘后清除 SQLite/FTS5/WAL 明文记录并仅保留 HMAC 墓碑阻止重新召回。
- **由你显式拍板的自我演进。** 个人检查清单与团队交接策略必须先通过留出回放与断网沙箱校验，在界面里由你显式点击 **采用** 才会生效，并支持随时 **撤回**。

<details>
<summary>技术细节：底层协议、安全门禁与统计机制</summary>

- **工作树隔离**：托管生命周期（`ensure-managed` / `cleanup-managed`）、仓级 `gitRefLock`、`O_NOFOLLOW` 符号链接防护与 UTF-8 安全分段 Diff。
- **审阅与权限**：默认拒绝（fail-closed）的 `409 stale_input` / `409 stale_cursor` 并发校验、按回合授权 MCP、`<= 220` 行自动脱敏 `audit-markdown` 导出，以及基于 HMAC 的防复活机制（清除 SQLite/FTS5/WAL 明文）。
- **实时流与存储**：双车道 SSE（持久状态增量 + 实时流式进度，`3 s` 心跳与 `7.5 s` 看门狗）、`retrieval-index/v6` 与 SQLite WAL Schema 单调递增防降级保护。
- **RSI 验证**：确定性 4 桶回放、精确 Acklam OBF 顺序检验、2×2 规则消融与 macOS Seatbelt / Linux `bwrap` 断网沙箱隔离。详见 [运行架构](docs/zh-CN/ARCHITECTURE.md) 与 [安全与权限模型](docs/zh-CN/SECURITY-MODEL.md)。

</details>

## 方案对比

| 能力维度 | Keelbay | Worktree 编排界面（T3 Code / Orca / Multica） | 独立多终端 CLI 标签 | 云端多 Agent 平台 | IDE 多标签对话 |
| --- | :---: | :---: | :---: | :---: | :---: |
| **本地直连自有 Codex / Claude / Antigravity 账号** | 支持 | 支持（随宿主而异） | 支持 | 云端中转 / API Key | 单一厂商 |
| **托管 Git Worktree 隔离 + 实时 Diff + 脏树保护** | 内置 | 内置（核心强项） | 手工操作 | 远程容器 | 共享工作目录 |
| **绑定精确 SHA-256 哈希的独立盲审** | 默认拒绝（fail-closed，`409 stale_input`） | 人工看 Diff / 看板 | 无 | 基于提示词 / 工作流 | 无 |
| **本地 SQLite 记忆与一键清除防复活** | 内置 + 防复活机制 | 会话 / 看板状态 | 仅限单会话 | 厂商云端存储 | 工作区聊天历史 |
| **带统计门禁与沙箱验证的自我演进** | 四桶回放 + OS 沙箱 | 不在定位范围 | 无 | 手动 / 未验证提示词 | 静态规则文件 |
| **运行时栈与内存占用** | 纯原生 TS 守护进程 · `160.8 MiB` RSS（10 万消息，直接复用现有浏览器） | Electron / Next.js / 多运行时栈 | 仅终端 | 云端托管 | 完整 IDE |

> **与 T3 Code、Orca、Multica 的分工差异：** 侧重点各不相同：T3 Code 专注线程级 Worktree / Diff 界面，Orca 侧重桌面与远程 SSH / 移动端 Agent 调度，Multica 面向多人共享看板与任务协作。**Keelbay 聚焦于代码写完之后的交付与验证闭环**：跨宿主精确字节 SHA-256 独立盲审、一键清除明文并防复活的受控本地记忆（`N=10` 配对评测中正式交付正确率 `5/10 → 9/10`、工具调用 `-53.1%`），以及带操作系统沙箱门禁的双层 RSI，全部装进零框架原生 TypeScript 守护进程（10 万消息守护进程常驻 `160.8 MiB`、`190 ms` 强杀恢复）。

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
    <td align="center"><b>受控记忆与已验证演进提案（采用 / 撤回）</b></td>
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
| 房间与消息 | `keelbay_room`、`keelbay_inbox`、`keelbay_send` |
| 工作、盲审与交接 | `keelbay_work_list`、`keelbay_work_get`、`keelbay_work_start`、`keelbay_plan_set`、`keelbay_work_open`、`keelbay_work_submit`、`keelbay_work_accept`、`keelbay_handoff_brief`、`keelbay_aside_ask`、`keelbay_audit_projection`、`keelbay_worktree_diff` |
| 检索与原件追溯 | `keelbay_unified_search`、`keelbay_search`、`keelbay_read`、`keelbay_work_episodes`、`keelbay_trace_resolve` |
| 文件与跨会话交接 | `keelbay_artifact_get`、`keelbay_artifact_put`、`keelbay_handoffs`、`keelbay_handoff_update` |
| 记忆、RSI 与守卫 | `keelbay_memory_search`、`keelbay_memory_propose`、`keelbay_individual_assets`、`keelbay_individual_review`、`keelbay_learning_guard_register` |
| 成果与共享 | `keelbay_work_results`（本人）、`keelbay_work_releases`（获准统筹者） |

</details>

## 演进路线图（Roadmap）

欢迎社区参与设计讨论、提交 RFC 或 Pull Request：

- [x] **v1.1.1** — 隔离 Git Worktree、精确 SHA-256 独立盲审、零框架原生 TS 界面（10 万消息守护进程常驻 `160.8 MiB`）、受控本地记忆与一键清除、双层 RSI 以及 macOS Seatbelt / Linux `bwrap` 沙箱
- [ ] **更多编程 Agent 宿主适配器** — 在 Codex、Claude Code、Antigravity 之外，扩展原生支持 OpenCode、Aider、Gemini CLI 与 Cursor CLI *（欢迎 PR）*
- [ ] **一键全局安装分发（`npx keelbay`）** — 发布 npm 官方包与 Homebrew Tap，实现零克隆安装
- [ ] **可共享团队规则包与安全护栏集** — 支持团队将经过回放门禁验证的审查清单与协作规范导出、版本化与复用 *（欢迎参与 RFC 与 PR）*
- [ ] **IDE 与终端轻量状态伴侣** — 实时展示活跃 Worktree、待盲审交付件与「待你决定」审批提醒 *（适合首次 PR）*

欢迎查看 [`help wanted`](https://github.com/FREGOLA-REX/keelbay/labels/help%20wanted) 议题、在 [Discussions](https://github.com/FREGOLA-REX/keelbay/discussions) 交流想法，或阅读 [贡献指南](CONTRIBUTING.md)。

## 文档

- [快速上手指南](docs/zh-CN/GETTING-STARTED.md) —— 30 秒交互体验、接入本机宿主、离线打包与可选 MLX 语义精排
- [运行架构](docs/zh-CN/ARCHITECTURE.md) —— 本地守护进程、SQLite 存储、Git Worktree、双车道 SSE 与零框架前端
- [实测基准与验证说明](docs/zh-CN/BENCHMARKS.md) —— 运行时内存/延迟、双层 RSI、记忆治理与自动化测试体系说明
- [安全与权限模型](docs/zh-CN/SECURITY-MODEL.md) —— 默认拒绝（fail-closed）访问控制、盲审不变量、SQLite/FTS5/WAL 明文清除与 OS 沙箱
- [更新日志](CHANGELOG.md) · [参与贡献](CONTRIBUTING.md) · [安全策略](SECURITY.md)

## 本地开发

```bash
npm run typecheck && node scripts/check-imports.mjs && npm test && npm test -w @keelbay/web && npm run build -w @keelbay/web
```

核心包结构：[`packages/core`](packages/core)（消息总线、SQLite 存储与统一版本常量）、[`packages/adapters`](packages/adapters)（Codex / Claude Code / Antigravity 宿主桥接与工作树租约）、[`packages/daemon`](packages/daemon)（权限控制、Work、Git Worktrees、记忆与 RSI）、[`packages/mcp`](packages/mcp)（MCP 服务）、[`apps/web`](apps/web)（零框架原生 TypeScript 工作台）。

## 同系列本地优先开源项目

- [**RAQS**](https://github.com/FREGOLA-REX/RAQS) —— 本地多智能体量化研究工作室：双时态 PIT 逐日因果回放、Qlib ↔ Backtrader Cerebro 复算一致性（`2.3e-8`）与 9 层 OS 沙箱（Apache-2.0）。

## 许可证

[MIT](LICENSE)
