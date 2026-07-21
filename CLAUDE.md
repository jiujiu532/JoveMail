# CLAUDE.md

This file provides guidance to Claude Code (claude.ai/code) when working with code in this repository.

## What this is

JoveMail is a disposable / operations mail console: Go API + embedded/static Vite frontend. It is a JoveMail-branded fork of the HloolMail console model (module path `jovemail`). Product UI source is `web/` (from HloolMail), not `legacy-first-slice/`.

Two mail planes must never be mixed:

| Plane | Meaning | Auth | Primary routes |
| --- | --- | --- | --- |
| First-party | Local domain MX → spool → messages | Session and/or `X-API-Key` | `/api/emails*`, `/api/mailboxes*`, `/api/generate-email`, first-party share |
| Remote | External Gmail/Outlook connections | Session for management; API Key for fetch helpers | `/api/remote-connections*`, `/api/remote-mail*` |

Remote messages set `Message.remote_connection_id`. Do **not** invent synthetic Domain/Mailbox rows for Gmail/Outlook, and do **not** put remote mail through first-party `authorizeInbox` / share-as-mailbox semantics. Remote share uses `resource_type=remote_connection`. Plus-address resolve (`123+tag@outlook.com` → primary) is intentional: aliases are local query keys, not provider-side alias creation.

Secrets encrypt with `SECRET_ENCRYPTION_KEY` (AES-GCM). Never return `secret`, refresh tokens, or cipher text in JSON, logs, OpenAPI examples, or fixtures.

## Commands

### Backend (repo root)

```bash
go build ./cmd/server ./cmd/worker
go test ./internal/http ./internal/remotesync ./internal/models ./internal/apispec -count=1
go test ./internal/http -run TestOpenAPISpecMatchesRoutes -count=1
go test ./internal/remotesync -run TestName -count=1
# Prefer package-scoped tests while iterating; full suite only when needed:
go test ./... -count=1
```

Lint (when `golangci-lint` is installed): config is `.golangci.yml` (v2).

### Frontend (`web/`)

```bash
cd web
npm install
npm run dev              # Vite; proxies /api → http://localhost:3000
npm test                 # vitest run --environment jsdom
npm run build            # tsc --noEmit then vite build
npm run lint
npm run format           # prettier --check
npm run gen:api          # openapi-snapshot.json + src/types/generated.ts
npm run check:api        # gen:api + fail if snapshot/types dirty
```

Node engines: `^20.19.0 || >=22.12.0`.

### Local Windows stack

Needs a root `.env` (see `.env.example`). Defaults: HTTP `:3000`, SMTP `:2525`, SQLite `storage/hlool-mail.db`.

- `start-api.bat` → `go run ./cmd/server` (sets a local `SECRET_ENCRYPTION_KEY` if unset)
- `start-frontend.bat` → Vite `http://127.0.0.1:5173` (API must already run)
- `start-dev.bat` → both

Health: `http://127.0.0.1:3000/api/health`.

### OpenAPI pipeline

1. Routes live in `internal/http/router.go`.
2. Spec source of truth: `internal/apispec/` (especially `spec.go`).
3. Snapshot: `go run ./cmd/openapi-snapshot` (also driven by `web` scripts).
4. Types: `openapi-typescript` → `web/src/types/generated.ts`.

Every new stable route must be registered in `internal/apispec` or `TestOpenAPISpecMatchesRoutes` fails. Prefer real ops over `allowUndocumentedAPIRoute`. After route/schema changes: `cd web && npm run gen:api` and commit `openapi-snapshot.json` + `web/src/types/generated.ts`.

OpenAPI/docs strings must **not** contain the substring `SSE` (hard-fail in `internal/apispec/spec_test.go`). Use `text/event-stream` / `stream`.

Do not put session-only remote management into `AutomationOperations()` / skill core table. `/api/remote-mail*` is the API-Key automation surface for remote fetch.

## Architecture

### Process layout

- `cmd/server` — default `serve` path runs `serverapp.RunWithSignals()`; other args go to `internal/cli` (operator CLI).
- `cmd/worker` — inbound spool processor only (can run separately from the all-in-one server).
- `cmd/openapi-snapshot` — prints OpenAPI JSON for the frontend codegen pipeline.
- `internal/serverapp` — wires config, DB migrate, mailstore, spool, SMTP, webhooks, email delivery, domain health jobs, HTTP router.
- `internal/http` — Gin `Handler` + `NewRouter`; middleware: request ID, metrics, recovery, security headers, CORS, session load, optional API key, same-origin session write.
- `internal/smtp` + `internal/spool` — ingress durability and message materialization.
- `internal/mailstore` — on-disk EML/blob storage under `MAIL_STORAGE_ROOT` (default `storage/mail`).
- `internal/remotesync` — Gmail/Outlook sync, bulk refresh jobs (`RefreshCoordinator`), ownership checks.
- `internal/apispec` — OpenAPI + markdown/skill docs generators.
- `internal/dnsprovider` — DNS provider credentials and change-sets (MX/DNS ops).
- `internal/secret` — AES-GCM seal/open for remote credentials and similar secrets.
- `internal/db` — GORM open (SQLite or Postgres) + `AutoMigrate` **and** versioned SQL under `internal/db/migrations/{sqlite,postgres}/` via `RunMigrations`.
- `internal/models` — GORM models; remote fleet includes `RemoteRefreshJob` / `RemoteRefreshLog`.
- `internal/auth` — sessions, API keys, passkeys helpers.
- `internal/events` — in-process hub for inbox/notification streams (`text/event-stream`).
- `internal/frontend` — optional embed (`embed_frontend` build tag) of `web/dist`; otherwise `FRONTEND_DIST`.

Release image build (see `Dockerfile`) compiles frontend then Go with `-tags embed_frontend`. Local verification should use `go build` / `npm run build`, not local Docker (workspace policy: do not install Docker or run local Docker builds when non-Docker checks exist).

### First-party mail path

SMTP accept → spool durable write → `spool.Processor` parses → `mailstore` + DB `Message`/`Attachment` → optional webhook enqueue → console `/api/emails*` and inbox stream.

### Remote mail path

`RemoteConnection` (family `gmail|outlook`) stores sealed credentials → sync/live-fetch via `remotesync` → messages tagged with `remote_connection_id` → management UI on Gmail/Outlook pages; automation poll via `/api/remote-mail*`. Bulk production sync: `POST /api/remote-connections/refresh-jobs` (concurrency default 20, max 50) + `.../stream` for progress.

### Frontend

- Stack: React 19, Vite 8, TanStack Query, Zustand, Tailwind 4, framer-motion, lucide-react.
- Entry: `web/src/main.tsx` → `App.tsx` (hash/popstate routing for install/login/legal/shared/console).
- Console shell: `web/src/components/layout/`; pages in `web/src/pages/` and feature modules under `web/src/features/` (`admin`, `api-keys`, `webhooks`, `remote-mailbox`).
- Remote UI: `GmailMailboxesPage.tsx`, `OutlookMailboxesPage.tsx`, `features/remote-mailbox/`. Legacy `#/remote-connections` is handoff only.
- API client: `web/src/api.ts` (+ generated types). Dev proxy: `/api` → `:3000`.
- UI grammar / tokens: root `DESIGN.md` and `web/src/styles/`. Prefer hairline dividers and inset workspace panels over nested cards. Capability-gate remote vs first-party actions.

### Brand / copy

Product brand is JoveMail. Older strings may still say Hlool/HLOOL in env names (`HLOOLMAIL_*`), image names, or docs generators—prefer JoveMail in new user-facing copy.

## Data / migrations

- New models: add to `AutoMigrate` list in `internal/db/db.go` and add versioned SQL under `internal/db/migrations/{sqlite,postgres}/` when a data migration is required (not only schema drift).
- SQLite is the default local driver; Postgres is compose/production-oriented.

## Explicit non-goals / rejects

- No password-driven Microsoft token extraction / auto-auth queues.
- No provider-side Gmail sendAs / MS proxyAddresses creation via API.
- No folding remote mail into first-party webhook/share as if it were MX mail.
- Do not treat `参考库/`, `legacy-first-slice/`, or gitignored `.trellis/` as deployable product code.

## Agent / Trellis notes

Project agent notes also live in root `AGENTS.md` (kept in sync with this architecture). Trellis workflow/specs under `.trellis/` when present (often gitignored): read `.trellis/spec/jovemail/` before mail/spool/remote changes; use Trellis skills for task planning when the session is under Trellis.

## Verify before calling done

1. Relevant `go test` packages green  
2. `go build ./cmd/server ./cmd/worker`  
3. If routes/schemas changed: `cd web && npm run check:api` (or `gen:api` + intentional snapshot commit)  
4. If UI changed: `cd web && npm run build` (and `npm test` when touching tested modules)  
5. No secrets in responses, logs, OpenAPI examples, or fixtures  
