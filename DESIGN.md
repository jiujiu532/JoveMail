# JoveMail Console Design System

## Product surface

| Item | Decision |
| --- | --- |
| Base | React 19 + Vite + TanStack Query + Zustand console |
| Brand | JoveMail |
| Density | High operations cockpit |
| Language | zh-CN / en-US locales |
| Icons | lucide-react |
| Motion | framer-motion (respect reduced motion) |

## Console surfaces

- Landing / Install / Login / Legal
- Inbox (mailbox list + message list + preview)
- Domain management
- API Keys / Webhooks / Share Links
- API Docs explorer
- Dashboard / Users / Admin panels (audit, DNS, domains, quotas, OAuth, announcements)
- Gmail / Outlook remote mailbox managers

## Remote mail UI

- Console modules: `gmail-mailboxes` and `outlook-mailboxes` (legacy `#/remote-connections` is handoff only)
- Family-scoped connections via `/api/remote-connections?family=gmail|outlook`
- Connection-scoped imported message reader and JoveMail-local query aliases
- Outlook credential update / reauthorization (`client_id` + refresh token)
- Capability-gated actions (do not show local-only actions on remote mailboxes)

## Tokens

Use CSS tokens and layout grammar under `web/src/styles/`. Prefer hairline dividers, soft row hover, and inset workspace panels over nested cards.
