# JoveMail 统一邮箱管理平台

## 目标

JoveMail 是一个可自托管的统一邮箱管理产品：用户既能创建并管理临时/私有邮箱，也能接入已有的 Outlook、Hotmail、Gmail 与其他 IMAP 邮箱。所有邮箱在同一工作区展示，但产品不能抹平不同邮箱来源在投递、身份、同步和操作能力上的差异。

- **HloolMail**：本地 SMTP 临时/私有邮箱、Go 服务架构、控制台体验、API 边界的基座。
- **outlookEmail**：Outlook/Hotmail/Gmail/通用 IMAP 账号接入、Graph 优先与 IMAP 回退、Token 刷新、分组/别名和远程读信行为的主参考。
- **ShiroMail**：可靠 SMTP 入站、Spool、原始 EML/附件存储、提取规则、Worker 与运维能力的补充参考。

参考项目只用于提炼行为与模式，不直接复制或合并代码。

## 已确认的产品决策

- JoveMail 同时是临时邮箱产品和远程邮箱账号管理产品，不是二选一。
- Outlook/Hotmail 和 Gmail 是一等接入目标；通用 IMAP 是兼容扩展点，不能代替其各自的 provider 行为。
- Outlook/Gmail/IMAP 的行为基线以 `outlookEmail` 实际代码为准，包括 Microsoft Graph 优先、Microsoft OAuth IMAP 回退、IMAP 文件夹映射、代理/失败诊断、账号分组、别名与 Token 刷新流程。
- 首期优先建立一致的邮箱模型；不把企业组织、多租户、主动发信、计费和桌面邮件客户端纳入首轮实施。

## 用户价值

1. 开发者或运营者可为自有域名生成临时/私有邮箱，经由 JoveMail SMTP 收信。
2. 同一用户可连接个人或业务 Outlook/Hotmail/Gmail 邮箱，并与本地邮箱一起查看和管理邮件。
3. 自动化流程可等待验证码邮件、安全读取消息，并接收签名 webhook。
4. 管理员可在同一控制台管理域名、邮箱、连接账号、限额和运行诊断。

## 需求

### R1. 统一邮箱工作区

- 工作区同时展示本地临时/私有邮箱与远程连接邮箱。
- 每个邮箱展示 provider 类型、地址、所有者、生命周期状态、能力集、最后同步状态和最后邮件时间。
- 邮件列表、详情、未读状态、搜索/筛选和破坏性操作使用统一用户契约，但必须先检查 provider 能力。

### R2. 本地临时和私有邮箱

- JoveMail 为已配置域名接收 SMTP 入站邮件，并持久化为规范化消息记录。
- 公共临时域名必须先创建邮箱，才可投递。
- 私有域名可启用 owner 范围内的 catch-all；策略必须逐域显式配置，绝不能跨用户泄漏邮件。
- 本地邮箱支持创建、过期/续期、删除、消息保留；DNS 验证满足时支持子域/通配符地址。

### R3. Outlook、Hotmail、Gmail 与 IMAP 账号

- 用户可通过 OAuth 连接 Microsoft 账号，并在授权 scope 满足时通过 Microsoft Graph 读信。
- Microsoft 账号必须实现与 `outlookEmail` 一致的清晰回退模型：Graph 不可用或 scope 不足时，使用拥有独立合格 IMAP OAuth scope 的 Microsoft IMAP 连接；不得把仅 Graph scope 的 token 当作 IMAP 凭据。
- Gmail 和兼容 provider 按其支持的 IMAP 认证方式接入；首期 Gmail 采用 OAuth 2.0 优先，并将 app password 作为明确标注的自托管兼容模式。
- 远程凭据仅加密保存，创建后不再返回明文；连接状态、同步状态、provider 诊断和重新授权路径必须可见。
- 远程账号、文件夹/标签、远程消息身份和消息位置必须分建模型。保留 Graph immutable ID、IMAP `UIDVALIDITY + UID`、Gmail 标签/文件夹位置等原生作用域。
- 行为应跟进 `outlookEmail`：账号分组、别名、Token 批量/定时刷新、IMAP 文件夹别名解析、Graph scope 失败诊断、远程缓存与连接降级提示。

### R4. 邮件完整性与安全

- 本地邮件保存原始 EML、解析后的 text/HTML、头部和附件元数据；附件字节的默认保留策略由评审决定并在界面可见。
- 远程消息保留 provider ID 和重新获取来源消息所需元数据，禁止混淆远程 ID 与 JoveMail 本地 ID。
- HTML 邮件服务端净化、前端 sandbox 渲染。
- 每个列表、读取、删除、下载、分享和自动化操作都先执行消息所有权检查。
- 本地 SMTP 重试根据持久化 inbound delivery/spool 身份幂等，不得按内容 hash 合并两封内容相同但独立投递的邮件。
- 远程同步必须先写消息页再推进 cursor/delta token，并定义 token 失效、IMAP `UIDVALIDITY` 变更、移动/删除和首次同步中断后的恢复方式。

### R5. 自动化与集成

- API Key 归属用户，有 scope、配额和 hash 存储；仅创建或显式 reveal 时展示明文。
- API 支持本地邮箱生成、下一封未读邮件轮询、邮箱/消息查询，以及按能力集约束的远程邮箱查询。
- 新的本地邮件支持签名 webhook，具备 SSRF 防护、持久投递记录、重试和幂等键。
- 验证码、链接等提取规则受输入和正则上限约束。

### R6. 控制台与管理

- 信息架构、视觉系统、工作区/admin 隔离延续 HloolMail；远程邮箱 UI 的账号分组、别名、连接诊断和刷新交互跟进 outlookEmail。
- 普通用户只能管理自己的邮箱、消息、密钥、webhook 和连接账号。
- 跨用户诊断和干预隔离在 admin 路由，并最小化内容访问、全程审计、绝不暴露远程凭据。
- 不支持的操作必须明确隐藏或禁用并说明原因，不能让用户在远程邮箱上执行本地邮箱语义的失败操作。

### R7. 可靠性与运维

- SMTP 接收限制消息/收件人数量，并返回可诊断的 SMTP 错误。
- SMTP 必须在昂贵解析和二次副作用之前建立耐久边界，使已接收邮件可在故障后重试。
- 同步、webhook、保留清理和入站处理必须可观测，并在适用处使用 retry/lease 语义。
- 产品提供 health/readiness 与非敏感 metrics。
- 投产前定义 inbound spool、EML、附件、远程缓存、凭据、webhook 和审计记录的保留/删除顺序；明确数据库/对象存储不可用、队列积压、TLS/MX、备份恢复和健康检查的阻断标准。

## 首期非目标

- 用户自主编写并发送邮件、草稿、会话、联系人、完整 IMAP/POP3 服务端。
- Outlook/Gmail 浏览器自动化、密码抓取或绕过 provider 授权与同意流程。
- 企业组织多租户、SAML/SCIM、计费、订阅和许可证。
- 桌面应用、浏览器扩展、Docker socket 在线更新，或采用 outlookEmail 的分段 `exec` 架构。
- 重写、整仓复制或合并三个参考项目。

## 验收标准

- [ ] AC1：规划定义一套统一的 mailbox/message 词汇，覆盖本地 SMTP、Microsoft Graph、Microsoft IMAP 回退、Gmail IMAP 和通用 IMAP，且不混淆 provider 身份。
- [ ] AC2：本地接收和远程同步流程都明确所有权、安全、失败、重试和保留行为。
- [ ] AC3：HloolMail 的 user/admin 边界得到保留；ShiroMail 和 outlookEmail 的选用模式都有源码依据。
- [ ] AC4：实施计划先建立数据契约再扩展 UI，且每个阶段有验证门槛。
- [ ] AC5：项目 Spec 无模板占位，并明确哪些内容是尚未实现的规划基线。
- [ ] AC6：PRD、设计、实施计划和源码调研可在 `task.py start` 前由用户完整审核。

## 后续评审决策

1. **附件保留策略**：本地附件字节默认存储还是默认仅元数据？建议：默认保存原始 EML 与附件字节，但使用可配置的期限和 metadata-only 模式。
2. **工作区范围**：首期保留 HloolMail 的 per-user ownership，还是立即做共享组织？建议：先 per-user ownership，有明确协作需求后再引入 organization。
