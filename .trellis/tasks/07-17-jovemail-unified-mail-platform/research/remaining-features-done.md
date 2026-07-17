# 收尾能力完成记录

日期: 2026-07-17

## 完成项

1. **附件二进制落盘**
   - `mail.ParseOptions.KeepAttachmentBytes`
   - spool processor 将附件写入 `mailstore` 并设置 `StorageKey`
2. **附件/EML 下载 API**
   - `GET /api/email/{id}/attachments/{attachment_id}`
   - `GET /api/email/{id}/raw`
   - DTO 增加 `downloadable` / `download_url`
3. **远程真实同步**
   - Graph: refresh_token → access_token → list messages 导入
   - Gmail/generic IMAP: LOGIN 拉取最近邮件
   - Microsoft IMAP: XOAUTH2（refresh→access + AUTHENTICATE XOAUTH2）
   - Graph-only scope 仍拒绝 IMAP 回退
4. **DNS 向导 UI**
   - Provider 列表 + Zone/ZoneID/MX 表单 + change-set 列表 Apply

## 验证

- `go test` http/remotesync/spool/mail/secret/dnsprovider/extractor/mailstore/smtp 通过
- `go build ./cmd/server` `./cmd/worker` 通过
