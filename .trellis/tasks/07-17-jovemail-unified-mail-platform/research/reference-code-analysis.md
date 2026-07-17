# JoveMail 参考库源码分析

## 范围

本文记录 `D:\Python\JoveMail\参考库` 三个仓库的源码级证据，区分可复用的实现模式和产品定位。它不构成复制代码的许可。

## HloolMail：架构和 UI 基座

### 已验证源码证据

- `cmd/server/main.go` 让同一二进制承担 server（`serve`）和 CLI。
- `internal/serverapp/server.go` 完成配置校验、数据库迁移，启动 cleanup/domain health/MX retry/webhook/email delivery、SMTP 和 Gin HTTP，并协调退出。
- `internal/smtp/backend.go` 解析 RCPT、限制 DATA 大小、事务写 message、入 webhook、发布 SSE inbox event。
- `internal/domain/resolver.go` 规范化收件人，解析精确域名，并通过 `publicsuffix.EffectiveTLDPlusOne` 查找已验证 wildcard 父域。
- `internal/smtp/backend.go:85-108`：public domain 无 mailbox 时拒收；private domain 无 mailbox 时路由到 domain owner。
- `internal/models/models.go` 分离 `Mailbox`、`Message`、`APIKey`、`ShareLink`、`WebhookEndpoint` 和持久化 delivery record。
- `internal/http/router.go` 分离普通 workspace 与 `/api/admin/*` 授权边界，并输出 OpenAPI/文档。
- `internal/auth/apikey.go` 采用随机 key material、bcrypt hash 和 quota。
- `internal/webhook/worker.go` 使用持久 delivery state、claim/lease、HMAC、响应体上限和分段退避。
- `internal/mail/parser.go` 限制 MIME part、正文和附件，但只保存附件元数据。

### JoveMail 选择

采用 HloolMail 的模块化单体形态、user/admin 边界、控制台交互、API Key、OpenAPI-first client、SSE、public/private 域名语义和自动化 API。

不沿用其“SMTP 直接写 message”作为唯一耐久路径；JoveMail 在昂贵解析和副作用前先进入 spool。

## ShiroMail：可靠性与产品能力补充

### 已验证源码证据

- `backend/cmd/api/main.go` 启动 API；`backend/cmd/worker/main.go` 启动 Worker，并通过 Redis heartbeat health check。
- `backend/internal/bootstrap/app.go` 组装 HTTP、可选 SMTP、webhook dispatcher、forward queue；SMTP 运行时设置来自 system config repository。
- `backend/internal/modules/ingest/smtp/session.go` 是显式 SMTP state machine，处理 EHLO/STARTTLS/MAIL/RCPT/DATA 和收件人数上限。
- `direct_service.go` 限制 raw 输入、解析、校验 policy，并 enqueue `SpoolItem` 或直接存储。
- `spool.go` 提供 pending/processing/completed/failed、lease、retry、max attempt。
- `bootstrap/worker.go` 并发处理 inbound spool、同步、过期/保留清理和 job history；ingress spool 使用 8 个 worker slot。
- `raw_parser.go` 用 `enmime/v2` 保存 raw bytes、解析头部/正文/附件，并限制 100MB。
- `file_storage.go` 将原始 EML/附件写入清理过的 storage root，并提供 storage health check。
- `extractor/matcher.go` 限制 regex 和 searchable body，按 mailbox/domain/sender/subject scope，并支持 first/all/capture-group。
- `database/models.go`、`tenancy/context.go`、`middleware/tenant.go` 有部分 tenant/membership 基础；企业设计文档描述的能力超出当前代码证明范围。

### JoveMail 选择

采用 durable ingress spool、独立 Worker、raw EML/附件 storage abstraction、提取规则上限、provider/change-set 思路和 job/heartbeat 运维模式。

首期不引入 ShiroMail 的 organization tenancy、billing 和完整 outgoing mail 路线。

## outlookEmail：远程账号接入主参考

### 已验证源码证据

- `web_outlook_app.py` 将 11 个 segment 通过 compile/exec 注入同一 Flask globals；这是打包办法，不作为架构参考。
- `outlook_web/segments/01_bootstrap.py` 配置 Flask session、可选 CSRF、rate limit、SQLite，使用 `SECRET_KEY` + PBKDF2 推导 Fernet 加密。
- `03_mail_helpers.py` 实现 Graph access token、scope retry candidate、Graph mailbox/message/attachment、Outlook OAuth IMAP 和 generic IMAP；同时具备 proxy failover 与 IMAP folder discovery。
- `03_mail_helpers.py` 明确区分 Graph refresh scope 和 IMAP OAuth scope，记录 provider response diagnostics。
- `02_groups_accounts.py` 实现账号 group、树形 group 校验、account alias/tag 查询、filter 和 pagination。
- `05_routes_refresh_mail.py` 实现批量刷新 state、lock、log、stop request、rotated token 持久化和 SSE progress。
- `06_routes_temp_email.py` 接入 GPTMail、DuckMail、Cloudflare Temp Email。
- `07_routes_oauth_settings_external.py` 处理 Microsoft OAuth code exchange、配置、缓存和 external API 行为。
- `08_forwarding_scheduler_errors.py` 实现 SMTP/Telegram/WeCom 定时转发。
- `10_routes_email_shares.py` 实现 token 化邮件分享。

### JoveMail 选择

outlookEmail 是 Outlook/Hotmail/Gmail/IMAP 接入的主行为基线：

- Microsoft Graph 优先，Graph scope/授权失败后走拥有合格 IMAP OAuth scope 的 Microsoft IMAP 回退；
- Graph/IMAP 读取、附件、folder alias、UID 语义和错误诊断；
- provider-aware token refresh、代理 failover、连接降级和重新授权；
- 账号 group、alias、tag、批量与定时刷新；
- Gmail/通用 IMAP 的 provider metadata、folder 处理和认证差异。

JoveMail 不采用 global `exec` 分段、单 SQLite runtime、浏览器/密码自动化、Docker socket 更新或其 UI 架构；会将这些行为放入 Go 类型化 provider adapter 和耐久 job/state 中。

## 三库综合

| JoveMail 能力 | 主来源 | 支持来源 |
| --- | --- | --- |
| 控制台、user/admin 边界、API/CLI | HloolMail | ShiroMail |
| 本地 SMTP 收件人语义 | HloolMail | ShiroMail SMTP state machine |
| durable local processing、EML 存储 | ShiroMail | HloolMail message API |
| Outlook/Hotmail/Gmail/IMAP 接入 | outlookEmail | HloolMail auth/API boundary |
| Graph/IMAP fallback、folder/alias/refresh | outlookEmail | JoveMail provider contract |
| webhook/retry 安全 | HloolMail | ShiroMail dispatcher |
| extraction rule | ShiroMail | HloolMail automation surface |
| enterprise tenancy/billing | 延后 | ShiroMail design only |

## 规划风险

1. 统一 inbox 不代表 mutation 能力一致，capability 必须是一等概念。
2. Graph、Microsoft IMAP、Gmail IMAP、generic IMAP 的 ID、folder、scope、refresh 语义不同，UI 不能抹平。
3. SMTP 不能在耐久边界前确认接收。
4. 远程凭据和本地 raw EML 是最高价值 secret，安全必须先于体验优化。
5. owner-scoped 资源稳定前过早加 organization，会放大每个 query 和授权路径的复杂度。
