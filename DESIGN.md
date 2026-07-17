# JoveMail Console Design System

> **基座说明（2026-07-17）**：UI 已改为 **HloolMail 控制台二开**，源码直接来自 `参考库/HloolMail-main/web`，并完成 JoveMail 品牌替换。
> 此前 `legacy-first-slice/web` 中的 mock 切片仅作历史保留，不再作为产品 UI 基线。

## Product surface

| Item | Decision |
| --- | --- |
| Base | HloolMail console (React 19 + Vite + TanStack Query + Zustand) |
| Brand | JoveMail |
| Density | High operations cockpit |
| Language | zh-CN / en-US locales |
| Icons | lucide-react |
| Motion | framer-motion (respect reduced motion) |

## Current console surfaces (from HloolMail)

- Landing / Install / Login / Legal
- Inbox (mailbox list + message list + preview)
- Domain management
- API Keys / Webhooks / Share Links
- API Docs explorer
- Dashboard / Users / Admin panels (audit, DNS, domains, quotas, OAuth, announcements)

## Extension points for unified mail (next)

- Provider badge / filter for `local_smtp | microsoft_graph | microsoft_imap | gmail_imap | generic_imap`
- Connected-account setup and reauthorization (outlookEmail behaviour)
- Capability-gated actions (do not show local-only actions on remote mailboxes)

## Tokens

Continue using the CSS tokens and layout grammar already defined in HloolMail styles under `web/src/styles/`. Prefer hairline dividers, soft row hover, and inset workspace panels over nested cards.
