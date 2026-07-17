# JoveMail Spec

| 文档 | 用途 |
|---|---|
| [统一邮箱架构](./unified-mail-architecture.md) | 模块边界、入站 spool、远程同步、安全与禁止捷径 |

## Pre-Development Checklist

- [ ] 本地 SMTP 改动是否经过 spool 耐久边界？
- [ ] 远程连接是否 owner-scoped 且凭据加密？
- [ ] Graph vs IMAP scope 是否分开校验？
- [ ] 附件/EML 下载是否校验 message 所有权？
- [ ] 新 API 是否登记 apispec 或 allowlist？

## Quality Check

- [ ] `go test` 覆盖 mailstore/spool/remotesync/extractor/secret/dnsprovider/http
- [ ] `go build ./cmd/server ./cmd/worker`
- [ ] `cd web && npm run build`
- [ ] 不把 secret 打进日志或 API 响应
