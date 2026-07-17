# Shiro / outlookEmail 能力并入记录

日期: 2026-07-17

## 已加入（Hlool 基座之上）

| 能力 | 实现位置 | 状态 |
|---|---|---|
| 原始 EML 存储 | `internal/mailstore` + SMTP 写入 `Message.RawStorageKey` | 已接 SMTP |
| 入站 spool 记录 | `models.InboundSpoolItem`（与 message 同事务 completed 记录） | 已落库 |
| 提取规则引擎 | `internal/extractor` + `ExtractorRule`/`ExtractionResult` | 收信后评估 |
| 提取规则 API/UI | `/api/extractor-rules*` + 页面「提取规则」 | 已接导航 |
| 远程邮箱连接 | `RemoteConnection` + `/api/remote-connections*` + 页面「远程邮箱」 | 凭据密文占位存储 |
| DNS Provider | `DNSProviderAccount`/`DNSChangeSet` + API + 页面 | Cloudflare/Spaceship 账号与 change-set 预览 |
| Worker 入口 | 同进程处理；spool 当前与 message 同步 completed | 后续可拆 `cmd/worker` 异步 claim |

## 本轮续作（已完成）

| 能力 | 落点 |
|---|---|
| SMTP 异步 Spool | MailStore 存在时：只写 EML + pending spool；`spool.Processor` / `cmd/worker` 异步落 message/webhook/SSE/extractor |
| AES 凭据 | `internal/secret` AES-GCM `v1:`；Handler/server 注入 `SECRET_ENCRYPTION_KEY` |
| 远程同步 | `POST /api/remote-connections/:id/sync` + heartbeat 消息；拒绝 Graph-only scope 的 IMAP 回退 |
| DNS apply | `POST /api/dns-change-sets/:id/apply` + Cloudflare/Spaceship HTTP client（httptest 覆盖） |

## 仍可增强

- 附件二进制从 EML 二次拆出单独落盘
- Graph/IMAP **真实邮件列表/正文**网络适配（当前 sync 为可验证的 heartbeat 管道 + scope 门禁）
- Spaceship 双密钥与 Cloudflare zone 列表 UI 向导

## 验证

- `go test ./internal/mailstore ./internal/extractor ./internal/smtp`
- `go build ./cmd/server`
- `cd web && npm run build`
