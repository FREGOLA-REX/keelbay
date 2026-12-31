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

**Keelbay** 把你本机已有的编程 Agent 接入同一个轻量快速的本地优先工作台：保留各自原生账号、订阅与沙盒，补齐 **隔离 Git Worktree**、**基于精确文件哈希的独立盲审**、**受控本地记忆与一键零明文遗忘**，以及 **经过实证验证的自我演进**。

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

- **默认隔离的 Git Worktree。** 每步任务都在独立分支和工作目录中并行执行，彻底告别多 Agent 相互覆盖修改；自动保护未提交与未验收的工作树，高亮 Diff 紧贴交付成果同屏展示。
- **针对精确字节的独立盲审。** 独立审阅者完整通读原件后直接签收精确 SHA-256 哈希，既不靠口头复述也不重写文件；旧版本或篡改内容自动拒收，导出的审阅快照自动脱敏各类密钥凭据。
- **交付优先、零套娃弹窗的工作台。** 交付成果、结构化审阅结论、实时 Diff、侧边多标签阅读器与零副作用**只读旁问**同屏协作。纯原生 TypeScript 打造，零前端框架负担，支持键盘快捷导航（`⌘K`、`1`–`4`）及高达 `400%` 文本缩放与 `320px` 移动端。
- **如实呈现实时流式进度。** 实时观测各宿主的输出与工具执行进展，房间活跃席位与在途状态单源同步，断连或撤权即刻停流；宿主无进展时绝不伪造状态。
- **受控本地记忆与一键零明文遗忘。** 毫秒级本机全文检索与可选 Apple Silicon MLX 语义精排，所有记忆均标明来源；一键遗忘后磁盘零明文残留，且阻止相同内容静默复活。
- **由你显式拍板的自我演进。** 个人检查清单与团队交接策略必须先通过留出回放与断网沙盒校验，在界面里由你显式点击 **采用** 才会生效，并支持随时 **撤回**。

<details>
<summary>技术细节：底层协议、安全门禁与统计机制</summary>

- **工作树隔离**：托管生命周期（`ensure-managed` / `cleanup-managed`）、仓级 `gitRefLock`、`O_NOFOLLOW` 符号链接守卫与 UTF-8 安全分段 Diff。
- **审阅与权限**：`409 stale_input` / `409 stale_cursor` 失败关闭围栏、按回合授权 MCP、`<= 220` 行自动脱敏 `audit-markdown` 导出与 HMAC 零明文防复活守卫。
- **实时流与存储**：双车道 SSE（权威增量 + 瞬态流式进度，`3 s` 心跳与 `7.5 s` 看门狗）、`retrieval-index/v6` 与 SQLite WAL 单调 Schema 降级守卫。
- **RSI 验证**：确定性 4 桶回放、精确 Acklam OBF 顺序检验、2×2 规则消融与 macOS Seatbelt 断网沙盒守卫。详见 [运行架构](docs/zh-CN/ARCHITECTURE.md) 与 [安全与权限模型](docs/zh-CN/SECURITY-MODEL.md)。

</details>

## 方案对比

| 能力维度 | Keelbay | 独立多终端 CLI 标签 | 云端多 Agent 平台 | 手工 Git Worktree 脚本 | IDE 多标签对话 |
| --- | :---: | :---: | :---: | :---: | :---: |
| **本地直连自有 Codex / Claude / Antigravity 账号** | 支持 | 支持 | 云端中转 / API Key | 手工维护 | 单一厂商 |
| **托管 Git Worktree 隔离 + 实时 Diff + 脏树保护** | 原生内置 | 手工操作 | 远程容器 | 易出竞态 | 共享工作目录 |
| **绑定精确 SHA-256 哈希的独立盲审** | 失败关闭 | 无 | 仅靠提示词 | 无 | 无 |
| **本地 SQLite 记忆与一键零明文撤权** | 内置 + 防复活守卫 | 仅限单会话 | 厂商云端存储 | 无 | 无限膨胀聊天记录 |
| **带统计门禁与沙盒验证的自我演进** | 显式采用 / 撤回 | 无 | 未验证提示词改写 | 无 | 静态规则文件 |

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
    <td align="center"><b>多宿主实时协作房间（席位与流式进度同步）</b></td>
  </tr>
  <tr>
    <td width="50%"><img src="docs/assets/zh-CN/learning.png" alt="深色主题受控记忆与带采用/撤回操作的双层演进提案"></td>
    <td width="50%"><img src="docs/assets/flow.png" alt="深色主题协作流程图、完整无截断节点名与投递追踪"></td>
  </tr>
  <tr>
    <td align="center"><b>受控记忆与已验证演进提案（采用 / 撤回）</b></td>
    <td align="center"><b>协作关系图、时间线与投递追踪（深色主题）</b></td>
  </tr>
</table>

## 工作原理

<p align="center">
  <img src="docs/assets/zh-CN/how-it-works.svg" width="900" alt="Keelbay 工作原理与完整架构：本机编程 Agent 通过本地 127.0.0.1 守护进程（隔离 Git Worktree、SHA-256 独立盲审、受控记忆与门禁演进）连接至零框架原生 TypeScript 工作台">
</p>

详细系统设计见 [运行架构](docs/zh-CN/ARCHITECTURE.md) 与 [安全与权限模型](docs/zh-CN/SECURITY-MODEL.md)。

## 实测效果

<p align="center">
  <img src="docs/assets/zh-CN/benchmarks.svg" width="900" alt="Keelbay 实测效果：双层 RSI 从 8/32 提升至 32/32 且留出配对 30/30、受控记忆正确率 50% 至 90% 且工具调用减少 53.1%、本地 MLX 18/18 与 8/8 首位命中且 0 误召回、10 万消息常驻内存仅 161 MiB">
</p>

全部数据均在固定权限边界、独立判分与本机静默宿主条件下测得，完整方法与分母详见 [实测基准与验证说明](docs/zh-CN/BENCHMARKS.md)：

| 维度 | 评测范围 | 实测结果 |
| --- | --- | --- |
| [双层自我演进](docs/zh-CN/BENCHMARKS.md#双层自我演进评估) | A 组 32 项主测 + 7 项对照；B 组 30 项留出配对任务 | 任务通过率 **16/32 → 32/32**（`7/7` 对照）；B 组 **30/30** 配对全胜且 **模型调用减少 26.4%** |
| [受控记忆与交付质量](docs/zh-CN/BENCHMARKS.md#记忆与治理评估) | 14 个真模型场景（60 次主测）+ 撤权校验 | 正式交付正确率 **5/10 → 9/10**，工具调用 **-53%**，读取字节 **-72%**，输入 Token **-28%**，**2/2** 零明文撤权 |
| [本地 MLX 语义精排](docs/zh-CN/BENCHMARKS.md#本地-mlx-语义精排) | 44 项留出查询与负向对照（Apple Silicon） | 两组留出集首位命中 **18/18** 与 **8/8**，无关查询 **0** 误召回 |
| [大规模本地性能](docs/zh-CN/BENCHMARKS.md#运行时性能) | 10 万条历史 + 500 项工作、静默宿主、原生 TS 界面 | 常驻内存 **161 MiB**（V8 堆 `37.4 MiB`），增量快照体积 **-95.9%**（`1–2 ms`），HTTP P95 **14.8–18.6 ms**，SSE P95 **6.9–8.1 ms** |

## 接入 MCP

安装版运行 `keelbay-mcp --print-config`，源码目录运行 `npm run mcp:config` 即可生成配置。每次 MCP 调用均由本地守护进程按当前会话、绑定代际与回合实时复核权限。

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

- [x] **v1.1.1** — 隔离 Git Worktree、精确 SHA-256 独立盲审、零框架原生 TS 界面（10 万消息常驻 `161 MiB`）、受控本地记忆与一键零明文遗忘、双层 RSI 以及 macOS Seatbelt / Linux `bwrap` 沙箱
- [ ] **更多编程 Agent 宿主适配器** — 在 Codex、Claude Code、Antigravity 之外，扩展原生支持 OpenCode、Aider、Gemini CLI 与 Cursor CLI *（欢迎 PR）*
- [ ] **一键全局安装分发（`npx keelbay`）** — 发布 npm 官方包与 Homebrew Tap，实现零克隆即开即用
- [ ] **可共享团队规则包与安全守卫集** — 支持团队将经过回放门禁验证的审查清单与协作规范导出、版本化与复用 *（欢迎参与 RFC 与 PR）*
- [ ] **IDE 与终端轻量状态伴侣** — 实时展示活跃 Worktree、待盲审交付件与 `Needs you` 审批提醒 *（适合首次 PR）*

欢迎查看 [`help wanted`](https://github.com/FREGOLA-REX/keelbay/labels/help%20wanted) 议题、在 [Discussions](https://github.com/FREGOLA-REX/keelbay/discussions) 交流想法，或阅读 [贡献指南](CONTRIBUTING.md)。

## 文档

- [快速上手指南](docs/zh-CN/GETTING-STARTED.md) —— 30 秒交互体验、接入本机宿主、离线打包与可选 MLX 语义精排
- [运行架构](docs/zh-CN/ARCHITECTURE.md) —— 本地守护进程、SQLite 存储、Git Worktree、双车道 SSE 与零框架前端
- [实测基准与验证说明](docs/zh-CN/BENCHMARKS.md) —— 运行时内存/延迟、双层 RSI、记忆治理与自动化测试体系说明
- [安全与权限模型](docs/zh-CN/SECURITY-MODEL.md) —— 失败关闭访问控制、盲审不变量、零明文撤权与 OS 沙盒
- [更新日志](CHANGELOG.md) · [参与贡献](CONTRIBUTING.md) · [安全策略](SECURITY.md)

## 本地开发

```bash
npm run typecheck && node scripts/check-imports.mjs && npm test && npm test -w @keelbay/web && npm run build -w @keelbay/web
```

核心包结构：[`packages/core`](packages/core)（消息总线、SQLite 存储与统一版本常量）、[`packages/adapters`](packages/adapters)（Codex / Claude Code / Antigravity 宿主桥接与工作树租约）、[`packages/daemon`](packages/daemon)（权限控制、Work、Git Worktrees、记忆与 RSI）、[`packages/mcp`](packages/mcp)（MCP 服务）、[`apps/web`](apps/web)（零框架原生 TypeScript 工作台）。

## 许可证

[MIT](LICENSE)
