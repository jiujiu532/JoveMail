# JoveMail 实施计划

## 前置条件

- 本计划保持 `planning`，直到你审阅并批准这些文档。
- 不复制参考项目，只在 JoveMail 自有契约后重新实现获批行为。
- `prd.md` 中三项开放决策必须在依赖它们的阶段开始前确认。

## Phase 0：仓库基础

1. 创建 Go module、React TypeScript 控制台、formatter/linter/test 工具、开发配置与 CI quality gate。
2. 按 `design.md` 建立包边界；建立 OpenAPI source 与生成的类型化前端 client 工作流。
3. 在任何 provider 凭据入库前完成配置校验、结构化日志、health/readiness 与 secret encryption abstraction。
4. 验证：Go 单测、静态检查、前端 typecheck/lint/test/build、配置 smoke test。

## Phase 1：身份、所有权与统一邮箱契约

1. 实现 user/session、owner-scoped authorization、API Key hash/scope/quota 和 admin boundary。
2. 建立 `Mailbox`、`MailboxConnection`、`Message`、`Attachment`、`InboundSpoolItem`、sync state 和 webhook outbox 的 migration/repository。
3. 实现统一 mailbox/message DTO 与 capability declaration。
4. 定义 `RemoteAccount`、`RemoteFolder`、`MessageLocation`；保存 Graph、Gmail 和 IMAP 的原生身份作用域，不能把 folder、label、UID、UIDVALIDITY 混成一个泛 ID。
5. 增加 owner、provider-ID idempotency、storage-key/connection-ID 越权尝试测试。
6. 验证：空库 migration、ownership matrix、OpenAPI contract、生成前端类型检查。

## Phase 2：本地临时/私有邮箱

1. 实现 verified domain、public/private allocation policy 和显式 catch-all 配置。
2. 实现 SMTP state、收件人校验、上限、raw EML durable spool、Worker lease/retry、MIME parse、object/file storage 和 cleanup。
3. 实现本地邮箱创建、过期、续期、删除、列表、消息、next-unread polling、附件读取。
4. 消息存储后执行 extraction rule 并持久化结果。
5. 验证：public rejection、private catch-all precedence、相同正文独立投递、大小限制、MIME/附件、object+spool 双提交、Worker crash recovery、orphan cleanup、retention cleanup、owner isolation 的 SMTP fixture。

## Phase 3：远程 Provider 框架（以 outlookEmail 为主参考）

1. 实现 provider registry、capability contract、带 key version 的加密 connection 配置、sync queue/state、诊断、OAuth state/PKCE、scope persistence、reauthorization、revoke 和 audit。
2. 按 outlookEmail 的 Graph token/scope 诊断与读取行为实现 Microsoft Graph connection/sync/read。
3. 按 outlookEmail 的 Microsoft OAuth IMAP scope、folder mapping、UID 读取与 Graph 失败回退规则实现 Microsoft IMAP。
4. 按 outlookEmail 的 provider metadata、IMAP folder alias、proxy failover、账号/别名语义实现 Gmail IMAP 与 generic IMAP shared adapter。
5. 按 outlookEmail 的 Token 刷新任务模型实现单账号、批量和定时刷新；JoveMail 使用耐久 queue/state，不能依赖单进程内存状态。
6. 验证：fake Graph/IMAP provider contract、token refresh failure、scope mismatch/fallback、cursor atomicity、delta token/UIDVALIDITY reset、folder/label location、encrypted secret rotation、proxy failure、capability gating。

## Phase 4：统一控制台和自动化

1. 构建 HloolMail 风格的 application shell、认证、workspace/admin split、mailbox inventory、provider filter 和健康状态。
2. 构建共享 message list/detail，展示来源标签和 provider-aware action availability。
3. 构建 connected-account setup、outlookEmail 风格分组/别名/刷新/重新授权/同步诊断，以及本地域名/邮箱管理。
4. 增加 API-key automation、签名 webhook outbox/delivery UI、extraction rule 配置、OpenAPI/CLI 文档。
5. 验证：本地邮箱与 mock remote provider 的 browser E2E、桌面/移动 visual QA、a11y 检查。

## Phase 5：运维加固

1. 增加 metrics、audit event、运维看板、queue recovery、backup/restore 指南和 deployment runbook。
2. 做 security review，覆盖 credential storage、SMTP abuse limit、SSRF、XSS、API Key 暴露、附件和 ownership bypass。
3. 确定 deployment topology、25 端口/TLS/MX、数据库/object storage backup policy。
4. 验证：Worker/API restart、lease recovery、database/object-storage failure、backlog threshold、provider timeout、webhook retry、backup/restore fault injection。

## 依赖与拆分

- Phase 1 必须先于 Phase 2/3，因为 owner 与 mailbox identity 是跨 provider 不变量。
- Phase 2 和 3 在公共契约获批后可拆成独立 child task 并行。
- Phase 4 只消费已稳定的本地/远程 API 契约。
- Phase 5 是公开生产部署门槛，不阻断本地开发 demo。

建议在批准后创建 child task：

1. `foundation-and-contracts`
2. `local-smtp-temporary-mail`
3. `remote-microsoft-gmail-imap-connectors`
4. `unified-console-and-automation`
5. `operations-and-security-hardening`

## 审查门槛

| 门槛 | 所需证据 |
| --- | --- |
| 启动前 | 你批准 PRD/设计，并解决或接受开放决策 |
| Phase 2 前 | schema、owner、API contract、migration 审过 |
| Phase 3 前 | credential model、outlookEmail 对齐的 provider contract 审过 |
| Phase 4 前 | 本地和远程邮箱测试套件分别通过 |
| 生产前 | security review、restore drill、SMTP/MX 运维测试、UI E2E 通过 |

## 回滚点

- Provider contract test 通过前保持 provider feature disabled。
- 首次 remote sync release 不开放 destructive remote action；远程删除作为后续 opt-in capability。
- retention job 验证前保留 raw EML；无 backup/restore coverage 不启用不可逆附件清理。
- 首批 release 使用 additive migration，每次 schema rollout 前保持已验证 backup restore。
