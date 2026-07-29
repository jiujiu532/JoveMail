<p align="center">
  <img src="web/public/brand-logo.svg" width="108" alt="JoveMail logo">
</p>

<h1 align="center">JoveMail</h1>

<p align="center">Self-hosted disposable / operations mail console: local MX inbox + Gmail/Outlook remote pool, one Go API and Vite console</p>

<p align="center">
  <a href="https://github.com/jiujiu532/JoveMail"><img src="https://img.shields.io/github/stars/jiujiu532/JoveMail?style=flat-square&logo=github" alt="GitHub stars"></a>
  <a href="VERSION"><img src="https://img.shields.io/badge/version-v1.0.0-2563eb?style=flat-square" alt="Version"></a>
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

JoveMail is a mail console for automation and operations. **First-party local domains** (SMTP/MX → durable spool → messages) and **remote Gmail/Outlook connections** are two isolated planes. Auth, sharing, and API routes stay separate so external mailboxes are never forced into the local MX mailbox model.

| Plane | Meaning | Auth | Primary routes |
| --- | --- | --- | --- |
| First-party | Local MX receive, generate mailboxes, share | Session and/or `X-API-Key` | `/api/emails*`, `/api/mailboxes*`, `/api/generate-email` |
| Remote | External Gmail/Outlook connections and fetch | Session for management; API Key for fetch | `/api/remote-connections*`, `/api/remote-mail*` |

---

## Features

- **Local receive path**: SMTP accept → durable spool write → parse → store → console/API read; retention and safe blob delete ordering.
- **Mailbox generation & quotas**: single/batch test addresses; public-mailbox and API Key daily limits reset on the local calendar day.
- **API Key automation**: prefix `key-jovemail-`, hash-only storage; code polling, bulk read, remote fetch via `/api/remote-mail*`.
- **Gmail / Outlook remote pool**: connection management, bulk refresh jobs, live fetch, folder search; management APIs require `family=gmail|outlook`.
- **Share links**: first-party mailbox shares and remote shares (`resource_type=remote_connection`) are separate; do not reuse local mailbox share semantics for remote.
- **Webhooks & notifications**: webhook delivery after inbound; console event streams use `text/event-stream`.
- **DNS / MX ops**: domain health checks and DNS ChangeSets (dangerous deletes restricted by default).
- **Human-readable API docs**: `/api/docs.md` and the console API page share an 8-chapter task-scenario skeleton; OpenAPI drives frontend codegen.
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
  CONSOLE --> FP["First-party: domains / mailboxes / mail"]
  CONSOLE --> RM["Remote: Gmail / Outlook"]
  CONSOLE --> AUTO["API Key / Webhook / docs"]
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

Inbound spool only (optional separate process):

```bash
go run ./cmd/worker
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

```bash
cd web && npm run build
go build -tags embed_frontend -ldflags="-X jovemail/internal/version.Version=1.0.0" -o jovemail ./cmd/server
```

See root `Dockerfile` / `docker-compose.yml` for image builds (inject `VERSION` / `COMMIT` / `BUILD_TIME` at release time).

## Layout

| Path | Role |
| --- | --- |
| `cmd/server` | HTTP + optional all-in-one (including spool) |
| `cmd/worker` | Inbound spool processor |
| `cmd/openapi-snapshot` | Emits OpenAPI JSON |
| `internal/http` | Gin routes and handlers (first-party / remote split) |
| `internal/apispec` | OpenAPI + `/api/docs.md` generators |
| `internal/smtp` + `internal/spool` | Ingress durability and materialization |
| `internal/mailstore` | EML / attachment blobs on disk |
| `internal/remotesync` | Gmail/Outlook sync and refresh |
| `internal/secret` | AES-GCM seal/open |
| `internal/db` + `internal/models` | Dual-track migrations + GORM models |
| `web/` | Vite React console (product UI) |
| `openapi-snapshot.json` | OpenAPI snapshot (frontend codegen input) |

> `参考库/` and `legacy-first-slice/` are local historical references only and are **not** tracked in this repository.

## API & docs

| Entry | Purpose |
| --- | --- |
| Console → API Docs | 8-chapter scenarios + try-it (session-only endpoints filtered) |
| `GET /api/docs.md` | Same structure as Markdown |
| `GET /api/openapi.json` | OpenAPI |
| `GET /api/skill.md` | Agent / skill-oriented notes |
| `GET /api/version` | Version metadata |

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
npm run gen:api      # refresh openapi-snapshot.json + src/types/generated.ts
npm run check:api    # regenerate and require a clean git tree
```

## Configuration & security

- Disable `DEV_MODE` in production; use strong `SECRET_ENCRYPTION_KEY` / `SESSION_SECRET` / `INBOX_TOKEN_SECRET`.
- Never put real API keys, OAuth secrets, or refresh tokens into docs, logs, or issues.
- Remote provider errors must be sanitized; batch endpoints cap at 50 items (over limit → 400).
- Default SQLite path is `storage/jovemail.db`; co-existence with a legacy default DB path fails closed to avoid silent overwrite.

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

CI (GitHub Actions) on push/PR to `main` runs: Go test & build, web test & build, and OpenAPI contract check (`check:api`).

## License

[MIT](LICENSE)

中文文档：[README.md](README.md)
