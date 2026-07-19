<!-- TRELLIS:START -->
# Trellis Instructions

These instructions are for AI assistants working in this project.

This project is managed by Trellis. The working knowledge you need lives under `.trellis/`:

- `.trellis/workflow.md` — development phases, when to create tasks, skill routing
- `.trellis/spec/` — package- and layer-scoped coding guidelines (read before writing code in a given layer)
- `.trellis/workspace/` — per-developer journals and session traces
- `.trellis/tasks/` — active and archived tasks (PRDs, research, jsonl context)

If a Trellis command is available on your platform (e.g. `/trellis:finish-work`, `/trellis:continue`), prefer it over manual steps. Not every platform exposes every command.

If you're using Codex or another agent-capable tool, additional project-scoped helpers may live in:
- `.agents/skills/` — reusable Trellis skills
- `.codex/agents/` — optional custom subagents

Managed by Trellis. Edits outside this block are preserved; edits inside may be overwritten by a future `trellis update`.

<!-- TRELLIS:END -->

# JoveMail agent notes

Single Go module `jovemail` + Vite console in `web/`. Product is HloolMail-derived console (branded JoveMail) with **two mail planes that must not be mixed**.

## Architecture (miss this → wrong APIs)

| Plane | What | Auth | Routes |
| --- | --- | --- | --- |
| First-party | Local domain MX → spool → messages | Session and/or `X-API-Key` | `/api/emails*`, `/api/mailboxes*`, `/api/generate-email`, mailbox share |
| Remote | External Gmail/Outlook connections | Session for management; API Key for fetch helpers | `/api/remote-connections*`, `/api/remote-mail*` |

- Remote messages: `Message.remote_connection_id` set; **no** synthetic `Domain`/`Mailbox` for Gmail/Outlook.
- Do **not** route remote mail through `authorizeInbox` / first-party share-as-mailbox semantics.
- Plus-address resolve (`123+tag@outlook.com` → primary `123@outlook.com`) is intentional; aliases are **local query keys**, not provider-side alias creation.
- Secrets: encrypt with `SECRET_ENCRYPTION_KEY` (AES-GCM); never return `secret` / refresh tokens / cipher in JSON.

Key packages: `internal/http` (Gin), `internal/smtp`+`internal/spool` (ingress durability), `internal/remotesync`, `internal/apispec` (OpenAPI source of truth), `internal/dnsprovider`, `cmd/server`, `cmd/worker`.

UI: `web/src/pages/GmailMailboxesPage.tsx`, `OutlookMailboxesPage.tsx`, `web/src/features/remote-mailbox/`. Legacy `#/remote-connections` is handoff only.

## Commands

```bash
# Backend
go test ./internal/http ./internal/remotesync ./internal/models ./internal/apispec -count=1
go test ./internal/http -run TestOpenAPISpecMatchesRoutes -count=1
go build ./cmd/server ./cmd/worker

# Focused package
go test ./internal/remotesync -run TestName -count=1

# Frontend (from web/)
npm test
npm run build          # tsc --noEmit then vite build
npm run gen:api        # go run ./cmd/openapi-snapshot → openapi-snapshot.json → web/src/types/generated.ts
npm run check:api      # gen:api + fail if snapshot/types dirty
```

Windows local stack (needs `.env`):

- `start-api.bat` → `go run ./cmd/server` (sets `SECRET_ENCRYPTION_KEY` if missing; uses `.env`)
- `start-frontend.bat` → Vite `http://127.0.0.1:5173` (API must already run)
- `start-dev.bat` → both

Defaults from `.env.example`: HTTP `:3000`, SMTP `:2525`, SQLite `storage/hlool-mail.db`.

Lint: `golangci-lint` via `.golangci.yml` (v2). Prefer package-scoped `go test` before full `./...` when iterating.

## API / OpenAPI traps

- **Register every new stable route** in `internal/apispec/spec.go` or tests fail (`TestOpenAPISpecMatchesRoutes`). Prefer real ops over `allowUndocumentedAPIRoute` allowlist.
- After route/schema changes: `cd web && npm run gen:api` and commit `openapi-snapshot.json` + `web/src/types/generated.ts`.
- OpenAPI/docs strings must **not** contain the substring `SSE` (hard-fail in `internal/apispec/spec_test.go`). Say `text/event-stream` / `stream` instead.
- Do not put session-only remote management into `AutomationOperations()` / skill core table. `/api/remote-mail*` is the API-Key automation surface for remote fetch.
- Docs generators live in `internal/apispec/{markdown,skill,spec}.go`; brand strings may still say HLOOL in places—prefer JoveMail in new copy.

## Data / migrations

- Schema: GORM `AutoMigrate` in `internal/db/db.go` **plus** versioned SQL under `internal/db/migrations/{sqlite,postgres}/` via `RunMigrations`.
- New models → add to `AutoMigrate` list; remote fleet uses `RemoteRefreshJob` / `RemoteRefreshLog`.
- Production bulk sync: `POST /api/remote-connections/refresh-jobs` (concurrency default 20, max 50) + `.../stream` for progress.

## What not to do

- No password-driven Microsoft token extraction / auto-auth queues (security reject).
- No provider-side Gmail sendAs / MS proxyAddresses creation via API.
- No folding remote mail into first-party webhook/share as if it were MX mail (remote share uses `resource_type=remote_connection`).
- Do not treat `参考库/`, `legacy-first-slice/`, or gitignored `.trellis/` as deployable product code; references only.
- Global tooling policy for this workspace: do not install Docker or run local Docker builds for verification when alternatives exist.

## Spec pointers

- Before coding mail/spool/remote: `.trellis/spec/jovemail/` (if present locally; `.trellis/` is gitignored).
- Product UI grammar: root `DESIGN.md` (Hlool console tokens; remote modules under mail nav).

## Verify before calling done

1. Relevant `go test` packages green  
2. `go build ./cmd/server ./cmd/worker`  
3. If routes/schemas changed: `npm run check:api` (or `gen:api` + intentional snapshot commit)  
4. If UI changed: `cd web && npm run build`  
5. No secrets in responses, logs, OpenAPI examples, or fixtures  
