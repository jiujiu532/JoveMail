# JoveMail agent notes

Single Go module `jovemail` (Go 1.25) + Vite console in `web/`. **Two mail planes must not be mixed.** Product UI is `web/` only.

## Architecture (miss this → wrong APIs)

| Plane | What | Auth | Routes |
| --- | --- | --- | --- |
| First-party | Local domain MX → spool → messages | Session and/or `X-API-Key` | `/api/emails*`, `/api/mailboxes*`, `/api/generate-email`, mailbox share |
| Remote | External Gmail/Outlook connections | Session for management; API Key for fetch helpers | `/api/remote-connections*`, `/api/remote-mail*` |

- Remote messages: `Message.remote_connection_id` set; **no** synthetic `Domain`/`Mailbox` for Gmail/Outlook.
- Do **not** route remote mail through `authorizeInbox` / first-party share-as-mailbox semantics.
- Plus-address resolve (`123+tag@outlook.com` → primary `123@outlook.com`) is intentional; aliases are **local query keys**, not provider-side alias creation.
- Secrets: encrypt with `SECRET_ENCRYPTION_KEY` (AES-GCM); never return `secret` / refresh tokens / cipher in JSON.
- Remote provider failures: `remotesync.PublicErrorMessage` / `ClassifyRemoteError` only — never `err.Error()` on live list / LastError / refresh logs.
- Management remote APIs require `family=gmail|outlook`; batch/bulk max 50 → 400 if exceeded.
- Identity uses `jovemail_session` and hash-only `key-jovemail-` keys. Root is unique. Administrators get explicit grants. Neither role grants access to personal mail. Inventory access requires the inventory grant or Root.
- `internal/batchreview` checks confirmed first-party mailbox IDs against the original server acceptance window. Preserve initial results and corrections independently of mail retention. Only a task-specific key can read `/api/batch-tasks/:id/results` via automation.
- Key operations, resource scopes, wallet permissions and purchase consent are independent. Recheck current ownership. Rental access uses the particular assignment and generation, including when the same user rents the address again.
- `internal/billing` reserves metered requests before dispatch. Complete or release each reservation once. Keep unresolved outcomes for reconciliation. Cash and call balances exclude external plan payments. Validate `expected_cents` against the server quote and bind each checkout request ID to one payment channel.
- Optional standalone workers (`T17`): single Server only (never multi-active Server); 4 splittable roles (`inbound`, `refresh`, `review`, `export`) configured via `*_WORKER_MODE=local|external` (all default `local`; `remote_import` stays in-process and site inspections/maintenance/migrations stay on the single Server). `cmd/worker` runs zero `AutoMigrate`, enforces fail-closed readiness (schema version, `site_calendar`, `storage_identities`, role `config_epoch`, `SECRET_ENCRYPTION_KEY` for `refresh` only — never pass `SESSION_SECRET`/`INBOX_TOKEN_SECRET`), and coordinates via DB tables `storage_identities`, `worker_role_states`, `worker_instances`, and `runtime_events` (no Redis/MQ). `GET /api/admin/workers/status` is Root-only; never expose worker topology/counts/hostnames to non-Root admins or personal views.

Key packages: `internal/http` (Gin + declarative `route_registry.go`; handlers split `firstparty_*` / `remote_*` / …), `internal/smtp`+`internal/spool`, `internal/remotesync`, `internal/apispec` (public OpenAPI + console internal contract + docs), `internal/dnsprovider`, `internal/db`, `internal/localday` (immutable `Calendar` + embedded `time/tzdata`), `internal/sitecal` (persisted `site_calendar` + cross-dialect UTC timestamp helpers), `internal/quota` (plan quota Resolve/Consume — single enforcement source, structured 429 via `failQuota`), `internal/billing` (orders/payment; server-side cents pricing, idempotent fulfillment, epay key AES-GCM `json:"-"`), `internal/exportkit` (typed snapshot chunks + CSV/XLSX encoders), `internal/exportstore` (isolated private export snapshot/artifact store), `internal/workerapp` (standalone worker runtime + fail-closed readiness), `cmd/server`, `cmd/worker`.

UI: TanStack Router file-based routing (`web/src/routes/**` → `web/src/routeTree.gen.ts` → `web/src/router.tsx`) across `/`, `/app/*`, and `/admin/*`, with one-way legacy hash compatibility in `web/src/lib/legacyRouteAdapter.ts`. Remote UI: `web/src/pages/ExternalAccountsPage.tsx` (`/app/external-accounts`), `web/src/pages/AdvancedMailboxesPage.tsx` (`/app/advanced-mailboxes`), and `web/src/features/remote-mailbox/`. Shared contract for clean `tsc`: `Topbar.onReplayAutomationGuide?`, `InfoTip.label?`/`wide?`, `SelectDropdown.size?`, export `TitleWithHelp`.

## Commands

```bash
# Backend
go test ./internal/http ./internal/remotesync ./internal/models ./internal/apispec -count=1
go test ./internal/http -run TestOpenAPISpecMatchesRoutes -count=1
go test ./internal/db -run TestName -count=1
go build ./cmd/server ./cmd/worker

# Focused package
go test ./internal/remotesync -run TestName -count=1

# Frontend (from web/)
npm test
npm run build          # tsc --noEmit then vite build
npm run gen:api        # openapi-snapshot.json + console-contract-snapshot.json → web/src/types/{generated,internal.generated}.ts
npm run check:api      # gen:api + fail if any of the 4 snapshot/type files are dirty
```

Local stack (needs root `.env` from `.env.example`):

```bash
go run ./cmd/server
# http://127.0.0.1:3000/api/health

cd web && npm install && npm run dev
# Vite proxies /api → :3000
```

Defaults: HTTP `:3000`, SMTP `:2525`, SQLite `storage/jovemail.db`.

Lint: `golangci-lint` via `.golangci.yml` (v2). Prefer package-scoped `go test` before full `./...` when iterating.

## API / OpenAPI traps

- **Register every new stable route** in `internal/http/route_registry.go` (declarative surface/auth/permission/contract registry) and `internal/apispec` (`spec.go` for public / `internal_contract.go` for console internal) or tests fail (`TestOpenAPISpecMatchesRoutes`). Prefer real ops over `allowUndocumentedAPIRoute` allowlist.
- After route/schema changes: `cd web && npm run gen:api` invokes `cmd/openapi-snapshot --scope public|internal` and updates all 4 artifacts (`openapi-snapshot.json`, `console-contract-snapshot.json`, `web/src/types/generated.ts`, `web/src/types/internal.generated.ts`); commit them together and never hand-edit generated `.ts` files.
- Console internal/session writes enforce the `X-Console-Contract` handshake header and return `409 CLIENT_VERSION_MISMATCH` (zero side effects) when missing or mismatched; public API-Key automation and anonymous/callback routes are exempt.
- OpenAPI/docs strings must **not** contain the substring `SSE` (hard-fail in `internal/apispec/spec_test.go`). Say `text/event-stream` / `stream` instead.
- Do not put session-only remote management into `AutomationOperations()` / skill core table. `/api/remote-mail*` is the API-Key automation surface for remote fetch.
- Docs generators live in `internal/apispec/{markdown,skill,spec}.go`; prefer JoveMail in new user-facing copy.

## Data / migrations

- Dual track: versioned SQL under `internal/db/migrations/{sqlite,postgres}/` via `RunMigrations` **plus** GORM `AutoMigrate` in `internal/db/db.go`.
- New models → add to `AutoMigrate` list; remote fleet uses `RemoteRefreshJob` / `RemoteRefreshLog`.
- Partial unique on remote `provider_message_key` via ensurer — never full-table unique.
- Default SQLite `storage/jovemail.db`. Explicit `DATABASE_URL` skips any default-path rename logic.
- Site business calendar (`T08`): production day/month buckets, quota resets, stats, and calendar jobs must use the persisted `site_calendar` (`internal/localday.Calendar` with embedded `time/tzdata`, fail-closed; never fall back to `time.Local` or UTC). UI display and second-level range filters follow the browser timezone and send RFC3339 absolute instants.
- Production bulk sync: `POST /api/remote-connections/refresh-jobs` (concurrency default 20, max 50) + `.../stream` for progress.

## What not to do

- No provider-side Gmail sendAs / MS proxyAddresses creation via API.
- No folding remote mail into first-party webhook/share as if it were MX mail (remote share uses `resource_type=remote_connection`).
- Do not commit secrets, local AI/workspace dirs, or non-product reference trees.

## Related docs

- Product UI grammar: root `DESIGN.md` and `web/src/styles/`.
- Worker split/rollback deployment runbook: `docs/worker-deployment.md`.
- Longer agent guide: root `CLAUDE.md` (keep architecture notes in sync).

## Verify before calling done

1. Relevant `go test` packages green
2. `go build ./cmd/server ./cmd/worker`
3. If routes/schemas changed: `cd web && npm run check:api` (or `gen:api` + intentional commit of all 4 snapshot/type artifacts)
4. If UI changed: `cd web && npm run build` (and `npm test` when touching tested modules)
5. No secrets in responses, logs, OpenAPI examples, or fixtures
6. Remote error paths return public messages only; remote management calls carry `family`
