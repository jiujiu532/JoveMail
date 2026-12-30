<p align="center">
  <img src="web/public/brand-logo.svg" width="108" alt="JoveMail logo">
</p>

<h1 align="center">JoveMail</h1>

<p align="center">Self-hosted console for Domain Mail and Advanced Mail, with an API for automation</p>

<p align="center">
  <a href="https://github.com/jiujiu532/JoveMail"><img src="https://img.shields.io/github/stars/jiujiu532/JoveMail?style=flat-square&logo=github" alt="GitHub stars"></a>
  <a href="VERSION"><img src="https://img.shields.io/badge/version-v1.1.0-2563eb?style=flat-square" alt="Version"></a>
  <a href="LICENSE"><img src="https://img.shields.io/badge/license-MIT-f97316?style=flat-square" alt="License"></a>
  <a href="https://go.dev/"><img src="https://img.shields.io/badge/Go-1.25-00ADD8?style=flat-square&logo=go" alt="Go"></a>
  <a href="https://react.dev/"><img src="https://img.shields.io/badge/React-19-61DAFB?style=flat-square&logo=react" alt="React"></a>
</p>

<p align="center">
  <a href="README.md">中文</a> ·
  <strong>English</strong> ·
  <a href="#quick-start">Quick start</a> ·
  <a href="#api--docs">API &amp; docs</a> ·
  <a href="https://github.com/jiujiu532/JoveMail/issues">Issues</a>
</p>

Site administrators can enable **Domain Mail** and **Advanced Mail** independently. Mailboxes on public and private domains receive mail through this site’s MX records and appear under Domain Mail. **External Accounts** lets you link and manage your own accounts even when Advanced Mail is disabled.

| Console entry | What to do here | API and access |
| --- | --- | --- |
| **Domain Mail** | Generate addresses on a domain that routes MX mail to this instance and read incoming mail | Session or `X-API-Key`: use `/api/generate-email` for a single address, `/api/domain-catalog/purchase` for a batch or a custom lifetime, and `/api/mailboxes*` and `/api/emails*` to list mailboxes and read mail |
| **Advanced Mail** | Read linked accounts under **My advanced**. Rent Outlook accounts and read their mail under **Site advanced** | Session only for the catalog and purchase (`/api/advanced-catalog*`); session or `X-API-Key` for fetch (`/api/remote-mail*`) |
| **External Accounts** (management) | Link and manage your own Gmail or Outlook accounts. Site rentals are not listed here | Session only for `/api/remote-connections*` |

To fetch mail in Advanced Mail with `X-API-Key`, use a key that belongs to an active user.

**Advanced Mail** uses separate authorization and sharing rules for remote connections. You can link your own Gmail or Outlook account. Only Outlook is available for rent, subject to site sales settings, stock and personal quotas. Providers such as iCloud and QQ are presets only and currently support neither linking nor rentals.

---

## Features

- **Local receive path**: SMTP accept → durable spool write → parse → store → console/API read; retention and safe blob delete ordering.
- **Batch review** lets you select existing local domain mailboxes or paste a list and preview it before starting a round. Precise mode needs evidence linking mail to the expected event. Quick mode checks new arrivals in that round. Ambiguous or incomplete results are flagged. A task key can only read `GET /api/batch-tasks/{id}/results` for its assigned task.
- **Retention** starts at local server acceptance. A 120-second grace period (`BATCH_REVIEW_GRACE_SECONDS`) lets processing finish for mail received by the deadline. For 366 days, delivery evidence for local mailbox records retains ownership and message identifiers, acceptance time and a replay fingerprint. It excludes message bodies, codes and attachments. Task results can be deleted independently.
- **Mailbox limits and billing** share holding, daily creation and per-batch limits across public and private domains. Private domains are free. Public domains support plan only, wallet only, or plan first with the wallet covering the difference. Included credits reset each site calendar month (bound to the persisted site business timezone). Cash balances, API calls and external orders have separate accounting.
- **API keys** delegate operations and resources. The default allows listing personal domain mailboxes and listing and reading their messages. Claiming unread messages, downloads, deletion and purchases require separate grants. Rental access is tied to an individual lease. Keys share account call quotas and the API wallet. Each completed or accepted metered request costs one call, including empty results and batches. Rejected requests are free.
- **Gmail / Outlook connections**: connection management, bulk refresh jobs, live fetch, folder search; management APIs require `family=gmail|outlook`.
- **Clearing mail** with `jovemail mail clear verify@example.com --mailbox-id 45 --yes` targets the mailbox you confirmed. Replace `45` with its ID, or use `0` for private catch-all mail. Omitting `mailbox_id` with an API key targets the address at execution time. Refresh and confirm again after a 409 response.
- **Storage usage** includes accepted mail waiting in the spool. Each message counts once as it moves into the inbox. When storage fills up, personal sync keeps imported copies and returns `complete=false`, `stopped_reason=storage_exhausted` and the actual import count. To read older refresh logs, pass the last ID on the current page as `before_id`.
- **Share links**: first-party mailbox shares and remote shares (`resource_type=remote_connection`) are separate; do not reuse local mailbox share semantics for remote.
- **Webhooks & notifications**: webhook delivery after inbound; console event streams use `text/event-stream`.
- **DNS / MX ops**: domain health checks and DNS ChangeSets (dangerous deletes restricted by default).
- **Site business timezone**: confirmed once during installation and persisted as read-only; daily/monthly quota resets, stats, and calendar jobs follow the site business timezone regardless of host or browser timezone changes, while UI display and second-level range filters follow the browser timezone.
- **Dual-perspective task center & snapshot exports**: separate personal (`/app/tasks`) and admin (`/admin/tasks`) task centers aggregate refresh, batch review, site inspection, and background export jobs; general exports (XLSX / CSV) freeze an authorized consistent-read snapshot at acceptance and re-verify current permissions and expiry before download.
- **Human-readable API docs & API Debug**: public `/docs` and `/api/docs.md` share the full 8-chapter task-scenario guide and public API reference; the personal workspace `/app/api-debug` provides a standalone **API Debug** workbench for public and API-key endpoints only (excluding session/admin routes), with direct links back to `/docs` chapters. Public OpenAPI and console internal contracts drive frontend codegen, and internal write requests carry `X-Console-Contract` to keep frontend and server versions aligned.
- **Security baseline**: remote credentials sealed with AES-GCM (`SECRET_ENCRYPTION_KEY`); secrets and refresh tokens never appear in responses, logs, or OpenAPI examples; remote provider errors use public sanitized messages.

## Product flows

Diagrams are collapsed by default; expand a section to view.

<details>
<summary><strong>01｜Install, login, console</strong></summary>

```mermaid
flowchart LR
  INSTALL["Install wizard / first boot"] --> ENV[".env and secrets"]
  ENV --> DB["SQLite or Postgres migrate"]
  DB --> ADMIN["Create admin / login"]
  ADMIN --> SESSION["jovemail_session"]
  SESSION --> CONSOLE["Console shell"]
  CONSOLE --> FP["Domain Mail: local MX mail"]
  CONSOLE --> RM["Advanced Mail: linked and rented accounts"]
  CONSOLE --> EXT["External Accounts: manage linked accounts"]
  CONSOLE --> AUTO["API Key / Webhook / API Debug / docs"]
```

</details>

<details>
<summary><strong>02｜First-party receive and code polling</strong></summary>

```mermaid
flowchart TB
  MX["External MX points here"] --> SMTP["SMTP :2525 accept"]
  SMTP --> SPOOL["Durable spool write"]
  SPOOL --> PROC["Processor parse"]
  PROC --> STORE["mailstore + Message"]
  STORE --> API["GET /api/emails or /api/emails/next"]
  KEY["X-API-Key"] --> API
  GEN["POST /api/generate-email"] --> BOX["Test address"]
  BOX --> MX
  API --> CODE["Extract code / body"]
```

</details>

<details>
<summary><strong>03｜Remote Gmail / Outlook</strong></summary>

```mermaid
flowchart TB
  UI["Console create connection"] --> SEAL["Encrypt credentials"]
  SEAL --> SYNC["remotesync / refresh jobs"]
  SYNC --> MSG["Message.remote_connection_id"]
  KEY["X-API-Key"] --> RMAIL["/api/remote-mail* fetch"]
  RMAIL --> MSG
  UI --> MGR["/api/remote-connections* management"]
  MGR --> FAMILY["family=gmail|outlook required"]
```

</details>

<details>
<summary><strong>04｜Sharing and collaboration</strong></summary>

```mermaid
flowchart LR
  OWNER["Owner session"] --> SHARE["Create share link"]
  SHARE --> FP["First-party mailbox token"]
  SHARE --> RC["Remote remote_connection"]
  FP --> GUEST["Guest read-only / agreed capability"]
  RC --> GUEST
```

</details>

## Quick start

### Requirements

- Go **1.25+**
- Node.js **^20.19 or >=22.12**
- Optional: Postgres (`docker-compose.yml` is a reference layout; SQLite alone is fine)

### 1. Configure

```bash
cp .env.example .env
# At minimum set:
#   SESSION_SECRET / INBOX_TOKEN_SECRET
#   SECRET_ENCRYPTION_KEY (required in production; local placeholders OK in dev)
#   PUBLIC_BASE_URL / MAIL_HOSTNAME / EXPECTED_MX
```

Local defaults: HTTP `:3000`, SMTP `:2525`, SQLite `storage/jovemail.db`.

### 2. Backend

```bash
go run ./cmd/server
# health
curl -s http://127.0.0.1:3000/api/health
```

In the default single-node all-in-one mode (`*_WORKER_MODE=local`), `cmd/server` handles inbound, refresh, batch review, and export in-process with zero extra services. To split any of the four roles (`inbound` / `refresh` / `review` / `export`) into standalone workers or run `docker compose --profile worker up -d`, see [Worker Deployment Guide (中文)](docs/worker-deployment.md):

```bash
# Only needed after setting the matching *_WORKER_MODE=external on the single server
WORKER_ROLES=inbound go run ./cmd/worker
```

### 3. Frontend (dev)

```bash
cd web
npm install
npm run dev
# proxies /api → http://localhost:3000
# open the Vite URL (often http://127.0.0.1:5173)
```

### 4. Production build notes

Run from the repository root to use the source defaults:

```bash
npm --prefix web run build
go build -o jovemail ./cmd/server
```

The server loads `web/dist` by default. To embed the frontend, copy the contents of `web/dist` to `internal/frontend/dist` first, then add `-tags embed_frontend` to `go build` as shown in the `Dockerfile`.

- **Build versions**: Go defaults to the version in `internal/version/version.go`. `npm --prefix web run gen:api` writes the frontend package version from `web/package.json` into `info.version` for both `openapi-snapshot.json` and `console-contract-snapshot.json`. Run `go test ./internal/version -count=1` from the repository root to verify that root `VERSION`, `web/package.json`, both root fields in `web/package-lock.json`, and both contract snapshots (6 fields total) all match the Go default version.
- **Releases**: The badge above reflects the root `VERSION` file. Source defaults do not indicate a published release. Check the release history for published versions and `GET /api/version` for a running instance. To override a build version, add `-ldflags="-X jovemail/internal/version.Version=<version>"` to `go build` or pass `VERSION`, `COMMIT` and `BUILD_TIME` when building an image.

## Layout

| Path | Role |
| --- | --- |
| `cmd/server` | HTTP + optional all-in-one (including spool) |
| `cmd/worker` | Optional standalone worker (`inbound`/`refresh`/`review`/`export` via `WORKER_ROLES`; unused in default all-in-one mode) |
| `cmd/openapi-snapshot` | Emits public OpenAPI and console internal contract JSON (`--scope public\|internal`) |
| `internal/http` | Gin routes and handlers (first-party / remote split) |
| `internal/apispec` | OpenAPI + `/api/docs.md` generators |
| `internal/smtp` + `internal/spool` | Ingress durability and materialization |
| `internal/mailstore` | EML / attachment blobs on disk |
| `internal/remotesync` | Gmail/Outlook sync and refresh |
| `internal/secret` | AES-GCM seal/open |
| `internal/db` + `internal/models` | Dual-track migrations + GORM models |
| `web/` | Vite React console (product UI) |
| `openapi-snapshot.json`, `console-contract-snapshot.json` | Public & internal contract snapshots (inputs for `web/src/types/generated.ts` and `internal.generated.ts`) |

## API & docs

| Entry | Purpose |
| --- | --- |
| Public `/docs` | Full 8-chapter task scenarios and public API reference |
| Workspace `/app/api-debug` (**API Debug**) | Standalone try-it workbench for public and API-key endpoints only (no session/admin routes), with direct links to `/docs` chapters |
| `GET /api/docs.md` | Same 8-chapter structure as Markdown |
| `GET /api/openapi.json` | Public OpenAPI document |
| `GET /api/skill.md` | Agent / skill-oriented notes |
| `GET /api/version` | Version metadata and console contract handshake identifier |

Common automation:

```bash
# Generate a mailbox (fields per OpenAPI)
curl -s -X POST "$BASE/api/generate-email" \
  -H "X-API-Key: YOUR_KEY" \
  -H "Content-Type: application/json" \
  -d "{\"share\":false}"

# Poll next unread (marks read)
curl -s "$BASE/api/emails/next?email=user@your.domain" \
  -H "X-API-Key: YOUR_KEY"
```

**Notes**: `GET /api/emails` lists without auto-marking read; `/api/emails/next` returns the next unread and marks it read. Remote automation fetch uses `/api/remote-mail*`. Do **not** treat the session management surface `/api/remote-connections*` as the API-Key automation core.

Frontend type generation:

```bash
cd web
npm run gen:api      # invokes cmd/openapi-snapshot --scope public|internal to refresh openapi-snapshot.json, console-contract-snapshot.json, src/types/generated.ts, and src/types/internal.generated.ts
npm run check:api    # regenerate and require all 4 contract/type artifacts to match git HEAD
```

Console internal write requests send the `X-Console-Contract` handshake header so frontend and server versions stay aligned (missing or mismatched versions return `409 CLIENT_VERSION_MISMATCH` with zero side effects); public API-key automation calls do not require this header.

## Configuration & security

- Disable `DEV_MODE` in production; use strong `SECRET_ENCRYPTION_KEY` / `SESSION_SECRET` / `INBOX_TOKEN_SECRET`.
- Never put real API keys, OAuth secrets, or refresh tokens into docs, logs, or issues.
- Remote provider errors must be sanitized; batch endpoints cap at 50 items (over limit → 400).
- Default SQLite path is `storage/jovemail.db`; co-existence with a legacy default DB path fails closed to avoid silent overwrite.

### Review interrupted API calls (ops)

Stop accepting new requests on every instance and verify that all requests have drained. In a terminal with the site configuration, run `jovemail call-review list --root-id ID --inactive-before RFC3339 --confirm-drained` and enter the Root password at the prompt. Replace `RFC3339` with the verified drain time. The list shows only the hold ID, account ID and creation time of earlier holds.

After verifying the outcome, replace `list` with `resolve`, keep the same options and add `--user-id ID --hold-id HOLD_ID --result accepted --evidence REF`. Use `accepted` to settle or `not-accepted` to release a confirmed rejection. Supply the review record ID as `REF`. Keep unknown outcomes pending, even after a timeout. Disable accounts with wallet balances, pending calls or open orders to preserve their records.

### Forgot Web login password (ops)

The source of truth for the login password is the database column `users.password_hash`, **not** placeholder values in `.env`. When you have host/DB access, reset it with the interactive CLI (TTY required; no `--password` on argv / pipes):

```bash
go run ./cmd/server reset-password --email admin@example.com
# or with a built binary:
# jovemail reset-password --id 1
```

On success the command updates the password hash, revokes every login session for that user, and writes an audit row (never including the plaintext password).

## Development & tests

```bash
go test ./internal/http ./internal/remotesync ./internal/models ./internal/apispec -count=1
go test ./internal/http -run TestOpenAPISpecMatchesRoutes -count=1
go build ./cmd/server ./cmd/worker

cd web
npm test
npm run build
```

CI (GitHub Actions, `.github/workflows/ci.yml`) triggers on `push` to `main`, `dev`, `feat/**`, `fix/**`, and `refactor/**`, and on `pull_request` to `main` and `dev` (skipping docs/script-only paths in `paths-ignore`). It runs 5 parallel jobs: `Go test, race & build`, `Go lint (golangci-lint)`, `PostgreSQL 16 integration & race` (zero-skip gate), `Web test & build`, and `OpenAPI contract` (`check:api` across all 4 contract/type artifacts).

## License

[MIT](LICENSE)

中文文档：[README.md](README.md)
