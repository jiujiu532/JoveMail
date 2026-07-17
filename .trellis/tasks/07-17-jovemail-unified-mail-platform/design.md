# JoveMail 技术设计

## 状态与依据

本文是规划基线，不表示 JoveMail 已有实现。JoveMail 当前没有应用源码；方案基于 `research/reference-code-analysis.md` 的三库源码阅读。

## 架构决策

JoveMail 使用以 HloolMail 为基座的 Go 模块化单体：

- API 进程负责 HTTP、认证、API Key、域策略和控制台契约；
- SMTP ingress 接收本地临时/私有邮箱；
- 独立 Worker 处理本地入站、远程同步、webhook、提取、保留与诊断；
- React TypeScript 控制台与服务一起交付，消费版本化 OpenAPI 契约。

ShiroMail 的 spool、EML/附件文件存储、提取规则、Worker 和 DNS change-set 选择性吸收。outlookEmail 是远程账号接入的主要行为参考：Microsoft Graph 优先、Microsoft OAuth IMAP 回退、Gmail/通用 IMAP、文件夹映射、Token 刷新、账号分组和别名；不采用它的 Flask globals/segment `exec` 实现方式。

## 模块边界

```text
cmd/api                 HTTP API、控制台资源、SMTP listener 生命周期
cmd/worker              异步 Job 和耐久队列处理器
internal/auth           用户、会话、API Key、凭据加密
internal/domain         域名、DNS 验证、public/private 策略
internal/mailbox        统一邮箱聚合和所有权检查
internal/message        统一消息读取模型、内容、附件
internal/ingress        SMTP 协议、信封验证、耐久 spool
internal/provider       远程 provider 契约和注册表
internal/provider/ms    Microsoft Graph 与 OAuth IMAP 回退
internal/provider/imap  Gmail 与通用 IMAP
internal/sync           远程同步 cursor/state/error 处理
internal/webhook        签名事件 outbox 和投递 worker
internal/extractor      有上限的提取规则和结果
internal/storage        EML/附件对象存储抽象
internal/jobs           清理、ingress、sync、retry、health Job
internal/http           版本化 REST/OpenAPI handler 和授权
web                     React 控制台 feature 模块与生成的 API 类型
```

HTTP handler 和 React 组件不能直接创建 provider client 或解析原始 provider payload。handler 调用 mailbox/message service；service 执行所有权和能力集检查；provider 仅由 provider/sync 边界调用。

## 核心聚合与契约

### Mailbox

`Mailbox` 是用户可见的统一邮箱，拥有稳定本地 ID 和唯一的 `provider_kind`：

| provider_kind | 地址来源 | 投递/读取模型 |
| --- | --- | --- |
| `local_smtp` | 管理域名 + local part | 本地 SMTP ingress |
| `microsoft_graph` | 已连接 Microsoft 账号 | Graph API |
| `microsoft_imap` | 已连接 Microsoft 账号 | OAuth2 IMAP 回退 |
| `gmail_imap` | 已连接 Google 账号 | OAuth2 或 app-password IMAP |
| `generic_imap` | 已连接账号 | 配置化 IMAP endpoint |

每个邮箱携带 `owner_id`、地址、状态、能力集、生命周期与连接/同步摘要。secret、远程 ID、cursor 和 provider 配置只放在 `MailboxConnection`，不能出现在通用 mailbox 响应中。

### Message

`Message` 拥有本地稳定 ID，保存 mailbox/owner、provider 类型、适用时的不可变 provider message ID、规范化头部、发件/收件人、主题、时间、未读状态、text/HTML、原始 EML key、附件状态与同步版本元数据。

远程邮件唯一性为 `(mailbox_id, provider_message_id)`。本地 SMTP 重试幂等由持久化 inbound spool delivery ID 负责，不能用内容 hash：两封正文完全相同的独立投递仍是两封消息。对外 API 只接受 JoveMail 本地消息 ID，远程 ID 不能用于鉴权。

### 远程账号、文件夹和位置

`MailboxConnection` 表示一条远程账号连接和其凭据。`RemoteFolder` 表示连接中的 provider 文件夹或标签。`MessageLocation` 表示一个本地消息在 provider 中的文件夹/标签位置，从而让一个远程账号有多个文件夹，也让 Gmail 多标签不会复制消息内容。

- Graph ID 与连接、adapter 使用的 immutable-ID 模式一起保存；
- IMAP identity 包含连接、选中 folder、`UIDVALIDITY` 和 UID；
- Gmail 标签/文件夹是 location 元数据，不是另一条消息 ID。

### Provider 能力契约

每个 provider 实现类似下列的类型化操作：

```text
ValidateConnection
ListFolders
ListMessages(cursor, filters)
GetMessage(providerMessageID)
GetAttachment(providerMessageID, attachmentID)
SetRead(providerMessageID)
Delete(providerMessageID)
RefreshCredential
```

能力集由每条连接显式声明。UI 和 API 必须先检查能力集，才能展示或接受 mutation。

## 数据流

### 本地 SMTP 入站

```text
SMTP connection
  -> 规范化 MAIL FROM / RCPT TO
  -> 解析已验证域名与 mailbox/catch-all 策略
  -> 执行收件人和大小上限
  -> 写入不可变原始 EML/object，并提交引用它的 inbound spool record
  -> 仅在 durable enqueue 后返回 SMTP success
  -> Worker claim lease
  -> 解析 MIME、存消息/附件、按 delivery 幂等
  -> 执行提取规则
  -> 入 webhook 和 realtime notification outbox
```

该路径组合 HloolMail 的 public/private 收件人语义与 ShiroMail 的 durable spool。MIME 解析和 webhook 不进入 SMTP session 临界路径。

SMTP 只有在两项耐久步骤均成功后返回 `250`：原始 EML/object 成功落盘，且引用它的 spool record 已提交。任一步失败都返回临时错误且不确认投递。Worker 只 claim 已提交 spool。修复 Job 清理无引用对象，并记录对象缺失错误，不能静默丢弃已接收邮件。

### 远程账号连接与同步

```text
控制台/API 发起连接
  -> OAuth 授权或加密 IMAP 凭据提交
  -> provider adapter 验证账号、scope 与 folders
  -> 保存加密凭据引用和公开连接元数据
  -> 入 initial sync Job
  -> Worker 从 Graph 或 IMAP 读取 page/cursor
  -> 使用 provider ID 幂等地规范化为本地 Message
  -> 推进 sync cursor/status 并发出 mailbox/message event
```

Microsoft 账号有 Graph 权限时优先 Graph；回退到 Microsoft IMAP 时必须是具备合格 IMAP OAuth scope 的独立路径。Gmail 和 generic IMAP 使用各自协议，不触碰 Microsoft endpoint 或 scope。具体 folder alias、scope retry、proxy failover、Token refresh 语义跟进 outlookEmail。

每页同步先持久化消息再推进 cursor/delta token，因此失败可安全重放。同步状态机包含 `initial`、`healthy`、`degraded`、`reauthorization_required`、`resync_required`。delta token 失效、IMAP `UIDVALIDITY` 变化、远端移动/删除或首次同步中断，触发有上限的 reconciliation/full-resync。连接退化时，缓存邮件仅在定义的 freshness window 内可见，且 UI 明确标识。

### 消息读取

```text
HTTP 请求 -> 认证 -> 按本地 message ID 查询 -> owner 授权
  -> 有本地规范化内容时直接返回
  -> 缺失 remote body/attachment 时按策略排入 provider 获取
  -> 保存允许缓存的内容与 provider ID + content version
  -> 返回含 source/capability metadata 的统一 DTO
```

读取不应隐式改变未读状态；仅显式 mutation 或明确声明“消费下一封未读本地邮件”的接口可改变。

## 安全边界

- 浏览器 session 与自动化 API Key 是独立授权策略。
- API Key、webhook secret、OAuth refresh token、IMAP app password、share key 按场景加密或 hash，仅在允许的首次场景展示。
- OAuth 使用 state、PKCE、callback allowlist 和绑定发起 user/connection 的持久化 authorization attempt；保存 granted scopes 和 adapter mode。Graph-only 授权绝不能被当成 IMAP 回退授权。
- 凭据加密记录 key version；key rotation、断开账号、token revoke 和授权失效状态均审计。管理员可看连接诊断，不能 reveal 远程凭据。
- provider adapter 仅在操作边界短暂解密；日志必须脱敏。
- DB 行、storage key、provider call 保持相同 owner scope；connection/provider/storage ID 不可绕过 owner 检查。
- 私有域解析明确 allocated address、catch-all、reserved address 和管理员域操作的优先级。管理员查看消息最小化并审计，绝不获得凭据。
- webhook 必须 HTTPS、SSRF-safe DNS/IP 校验、HMAC、idempotency 与 retry lease。
- HTML 邮件服务端净化、sandbox 渲染；不做密码抓取、授权绕过或浏览器自动化。

## 存储与保留

- SQL：用户、域策略、mailbox、connection、message、附件元数据、event/outbox、提取结果、审计。
- object/file storage：原始 EML 与按策略保存的附件字节。
- cache/queue：lease、rate limit、短期 sync 协调、worker heartbeat；绝不是邮件真相源。

| 数据类别 | 保留/删除规则 |
| --- | --- |
| Inbound spool | 处理成功后保留至 retry/audit window 结束，释放 raw object 引用后删除。 |
| 原始 EML | 随 mailbox/message 保留期保存，消息 hard delete 后删除。 |
| 附件字节 | 随配置的 attachment mode 和消息保留期删除，支持 metadata-only。 |
| 远程缓存 | 仅在 freshness/cache 期限内保存；断开账号或隐私删除时清理。 |
| 凭据 | 加密存储；断开时 revoke/delete，只留非 secret 审计元数据。 |
| Webhook 记录 | 保存状态和脱敏响应，保留有限的运维可见期限。 |
| 审计记录 | 比操作队列保存更久，永不含 secret。 |

## UI 约束

- 继承 HloolMail 的控制台层级、owner-scoped workspace、admin 分离、OpenAPI 生成 client 与紧凑运维风格。
- 远程账号区域跟进 outlookEmail 的分组、别名、连接健康、刷新状态、重新授权、folder 诊断与 provider 失败提示。
- 加入 provider icon/status、mailbox type filter、连接健康和重新授权入口；不做营销页。
- 不支持的 provider 操作必须隐藏或禁用并给出具体原因。

## 兼容、迁移与回滚

JoveMail 从零开始，不导入参考项目数据库。首版 schema 必须分离本地 ID 和 provider ID，并保存 schema version。首期全资源 owner-scoped，不设计 organization migration。

- API 与 Worker 可独立重启，依赖耐久 SQL 和 object/file storage。
- SMTP 可在故障时独立暂停。
- 每个队列项有 attempts、lease、last error 和 operator retry。
- 每个远程 provider 有 feature flag/provider enablement gate。
- migration forward-only，部署前测试备份并附 rollback/runbook。
- 生产 ingress readiness 需要通过 MX、TLS/STARTTLS、SMTP 可达、数据库/对象存储健康、队列积压阈值、备份恢复和 health/readiness。耐久依赖故障时 SMTP 返回临时拒绝，不接受后丢信。

## 关键取舍

| 决策 | 选择 | 原因 |
| --- | --- | --- |
| 本地+远程邮件 | 一个规范化聚合 + 显式能力集 | 统一工作区但不伪装 provider 等价 |
| Ingress 耐久性 | 解析/二次副作用前 spool | 保护已接收 SMTP 邮件 |
| Remote cache | 本地规范化元数据 + 按策略同步/按需获取 | UI 一致但保留来源身份 |
| Microsoft 接入 | Graph 优先、合格 IMAP OAuth 回退 | 直接跟进 outlookEmail 的实战行为 |
| Gmail/IMAP 接入 | 以 outlookEmail 的 IMAP/provider 行为为主参考 | 可复用 folder/alias/refresh/diagnostic 经验 |
| 租户 | 先 owner-scoped | 避免过早重写所有资源 |
| UI | HloolMail 控制台 | 匹配选定的产品基座 |
