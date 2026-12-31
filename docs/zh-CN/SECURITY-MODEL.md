# 安全与权限模型

[返回中文首页](../../README.zh-CN.md) · [English Version](../SECURITY-MODEL.md)

Keelbay 以 **失败关闭（Fail-Closed）的本地权限控制** 为设计基石：原生编程 Agent 继续使用各自本机账号与宿主沙盒，Keelbay 则对每一条消息、文件原件、托管工作树、记忆条目与审阅签收实施显式、可随时撤回的访问控制。

## 1. 本地回环绑定与所有者认证

- **仅监听回环地址**：守护进程仅绑定 `127.0.0.1`，严格校验 `Host` 请求头并设置 `frame-ancestors 'none'` CSP 策略。
- **一次性配对码**：浏览器标签页通过短时效一次性配对码接入（桌面拉起时仅通过 URL Fragment 传递并在发起任何 API 请求前立即剥离）。
- **多标签页即时撤权**：调用 `POST /api/owner/disconnect` 立即吊销浏览器会话、推送 SSE 断连事件、关闭所有弹窗、撤销 `blob:` URL、清空 DOM/草稿/隐藏提示并停止 SSE 重连。

## 2. 房间读者范围与信任拓扑

- **可读性与唤醒分离**：房间成员资格与历史权限（`none` / `since_join` / `full`）决定谁能读，而 `@提及` 决定唤醒谁。
- **读者变更围栏**：发送消息必须携带 `expectedAudience`；若发送途中房内可读者发生变更，服务端以 `409 audience_changed` 拒收并保留草稿供核对后再发。
- **默认严格隔离（`shared_boundary`）**：新建房间默认启用共享边界隔离；仅当全部成员均为你的本地会话且无外部读者或跨房共享时可切至 `personal_team`，一旦加入外部读者或发起跨房共享即单事务原子降级回 `shared_boundary`。
- **受控 `ProjectTrustPolicy`**：项目级信任策略统一经标准 `AccessGrant` 与 `access_history` 生效，拦截敏感排除冲突，且加入项目本身绝不隐式扩大读权。

## 3. 零豁免独立盲审与产物边界

- **强制通读原件**：审阅者必须通过 `keelbay_work_open` 读齐绑定原件后才能签收；缺页或代读一律 `422 incomplete_original` 拒收。
- **精确 `(ref, contentHash)` 锚定**：旧版修订或篡改哈希一律 `409 stale_input` 拒收，同原生身份不得自审自批。
- **`workfile:` 访问门禁**：`inlineOnly` 会话严格禁止越权直读（`403 purpose_denied`），全部读取均核对现役 SHA-256。
- **异步等待后权限重验（`AsideService`）**：只读旁问在异步检索后重新校验每条文档的实时授权，绝不执行代码或改动主线。
- **脱敏审阅快照导出**：`GET /api/works/:id/audit-markdown` 严格有界（`<= 220` 行 / `<= 18 KiB`，UTF-8 代理对安全），自动脱敏 PEM 私钥、Bearer/Basic、JWT、AWS 密钥及未加引号或双/单/反引号包裹的凭据键值。

## 4. 托管 Git Worktree 隔离

- 所有托管工作树路径均校验符号链接逃逸（`O_NOFOLLOW`）、`NUL` 字节与越界访问，且严禁指向主仓库根目录。
- 分支引用变更由仓级 `gitRefLock` 串行保护；回收工作树前双次核验脏树与有效所有者验收状态（未验收或脏树一律 `409` 保护）。

## 5. 零明文记忆撤权与 OS 沙盒 RSI

- **一键零明文遗忘**：撤回或遗忘记忆会跨作用域（含复合与多行条目）彻底清除 SQLite 中的明文内容，并写入 HMAC 防复活守卫阻止相同指令静默复活。
- **分页游标围栏**：`keelbay_work_episodes` 与 `keelbay_unified_search` 在翻页中途成员或授权变更时以 `409 stale_cursor` 失败关闭。
- **统计门禁与 OS 沙盒演进**：后台研究/回放提案永不自动采用，必须依次通过确定性 4 桶回放、精确 Acklam OBF 顺序检验、2×2 规则消融及 macOS Seatbelt 断网拒默认 `NegativeGuard` 隔离（阻断凭据路径、回环外泄与未授权子进程派生）。
