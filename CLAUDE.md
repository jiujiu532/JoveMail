# CLAUDE.md

This file provides guidance to Claude Code (claude.ai/code) when working with code in this repository.

## What this is

JoveMail is a disposable / operations mail console: Go module `jovemail` (Go 1.25) + Vite React console in `web/`. **Product UI source is `web/` only.**

Two mail planes must never be mixed:

| Plane | Meaning | Auth | Primary routes |
| --- | --- | --- | --- |
| First-party | Local domain MX → spool → messages | Session and/or `X-API-Key` | `/api/emails*`, `/api/mailboxes*`, `/api/generate-email`, first-party share |
| Remote | External Gmail/Outlook connections | Session for management; API Key for fetch helpers | `/api/remote-connections*`, `/api/remote-mail*` |

Remote messages set `Message.remote_connection_id`. Do **not** invent synthetic Domain/Mailbox rows for Gmail/Outlook, and do **not** put remote mail through first-party `authorizeInbox` / share-as-mailbox semantics. Remote share uses `resource_type=remote_connection`. Plus-address resolve (`123+tag@outlook.com` → primary) is intentional: aliases are local query keys, not provider-side alias creation.

Secrets encrypt with `SECRET_ENCRYPTION_KEY` (AES-GCM). Never return `secret`, refresh tokens, or cipher text in JSON, logs, OpenAPI examples, or fixtures. Provider failures on the wire use `remotesync.PublicErrorMessage` / `ClassifyRemoteError` — never `err.Error()` for remote HTTP/LastError/refresh logs/live list.

## Commands

### Backend (repo root)

```bash
go build ./cmd/server ./cmd/worker
go test ./internal/http ./internal/remotesync ./internal/models ./internal/apispec -count=1
go test ./internal/http -run TestOpenAPISpecMatchesRoutes -count=1
go test ./internal/remotesync -run TestName -count=1
go test ./internal/db -run TestName -count=1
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

### Local development

Needs a root `.env` (see `.env.example`). Defaults: HTTP `:3000`, SMTP `:2525`, SQLite `storage/jovemail.db`.

```bash
go run ./cmd/server
# health: http://127.0.0.1:3000/api/health

cd web && npm run dev
```

### OpenAPI pipeline

1. Routes live in `internal/http/router.go` (handler methods split across `*_handlers.go`).
2. Spec source of truth: `internal/apispec/` (especially `spec.go`).
3. Snapshot: `go run ./cmd/openapi-snapshot` (also driven by `web` scripts).
4. Types: `openapi-typescript` → `web/src/types/generated.ts` (**do not hand-edit**).

Every new stable route must be registered in `internal/apispec` or `TestOpenAPISpecMatchesRoutes` fails. Prefer real ops over `allowUndocumentedAPIRoute`. After route/schema changes: `cd web && npm run gen:api` and commit `openapi-snapshot.json` + `web/src/types/generated.ts`.

OpenAPI/docs strings must **not** contain the substring `SSE` (hard-fail in `internal/apispec/spec_test.go`). Use `text/event-stream` / `stream`.

Do not put session-only remote management into `AutomationOperations()` / skill core table. `/api/remote-mail*` is the API-Key automation surface for remote fetch.

## Architecture

### Process layout

- `cmd/server` — default `serve` path runs `serverapp.RunWithSignals()`; other args go to `internal/cli` (operator CLI). Release binary name in image: `jovemail`. Single Server per site (never multi-active Server); owns migrations, site maintenance/inspections, `remote_import`, and `runtime_events` bridge.
- `cmd/worker` — optional standalone worker (release binary `jovemail-worker` in image) consuming `WORKER_ROLES` subset of `inbound|refresh|review|export` when the matching `*_WORKER_MODE=external` (all default `local`). Runs **zero `AutoMigrate`** and enforces fail-closed readiness (schema version, confirmed `site_calendar`, `storage_identities` volume check, `worker_role_states` mode + `config_epoch` fencing, PostgreSQL required in prod unless `ALLOW_SQLITE_EXTERNAL_WORKER=true`, `SECRET_ENCRYPTION_KEY` for `refresh` only — never pass `SESSION_SECRET` / `INBOX_TOKEN_SECRET`).
- `cmd/openapi-snapshot` — prints OpenAPI JSON for the frontend codegen pipeline.
- `internal/serverapp` — wires config, DB migrate, mailstore, spool, SMTP, webhooks, email delivery, domain health jobs, HTTP router.
- `internal/http` — Gin `Handler` + `NewRouter`. Middleware: request ID, metrics, recovery, security headers, CORS, session load, optional API key, same-origin session write.
  - File split by plane/domain: `firstparty_*`, `remote_{org,reader,mail,refresh,share}_*`, `mailbox_*`, `domain_*`, `dns_*`, `auth_*`, etc. Keep first-party and remote helpers separate.
- `internal/smtp` + `internal/spool` — ingress durability and message materialization.
- `internal/mailstore` — on-disk EML/blob storage under `MAIL_STORAGE_ROOT` (default `storage/mail`).
- `internal/remotesync` — Gmail/Outlook sync, bulk refresh jobs (`RefreshCoordinator`), ownership checks, public error sanitization.
- `internal/apispec` — OpenAPI + markdown/skill docs generators.
- `internal/dnsprovider` — DNS provider credentials and change-sets (MX/DNS ops).
- `internal/secret` — AES-GCM seal/open for remote credentials and similar secrets.
- `internal/quota` — plan/override → effective-limit resolution (`Resolve`/`ResolveDimension`) and atomic `Consume`; handlers must not read `plans` / `user_quota_overrides` directly. Quota rejections return the structured 429 envelope via `failQuota` (`code=QUOTA_EXHAUSTED` + `quota{name,used,limit}` + `reset_at` + `upgrade`).
- `internal/billing` — payment providers (epay MD5 sign / manual), server-side `Quote` (amounts are int64 cents, `expected_cents` confirms the server quote), idempotent `FulfillOrder` with `credit_ledgers` unique-index posting. `/api/callbacks/payments/epay` is anonymous and must verify signature + amount before fulfillment. Billing secrets (`SystemBillingSettings.EpayKey`) are AES-GCM sealed and `json:"-"`.
- `internal/db` — GORM open (SQLite or Postgres) + `AutoMigrate` **and** versioned SQL under `internal/db/migrations/{sqlite,postgres}/` via `RunMigrations`.
- `internal/jobs` — background maintenance (audit/spool cleanup, billing order expiry + epay reconcile).
- `internal/models` — GORM models; remote fleet includes `RemoteRefreshJob` / `RemoteRefreshLog`; optional worker runtime adds `StorageIdentity` (`storage_identities`), `WorkerRoleState` (`worker_role_states`), `WorkerInstance` (`worker_instances`), and `RuntimeEvent` (`runtime_events`, DB-backed cross-process event outbox, zero Redis/MQ). `GET /api/admin/workers/status` is Root-only; non-Root admins and personal views never expose worker topology, counts, or hostnames.
- `internal/auth` — sessions (`jovemail_session` cookie), API keys (`key-jovemail-` prefix, hash-only storage), passkeys. Root is unique. Explicit administrative grants do not grant access to personal mail or carry over to personal keys. Key operations, resources, purchase consent and spending permissions are independent. Inventory access follows the assigned lease and generation.
- `internal/batchreview` — local domain mailbox tasks, bounded by server acceptance time. Task-specific keys only read `/api/batch-tasks/:id/results`. Preserve original and corrected results independently of message retention. Keep limited delivery evidence for coverage and replay checks.
- `internal/billing` reserves calls before dispatch. Settle once on successful completion or acceptance. Unresolved outcomes require reconciliation. External plan payments do not increase cash or call balances.
- `internal/events` — in-process hub for inbox/notification streams (`text/event-stream`).
- `internal/frontend` — optional embed (`embed_frontend` build tag) of `web/dist`; otherwise `FRONTEND_DIST`.

Release image build (see `Dockerfile`) compiles frontend then Go with `-tags embed_frontend`. Local verification should use `go build` / `npm run build`. Compose defaults to Postgres; local `.env` defaults to SQLite.

### First-party mail path

SMTP accept → spool durable write → `spool.Processor` parses → `mailstore` + DB `Message`/`Attachment` → optional webhook enqueue → console `/api/emails*` and inbox stream.

Delete/TTL: collect blob keys in-tx → delete dependents → **commit** → then physical blob delete. Orphan GC must pin Message/Attachment/**all** spool `raw_storage_key` refs.

### Remote mail path

`RemoteConnection` (family `gmail|outlook`) stores sealed credentials → sync/live-fetch via `remotesync` → messages tagged with `remote_connection_id` → management UI on Gmail/Outlook pages; automation poll via `/api/remote-mail*`.

- Management APIs under `/api/remote-connections*` **require** `family=gmail|outlook` (list/create/batch/refresh-jobs/stream/control). Wrong family + valid id → not_found (no cross-family leak).
- Batch/bulk max 50; over limit → 400 (no silent truncate). Outlook create/batch needs `client_id`.
- Bulk production sync: `POST /api/remote-connections/refresh-jobs` (concurrency default 20, max 50) + `.../stream` for progress. Refresh UI shares `RefreshJobsPanel`; TanStack keys and stream cache are family-scoped.

### Frontend

- Stack: React 19, Vite 8, TanStack Query, Zustand, Tailwind 4, framer-motion, lucide-react.
- Entry: `web/src/main.tsx` → `App.tsx` (hash/popstate routing for install/login/legal/shared/console).
- Console shell: `web/src/components/layout/`; pages in `web/src/pages/` and feature modules under `web/src/features/` (`admin`, `api-keys`, `webhooks`, `remote-mailbox`).
- Remote UI: `GmailMailboxesPage.tsx`, `OutlookMailboxesPage.tsx`, `features/remote-mailbox/`. Legacy `#/remote-connections` is handoff only.
- API client: `web/src/api.ts` (+ generated types). Dev proxy: `/api` → `:3000`.
- Shared public API contract (keep `tsc` green on clean HEAD): `Topbar.onReplayAutomationGuide?`, `InfoTip.label?`/`wide?`, `SelectDropdown.size?`, barrel export `HelpPanel`/`TitleWithHelp` from `components/shared`.
- UI grammar / tokens: root `DESIGN.md` and `web/src/styles/`. Prefer hairline dividers and inset workspace panels over nested cards. Capability-gate remote vs first-party actions.

### Brand / identity

Product brand is JoveMail. Session cookie `jovemail_session`; API key plaintext prefix `key-jovemail-`. Prefer JoveMail in new user-facing copy.

## Data / migrations

Dual track is required:

1. Versioned SQL under `internal/db/migrations/{sqlite,postgres}/` via `RunMigrations` (both dialects when dialect-specific).
2. GORM `AutoMigrate` model list in `internal/db/db.go` (after SQL).
3. Post-ensurers for partial indexes when pre-AutoMigrate SQL is unsafe (e.g. remote safety / `provider_message_key` **partial** unique only — never full-table unique on empty first-party keys).

Default SQLite path is `storage/jovemail.db`. Explicit `DATABASE_URL` skips default-path rename logic.

Local calendar day for stats and shared domain mailbox quota: day key and `startOfLocalDay` both use `time.Local` (do not build midnight with `t.Location()` after taking `t.Local().Date()`).

## Explicit non-goals / rejects

- No provider-side Gmail sendAs / MS proxyAddresses creation via API.
- No folding remote mail into first-party webhook/share as if it were MX mail.
- Do not commit secrets, build artifacts, or local-only workspace directories.

## Related notes

Project agent notes also live in root `AGENTS.md` (keep architecture in sync). Standalone worker deployment and rollback runbook: `docs/worker-deployment.md`.

## Verify before calling done

1. Relevant `go test` packages green
2. `go build ./cmd/server ./cmd/worker`
3. If routes/schemas changed: `cd web && npm run check:api` (or `gen:api` + intentional snapshot commit)
4. If UI changed: `cd web && npm run build` (and `npm test` when touching tested modules)
5. No secrets in responses, logs, OpenAPI examples, or fixtures
6. Remote error paths return public messages only; remote management calls carry `family`
