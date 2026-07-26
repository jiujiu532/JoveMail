<p align="center">
  <img src="web/public/brand-logo.svg" width="108" alt="JoveMail logo">
</p>

<h1 align="center">JoveMail</h1>

<p align="center">自托管一次性 / 运营邮件控制台：本地域 MX 收信 + Gmail/Outlook 远程号池，一套 Go API 与 Vite 控制台</p>

<p align="center">
  <a href="https://github.com/jiujiu532/JoveMail"><img src="https://img.shields.io/github/stars/jiujiu532/JoveMail?style=flat-square&logo=github" alt="GitHub stars"></a>
  <a href="VERSION"><img src="https://img.shields.io/badge/version-v1.0.0-2563eb?style=flat-square" alt="Version"></a>
  <a href="LICENSE"><img src="https://img.shields.io/badge/license-MIT-f97316?style=flat-square" alt="License"></a>
  <a href="https://go.dev/"><img src="https://img.shields.io/badge/Go-1.25-00ADD8?style=flat-square&logo=go" alt="Go"></a>
  <a href="https://react.dev/"><img src="https://img.shields.io/badge/React-19-61DAFB?style=flat-square&logo=react" alt="React"></a>
</p>

<p align="center">
  <a href="#快速开始">快速开始</a> ·
  <a href="#api-与文档">API 文档</a> ·
  <a href="#english">English</a> ·
  <a href="https://github.com/jiujiu532/JoveMail/issues">Issues</a>
</p>

JoveMail 是面向自动化与运营场景的邮件控制台：**第一方本地域**（SMTP/MX → 耐久 spool → 消息）与 **远程 Gmail/Outlook 连接** 是两条互不相通的平面，鉴权、分享与 API 路径分离，避免把外部邮箱当成本地 MX 邮箱硬塞进同一套模型。

| 平面 | 含义 | 鉴权 | 主要路径 |
| --- | --- | --- | --- |
| 第一方 | 本地域 MX 收信、生成邮箱、分享 | Session 和/或 `X-API-Key` | `/api/emails*`、`/api/mailboxes*`、`/api/generate-email` |
| 远程 | 外部 Gmail/Outlook 连接与取信 | 管理面 Session；取信可 API Key | `/api/remote-connections*`、`/api/remote-mail*` |

---

## 核心功能

- **本地域收信**：SMTP 接入 → spool 耐久落盘 → 解析入库 → 控制台与 API 读取；支持保留期与 blob 安全删除顺序。
- **邮箱生成与配额**：批量/单次生成测试邮箱，公开邮箱与 API Key 日额度按本地自然日重置。
- **API Key 自动化**：前缀 `key-jovemail-`，仅存 hash；适合轮询验证码、批量读信、远程取件（`/api/remote-mail*`）。
- **Gmail / Outlook 远程号池**：连接管理、批量刷新任务、实时取信、文件夹搜索；管理面强制 `family=gmail|outlook`。
- **分享链接**：第一方邮箱与远程连接可分别分享（远程 `resource_type=remote_connection`），不与本地域 mailbox 语义混用。
- **Webhook 与通知**：入站后投递 webhook；控制台事件流使用 `text/event-stream`。
- **DNS / MX 运维**：域名健康检查与 DNS ChangeSet（默认禁止危险删除策略）。
- **人类可读 API 文档**：`/api/docs.md` 与控制台「API 文档」页统一 8 章任务场景骨架；OpenAPI 驱动前端类型生成。
- **安全底线**：远程凭据 AES-GCM（`SECRET_ENCRYPTION_KEY`）；响应/日志/OpenAPI 示例不回传 secret、refresh token；远程错误走公开脱敏文案。

## 项目功能流程

所有流程图默认折叠，点击标题展开。

<details>
<summary><strong>01｜安装、登录与控制台</strong></summary>

```mermaid
flowchart LR
  INSTALL["安装向导 / 首启"] --> ENV[".env 与密钥"]
  ENV --> DB["SQLite 或 Postgres 迁移"]
  DB --> ADMIN["创建管理员 / 登录"]
  ADMIN --> SESSION["jovemail_session"]
  SESSION --> CONSOLE["控制台 shell"]
  CONSOLE --> FP["第一方：域名 / 邮箱 / 邮件"]
  CONSOLE --> RM["远程：Gmail / Outlook"]
  CONSOLE --> AUTO["API Key / Webhook / 文档"]
```

</details>

<details>
<summary><strong>02｜第一方收信与验证码轮询</strong></summary>

```mermaid
flowchart TB
  MX["外域 MX 指向本机"] --> SMTP["SMTP :2525 接受"]
  SMTP --> SPOOL["spool 耐久写入"]
  SPOOL --> PROC["Processor 解析"]
  PROC --> STORE["mailstore + Message"]
  STORE --> API["GET /api/emails 或 /api/emails/next"]
  KEY["X-API-Key"] --> API
  GEN["POST /api/generate-email"] --> BOX["测试邮箱地址"]
  BOX --> MX
  API --> CODE["提取验证码 / 正文"]
```

</details>

<details>
<summary><strong>03｜远程 Gmail / Outlook</strong></summary>

```mermaid
flowchart TB
  UI["控制台创建连接"] --> SEAL["凭据加密落库"]
  SEAL --> SYNC["remotesync 同步 / 刷新任务"]
  SYNC --> MSG["Message.remote_connection_id"]
  KEY["X-API-Key"] --> RMAIL["/api/remote-mail* 取信"]
  RMAIL --> MSG
  UI --> MGR["/api/remote-connections* 管理面"]
  MGR --> FAMILY["family=gmail|outlook 必填"]
```

</details>

<details>
<summary><strong>04｜分享与团队协作</strong></summary>

```mermaid
flowchart LR
  OWNER["所有者 Session"] --> SHARE["创建分享链接"]
  SHARE --> FP["第一方 mailbox token"]
  SHARE --> RC["远程 remote_connection"]
  FP --> GUEST["访客只读/约定能力"]
  RC --> GUEST
```

</details>

## 快速开始

### 环境要求

- Go **1.25+**
- Node.js **^20.19 或 >=22.12**
- 可选：Postgres（`docker-compose.yml` 提供编排参考；也可只用 SQLite）

### 1. 配置

```bash
cp .env.example .env
# 至少配置：
#   SESSION_SECRET / INBOX_TOKEN_SECRET
#   SECRET_ENCRYPTION_KEY（生产必填；开发可用本地占位）
#   PUBLIC_BASE_URL / MAIL_HOSTNAME / EXPECTED_MX
```

默认本地：HTTP `:3000`，SMTP `:2525`，SQLite `storage/jovemail.db`。

### 2. 后端

```bash
go run ./cmd/server
# 健康检查
curl -s http://127.0.0.1:3000/api/health
```

仅处理入站 spool 时可另起：

```bash
go run ./cmd/worker
```

### 3. 前端（开发）

```bash
cd web
npm install
npm run dev
# 默认代理 /api → http://localhost:3000
# 浏览器打开 Vite 地址（常见 http://127.0.0.1:5173）
```

### Windows 一键脚本

仓库根目录：

| 脚本 | 作用 |
| --- | --- |
| `start-api.bat` | `go run ./cmd/server`（缺省时设置本地 `SECRET_ENCRYPTION_KEY`） |
| `start-frontend.bat` | Vite `127.0.0.1:5173` |
| `start-dev.bat` | 新窗口起 API + 本窗口起前端 |

### 4. 生产构建要点

```bash
cd web && npm run build
go build -tags embed_frontend -ldflags="-X jovemail/internal/version.Version=1.0.0" -o jovemail ./cmd/server
```

镜像构建见根目录 `Dockerfile` / `docker-compose.yml`（发布镜像时注入 `VERSION`/`COMMIT`/`BUILD_TIME`）。

## 项目结构

| 路径 | 说明 |
| --- | --- |
| `cmd/server` | HTTP + 可选 all-in-one（含 spool 等） |
| `cmd/worker` | 入站 spool 处理器 |
| `cmd/openapi-snapshot` | 输出 OpenAPI JSON |
| `internal/http` | Gin 路由与 handlers（第一方 / 远程分文件） |
| `internal/apispec` | OpenAPI + `/api/docs.md` 生成 |
| `internal/smtp` + `internal/spool` | 入站耐久与物化 |
| `internal/mailstore` | EML/附件落盘 |
| `internal/remotesync` | Gmail/Outlook 同步与刷新 |
| `internal/secret` | AES-GCM 密封 |
| `internal/db` + `internal/models` | 迁移双轨 + GORM 模型 |
| `web/` | Vite React 控制台（产品 UI） |
| `openapi-snapshot.json` | OpenAPI 快照（前端 codegen 输入） |

> `参考库/`、`legacy-first-slice/` 仅为本地历史参考，**不在仓库跟踪范围**。

## API 与文档

| 入口 | 说明 |
| --- | --- |
| 控制台 → API 文档 | 8 章场景 + 试调（试调过滤 Session 专用端点） |
| `GET /api/docs.md` | 同结构 Markdown |
| `GET /api/openapi.json` | OpenAPI |
| `GET /api/skill.md` | Agent/技能向说明 |
| `GET /api/version` | 版本元数据 |

常用自动化：

```bash
# 生成邮箱（示例，字段以 OpenAPI 为准）
curl -s -X POST "$BASE/api/generate-email" \
  -H "X-API-Key: YOUR_KEY" \
  -H "Content-Type: application/json" \
  -d "{\"share\":false}"

# 轮询未读（会标记已读）
curl -s "$BASE/api/emails/next?email=user@your.domain" \
  -H "X-API-Key: YOUR_KEY"
```

**注意**：`GET /api/emails` 列表不自动已读；`/api/emails/next` 取下一封未读并标记已读。远程自动化取信用 `/api/remote-mail*`，不要把 Session 管理面 `/api/remote-connections*` 当成 Key 自动化核心。

前端类型生成：

```bash
cd web
npm run gen:api      # 刷新 openapi-snapshot.json + src/types/generated.ts
npm run check:api    # 生成后要求工作区干净
```

## 配置与安全要点

- 生产关闭 `DEV_MODE`，并设置高强度 `SECRET_ENCRYPTION_KEY` / `SESSION_SECRET` / `INBOX_TOKEN_SECRET`。
- 切勿把真实 API Key、OAuth secret、refresh token 写进文档、日志或 Issue。
- 远程 provider 错误必须脱敏；批量接口上限 50，超限 400。
- 默认 SQLite 路径 `storage/jovemail.db`；若与历史默认库并存会 fail-closed，避免静默覆盖。

## 开发与测试

```bash
go test ./internal/http ./internal/remotesync ./internal/models ./internal/apispec -count=1
go test ./internal/http -run TestOpenAPISpecMatchesRoutes -count=1
go build ./cmd/server ./cmd/worker

cd web
npm test
npm run build
```

---

## English

**JoveMail** is a self-hosted disposable / operations mail console: **first-party local MX mail** and **remote Gmail/Outlook connections** as two separate planes (do not mix models, auth, or share semantics).

### Features

- Local SMTP → durable spool → stored messages and console/API access
- Mailbox generation, retention, webhooks, share links
- API Key automation (`X-API-Key`, `key-jovemail-` prefix, hash-only storage)
- Gmail/Outlook remote pool: encrypted credentials, refresh jobs, `/api/remote-mail*` fetch
- Human docs: 8-chapter task scenarios on `/api/docs.md` and the console API page
- OpenAPI snapshot → TypeScript types for the Vite console

### Quick start

```bash
cp .env.example .env
# set SESSION_SECRET, INBOX_TOKEN_SECRET, SECRET_ENCRYPTION_KEY, PUBLIC_BASE_URL, MX fields

go run ./cmd/server
# http://127.0.0.1:3000/api/health

cd web && npm install && npm run dev
```

Windows helpers: `start-api.bat`, `start-frontend.bat`, `start-dev.bat`.

### Docs

| URL | Purpose |
| --- | --- |
| `/api/docs.md` | Markdown guide |
| `/api/openapi.json` | OpenAPI |
| `/api/version` | Version payload |

Default version for this release: **1.0.0**.

### Layout

Product code lives under `cmd/`, `internal/`, and `web/`. Reference trees (`参考库/`, `legacy-first-slice/`) are gitignored and not part of the public tree.

### License

[MIT](LICENSE)
