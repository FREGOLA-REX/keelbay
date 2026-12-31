# 实测基准与验证说明

[返回中文首页](../../README.zh-CN.md) · [English Version](../BENCHMARKS.md)

Keelbay 严格区分离线确定性工程检查、本机空载运行时基准与真实模型评测。离线单测不会冒充真实模型收益，所有实测分母与适用边界均如实分列、不跨批次合并计分。

<p align="center">
  <img src="../assets/zh-CN/benchmarks.svg" width="900" alt="Keelbay 实测效果可视化基准图">
</p>

## 运行时性能

在 Apple Silicon（macOS、Node.js 24、本机空载环境）下对原生 TypeScript 工作台与 SQLite WAL 守护进程实测：

| 评测项 | 负载规模 | 实测结果 |
| --- | --- | --- |
| 10 万条历史常驻基准（`scripts/bench.ts 100000 --resident --incremental --search`） | 100,000 条消息、10 次增量刷新、300 次 HTTP 发送、300 条 SSE 投递、3,000 份回执 | 构建吞吐 **13,338 msg/s**；`accept+persist` **P95 3.6 ms**；10 次刷新后 RSS **160.8 MiB**（空闲 GC 后 **162.7 MiB**，V8 堆 **37.4 MiB**，较 `526.5 MiB` 初始未优化基线降低 **-69.4%**）；增量快照 **82.2 KiB**（省 **95.9%**，耗时 **1–2 ms**）；分页查询 **P95 0.3 ms**；HTTP 发送 **P95 14.8–18.6 ms**；事件 -> SSE **P95 6.9–8.1 ms** |
| 500 项工作 + 10.24 万消息冷启守护进程基准（3 次冷启） | 102,400 条消息 + 500 历史 Work + 50 会话 + 10 房间（3 次冷启） | 峰值 RSS **156.3–168.7 MiB**（GC 后 **138.2–143.9 MiB**）；未变化增量快照中位 **2.15–2.59 ms** |
| 强杀崩溃恢复、热撤权与真实多宿主 E2E | 双实例隔离自举演练（`SIGKILL` 恢复 + 撤权探针）+ 真实 4 次调用多宿主盲审演练 | `SIGKILL` 强杀恢复 **189.9 ms**（**0** 重复派发、**0** 状态丢失；Node 24 驻留审计 `168 ms`）；热撤权阻断 **2.98 ms**（**0** 泄露）；真实多宿主 4 调用端到端 **52 s · 0 重试**（`61,008` tokens） |
| 独立守护进程端到端综合遥测 | 持续交互 HTTP + SQLite + SSE + 45 连发界面 + FTS5 搜索 + 只读旁问 | 峰值 RSS **181.3 MiB**；HTTP **P95 2.07 ms**；`POST + SQLite + SSE` 全往返 **P95 5.37 ms**；45 连发界面渲染 **P95 45.7–48.0 ms**；搜索 **P95 4.30 ms**；旁问 **P95 3.14 ms** |
| 按需渐进供给载荷门禁 | 单步执行者工具目录 + 分段 Diff | 单步工具 Schema **8.4 KiB**（`<= 9 KiB`，对比未裁剪 `20.0 KiB`）；大 Worktree Diff 摘要 **< 4 KiB**，UTF-8 安全分段分页 `<= 14 KiB` |
| SSE drain 背压活锁回归（`commit 092f9fe`，`turn-progress-and-sse.test.ts`） | Node 24 下先注入 `90 × 60 KiB` 打满回环 TCP 缓冲区，再发起 64 条 Lane-1 消息洪峰（已开启 `nodejs/node#66924` UTF-8 Buffer 绕行） | 修复前：`65 KiB` 活跃快照超过 `64 KiB` `highWaterMark`，在 `droppedFrames = 0` 时自激重触发 `onDrain`（**12,133** 帧、堆增 **+469 MiB**）；修复后（按 `droppedFrames > 0` 门控）：压回 **354** 帧，并由 CI 锁定 `heapDeltaMiB < 64` 与 `healthySnapshots <= 95` |

## 双层自我演进评估

在固定授权边界、显式原件阅读与独立判分条件下完成对照评测：

| 评测组 | 实验设计 | 实测结论 |
| --- | --- | --- |
| **A 组（能力分解）** | 6 类任务共 32 道预登记主测题 + 7 项结构对照 | 个人 + 团队联合 RSI 达成 **32/32** 正式交付（对比强单模型基线 **8/32** 与固定团队基线 **16/32**）；**7/7** 结构对照通过 |
| **B 组（独立留出配对）** | 30 道未见留出任务（配对运行，按任务粒度统计不放大分母 `N`） | 联合方案 **30/30** 配对全胜，总模型调用减少 **-26.4%**（`212 → 156`）、单文件调用减少 **-66.7%**（首轮因记录在案的测试装配条件缺 1 题，单项修复补测后全通，两项记录并列保留） |

## 记忆与治理评估

在 14 个真实模型场景（60 次主测，含 `N=10` 配对记忆评测集 Memory Harness M1）叠加确定性清除与隔离测试上验证：

- **正式交付正确率（`N=10` 配对记忆评测集 M1）**：由关闭记忆的 **5/10**（仅答对 `9/10`）提升至 `auto-hybrid` 受控记忆的 **9/10**（仅答对 `10/10`）。
- **上下文效率（`auto-hybrid` 对比 `off`，同组 `N=10` 配对集）**：工具调用 **-53.1%**，读取原件字节 **-71.8%**，输入 Token **-27.6%**。
- **清除与防复活边界**：**2/2** 真实撤销场景即时阻断下游可见性，覆写清除 SQLite 活跃明文、删除 FTS5 检索索引并仅保留带密钥的极性感知 HMAC 墓碑防止复活（未 checkpoint 的 SQLite WAL/freelist 页、SSD 磨损均衡与 APFS 快照等底层机制超出用户态擦除范围）。

## 本地 MLX 语义精排

在 Apple Silicon 上对 44 项查询（含留出正例与无关负向对照）实测：

- **留出集 Top-1 准确率**：两组留出集分别达到 **18/18** 与 **8/8**。
- **负向对照**：无关查询 **0** 误召回。
- 未配置本地 MLX 权重时，自动无缝回落到 SQLite FTS5（`retrieval-index/v6`）词法与精确匹配，不影响任何核心协作功能。

## 自动化测试覆盖

可在本地 Node.js `22.13+` 或 `24` 完整复现：

```bash
npm run typecheck
node scripts/check-imports.mjs
npm test
npm test -w @keelbay/web
npm run build -w @keelbay/web
```

- **包与前端单元测试（`156` 文件 / `1,555` 用例）**：
  - `@keelbay/core`：`19` 文件 / `177` 用例
  - `@keelbay/adapters`：`8` 文件 / `109` 用例
  - `@keelbay/mcp`：`6` 文件 / `38` 用例
  - `@keelbay/daemon`：`122` 文件 / `1,225` 用例
  - `@keelbay/web`：`1` 文件 / `6` 用例（`apps/web/tests/delivery-conclusion.test.mjs`）
  - 确定性端到端路径脚本：`scripts/refund-path.mjs` 与 `scripts/snapshot-path.mjs`
- **无嵌套弹窗 Chromium 端到端套件（`npm run test:web`）**：**34** 套现役浏览器套件（**68** 项调用，覆盖中英文、深浅色、纯键盘导航、中文 IME、`320–1440px` 视口、`200%`/`400%` 文本缩放、撤权收敛与崩溃恢复）。
- **OS 沙箱与离线安装包**：**6/6** OS 内核探针已在 **macOS Seatbelt** 与 **Linux `bwrap`**（Ubuntu GitHub Actions CI：断网、只读挂载、`RLIMIT_CPU` `SIGXCPU`、零孤儿进程）真机验证通过，并完成空缓存离线压缩包验收（`npm run test:package`）。
