# 快速上手指南

[返回中文首页](../../README.zh-CN.md) · [English Version](../GETTING-STARTED.md)

Keelbay 将你本机已有的编程 Agent（**Codex**、**Claude Code** 与 **Antigravity**）连接到运行在 `127.0.0.1` 的本地优先协作工作空间，同时完整保留各自的原生账号、订阅与沙箱。

## 环境要求

- **操作系统**：macOS 或 Linux
- **运行环境**：Node.js `22.13+`（推荐 Node 24）与 `npm`
- **Git**：`PATH` 中可用 `git`（用于托管 Git Worktree 隔离）

## 1. 30 秒交互式演示

无需任何 API Key 或宿主登录配置，即可体验完整工作台：

```bash
git clone https://github.com/FREGOLA-REX/keelbay.git
cd keelbay
npm ci
npm run demo
```

演示模式会在独立目录（`~/.keelbay/demo`）启动 <http://127.0.0.1:8787> 并自动打开浏览器（无头环境可附加 `-- --no-open` 查看一次性配对码）。

进入工作台后你可以立即体验：

- **工作空间总览**：待你决定列表、项目（`Payments Core`）、托管工作树与多宿主会话状态。
- **交付与实时 Git Worktree Diff**：进入 **Checkout API**，同屏查看 `src/settlement.ts` 与 `src/redaction.ts` 的高亮 Diff、右侧 `settlement-summary` 阅读器及独立盲审结论。
- **只读旁问（Ask aside）**：切换右侧到 **旁问** 提问，系统仅在授权原件范围内作答并给出原文引用，不唤醒任何 Agent、不改写主线。
- **受控记忆与双层演进**：打开 **上下文 -> 学习**，查看已采用的受控记忆及就绪的 Playbook 演进提案，体验真实的 **采用 / 撤回** 操作。

## 2. 接入你本机的真实会话

准备好在真实代码库协作时运行：

```bash
npm run up
```

1. **配对浏览器**：Keelbay 自动打开 <http://127.0.0.1:8787> 并通过一次性片段完成配对（或用 `--no-open` 在终端输入配对码）。真实数据保存在 `~/.keelbay`（`KEELBAY_HOME`）。
2. **发现本机终端会话**：点击左侧 **会话** 旁的 `+`（查找会话），核对客户端、目录与通道后直接连接已登录的 Codex、Claude Code 或 Antigravity 会话。
3. **建房并派发隔离工作**：新建房间并拉入成员，点击 **+ 新建工作** 即可在独立托管 Git Worktree 中并行开发与盲审互验。
4. **按需接入 MCP**：运行 `npm run mcp:config`（全局安装版用 `keelbay-mcp --print-config`）即可打印标准 MCP 配置。

## 3. 离线安装包构建与安装

构建可从空 npm 缓存离线安装的单一压缩包：

```bash
npm run package:local
npm install --global --offline ./dist/keelbay-workspace-1.1.1.tgz
keelbay --version
keelbay up
```

### 常用命令与环境变量

| 命令 / 环境变量 | 作用 |
| --- | --- |
| `keelbay demo [--no-open]` | 启动预置数据的独立交互演示（`~/.keelbay/demo`） |
| `keelbay up [--no-open] [--off]` | 启动本地工作空间；`--off` 关闭全部后台记忆与 RSI 任务 |
| `keelbay pair` | 为运行中的守护进程签发新的一次性浏览器配对码 |
| `keelbay storage` | 离线预览存储库中未引用文件，可配合 `--reclaim <hash>` 回收 |
| `KEELBAY_HOME` | 指定工作区数据目录（默认 `~/.keelbay`） |
| `KEELBAY_PORT` | 指定本地监听端口（默认 `8787`） |
| `KEELBAY_DISABLE_INTELLIGENCE=1` | 纯多 Agent 协作模式，零后台记忆或演进任务 |
| `KEELBAY_SEMANTIC_CACHE` | 可选 Apple Silicon 本地 MLX 向量模型缓存目录（默认 `~/.cache/keelbay/semantic`）；无缓存时默认使用 SQLite FTS5 |
| `KEELBAY_SEMANTIC_PYTHON` | 可选 Apple Silicon 本地 MLX 语义精排所用 Python 解释器路径 |
| `KEELBAY_ISOLATED_CODEX_HOME` | 可选 macOS Seatbelt 隔离后台验证用 Codex 目录 |

## 升级与备份

跨版本升级前请先停止旧守护进程并私密备份 `~/.keelbay`。Keelbay 在启动与只读巡检阶段均执行默认拒绝（fail-closed）的单调 SQLite Schema 版本校验，防止意外降级损坏库文件。
