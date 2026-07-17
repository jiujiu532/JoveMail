# 统一邮箱架构

## 状态

已实现基线（HloolMail 二开 + Shiro 可靠性能力 + outlookEmail 远程连接）。
源码主路径：仓库根目录 `cmd/`、`internal/`、`web/`。

## 产品边界

JoveMail 在同一工作区管理两类邮箱：

1. 本地临时/私有邮箱：SMTP 入站（Hlool 收件人语义）
2. 远程邮箱：Microsoft Graph、Microsoft IMAP（XOAUTH2）、Gmail IMAP、generic IMAP

UI 可统一展示；后端保留投递来源、身份语义和能力差异。

## 当前包边界（实现）

| 包 | 职责 |
|---|---|
| `internal/smtp` | SMTP 会话、public/private 收件人校验；有 MailStore 时只写 EML+pending spool |
| `internal/spool` | claim/retry worker，解析 EML、落 message/附件/提取/webhook/SSE |
| `internal/mailstore` | 本地 EML/附件文件存储 |
| `internal/mail` | MIME 解析；可保留 attachment bytes |
| `internal/extractor` | 有界正则提取规则 |
| `internal/remotesync` | Graph/IMAP 同步导入本地 message |
| `internal/dnsprovider` | Cloudflare/Spaceship HTTP 客户端 |
| `internal/secret` | AES-GCM 凭据加密（`v1:`，兼容 `enc:`） |
| `internal/http` | REST/OpenAPI、扩展路由（extractor/remote/dns/raw/attachment） |
| `web` | Hlool 控制台二开；自动化页 + 收件详情下载 |

## 本地 Ingress 规则（已落地）

- SMTP DATA 前按域名策略校验收件人（public 须邮箱；private catch-all owner-scoped）
- 生产路径：先写 immutable EML，再提交 `InboundSpoolItem(pending)`，成功后返回 SMTP 成功
- Worker（同进程 `spool.Processor` 或 `cmd/worker`）解析 EML、写 message、附件落盘、提取规则、webhook、SSE
- 测试无 MailStore 时保留同步落 message 兼容路径

## 远程 Provider 规则（已落地）

- `RemoteConnection` owner-scoped，凭据加密
- Graph：refresh_token → access_token → list messages 导入
- Gmail/generic IMAP：LOGIN 拉取
- Microsoft IMAP：要求含 IMAP scope；XOAUTH2
- Graph-only scope 禁止当作 IMAP 回退
- 导入 message 用本地 ID；provider id 写入 headers 元数据

## 安全规则

- Session 与 API Key 分策略
- 远程/DNS secret：`SECRET_ENCRYPTION_KEY` → AES-GCM
- API Key/webhook secret 仍 hash 存储（Hlool 原逻辑）
- HTML 净化 + iframe sandbox
- 附件/EML 下载前做 message 所有权校验

## 关键 API 面

- `/api/extractor-rules*`
- `/api/messages/{id}/extractions`
- `/api/remote-connections*` + `POST .../sync`
- `/api/dns-providers*` + change-sets apply
- `/api/email/{id}/raw`
- `/api/email/{id}/attachments/{attachment_id}`

## 禁止的捷径

- 不整仓复制参考库
- 不把 provider ID 当授权 ID
- 不明文回显远程凭据
- 不在 durable enqueue 前确认 SMTP
- 首期不做多组织租户/计费/主动写邮件客户端

## 已知后续增强

- 远程同步 cursor/delta 完整状态机与 folder/label 一等模型
- Microsoft IMAP 生产级 XOAUTH2 兼容矩阵与更多 Graph 字段
- OpenAPI 生成前端类型的 gen:api 流水线全量刷新
