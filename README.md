<p align="center">
  <img src="web/public/brand-logo.svg" width="108" alt="JoveMail logo">
</p>

<h1 align="center">JoveMail</h1>

<p align="center">自托管邮件控制台，支持域名邮箱、高级邮箱和 API 自动化</p>

<p align="center">
  <a href="https://github.com/jiujiu532/JoveMail"><img src="https://img.shields.io/github/stars/jiujiu532/JoveMail?style=flat-square&logo=github" alt="GitHub stars"></a>
  <a href="VERSION"><img src="https://img.shields.io/badge/version-v1.1.0-2563eb?style=flat-square" alt="Version"></a>
  <a href="LICENSE"><img src="https://img.shields.io/badge/license-MIT-f97316?style=flat-square" alt="License"></a>
  <a href="https://go.dev/"><img src="https://img.shields.io/badge/Go-1.25-00ADD8?style=flat-square&logo=go" alt="Go"></a>
  <a href="https://react.dev/"><img src="https://img.shields.io/badge/React-19-61DAFB?style=flat-square&logo=react" alt="React"></a>
</p>

<p align="center">
  <strong>中文</strong> ·
  <a href="README.en.md">English</a> ·
  <a href="#快速开始">快速开始</a> ·
  <a href="#api-与文档">API 文档</a> ·
  <a href="https://github.com/jiujiu532/JoveMail/issues">Issues</a>
</p>

站长可分别开放**域名邮箱**和**高级邮箱**。站点开放的公共域名和个人私有域名都通过本站 MX 收信，统一在域名邮箱中查看。**外部邮箱**用于管理本人绑定的账号，关闭高级邮箱后仍可自绑。

| 控制台入口 | 在这里做什么 | 接口与权限 |
| --- | --- | --- |
| **域名邮箱** | 在本站接收 MX 邮件的域名下生成地址、查收来信 | 支持 Session 或 `X-API-Key`：单个生成用 `/api/generate-email`，批量或指定有效期用 `/api/domain-catalog/purchase`，查邮箱和邮件用 `/api/mailboxes*`、`/api/emails*` |
| **高级邮箱** | 「我的高级」读取自绑账号的邮件；「本站高级」租用 Outlook 并收信 | 目录和购买 `/api/advanced-catalog*` 仅限 Session；取信 `/api/remote-mail*` 支持 Session 或 `X-API-Key` |
| **外部邮箱**（管理） | 绑定和管理自己的 Gmail 或 Outlook，不列出本站租号 | `/api/remote-connections*` 仅限 Session |

用 `X-API-Key` 从高级邮箱取信时，密钥须绑定到已启用的用户。

**高级邮箱**使用独立的远程连接授权和分享规则。用户可以绑定自己的 Gmail 或 Outlook。站点仅提供 Outlook 租用，须已开售、有库存且个人额度足够。iCloud、QQ 等仅登记为预设，暂不支持绑定或租用。

---

## 核心功能

- **本地域收信**：SMTP 接入 → spool 耐久落盘 → 解析入库 → 控制台与 API 读取；支持保留期与 blob 安全删除顺序。
- **批量核对**支持从本站已建域名邮箱选箱或粘贴地址清单，先预览再开轮。精准模式需要本轮归属证据，快速模式检查本轮新信。证据不足时显示待人工核对或核对不完整。任务专用 Key 只能读取指定任务的 `GET /api/batch-tasks/{id}/results`。
- **保留期**按本站接收时间计算。自然截止后默认补核 120 秒（`BATCH_REVIEW_GRACE_SECONDS`），只处理截止前收到的邮件。实体邮箱投递记录保留 366 天以核对覆盖和重投，包含归属与消息标识、接收时间和去重指纹，不保留正文、验证码或附件。任务结论可单独删除。
- **建箱与计费**支持单只或批量。公共域和私有域共用持有、每日创建和单批上限。私有域免费，公共域可选仅套餐、仅余额或套餐优先后余额补差。免费抵扣按持久站点业务时区的自然月重置。货币余额、API 次数与外部付款订单分开记账。
- **API Key 自动化**按操作和资源授权。新建默认只允许列出个人域名邮箱、列信和读信。领取未读、下载、删除和购箱需另行授权，站内高级库存按单次租约授权。个人 Key 共用账号调用额度和 API 次数钱包。计次请求正常完成或成功受理计一次，空结果和批量同样计一次，未受理失败不扣次。
- **Gmail / Outlook 远程连接**：连接管理、批量刷新任务、实时取信、文件夹搜索；管理面强制 `family=gmail|outlook`。
- **清空邮件**时可用 `jovemail mail clear verify@example.com --mailbox-id 45 --yes` 锁定确认过的邮箱。请将 `45` 替换为实际邮箱编号，私域泛收使用 `0`。API Key 省略 `mailbox_id` 时按执行当时的地址操作。遇到 409 请刷新并重新确认。
- **存储用量**包含已接收但仍在排队的原信，入库时只计算一次。自绑同步遇到空间不足会保留已写入的副本，并返回 `complete=false`、`stopped_reason=storage_exhausted` 和实际导入数。将当前页最后一条的编号作为 `before_id` 可查询更早的刷新日志。
- **分享链接**：第一方邮箱与远程连接可分别分享（远程 `resource_type=remote_connection`），不与本地域 mailbox 语义混用。
- **Webhook 与通知**：入站后投递 webhook；控制台事件流使用 `text/event-stream`。
- **DNS / MX 运维**：域名健康检查与 DNS ChangeSet（默认禁止危险删除策略）。
- **站点业务时区**：安装时由站长确认并持久化为只读配置；日/月额度重置、统计与日历任务统一按站点业务时区归桶，不受宿主机或浏览器时区变化影响，界面显示与秒级筛选跟随浏览器本地时区。
- **双视角任务中心与快照导出**：个人工作台（`/app/tasks`）与管理后台（`/admin/tasks`）分视角汇聚刷新、批量核对、站点巡检与后台导出进度；通用导出（XLSX / CSV）在受理时按一致读视图冻结授权快照，下载前复核当前权限与过期时间。
- **人类可读 API 文档与 API 调试**：官网 `/docs` 与 `/api/docs.md` 统一承载完整 8 章任务场景与公开接口参考；个人工作台 `/app/api-debug` 提供独立的「API 调试」工作台（仅支持公开与 API Key 端点试调，不含 Session/管理接口，章节可直达官网 `/docs`）。公开 OpenAPI 与控制台内部双契约共同驱动前端类型生成，内部写请求通过 `X-Console-Contract` 握手头确保前后端同版配套。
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
  CONSOLE --> FP["域名邮箱：本站 MX 收信"]
  CONSOLE --> RM["高级邮箱：自绑与租用账号收信"]
  CONSOLE --> EXT["外部邮箱：管理自绑账号"]
  CONSOLE --> AUTO["API Key / Webhook / API 调试 / 文档"]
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

默认单机一体模式（`*_WORKER_MODE=local`）下，单个 `cmd/server` 进程即可完成全部入站、刷新、核对与导出执行。如需按职责拆出独立 Worker（`inbound` / `refresh` / `review` / `export`）或使用 `docker compose --profile worker up -d`，详见 [可选独立 Worker 与部署指南](docs/worker-deployment.md)：

```bash
# 示例：仅当在 Server 显式配置了对应 *_WORKER_MODE=external 后才需启动独立 Worker
WORKER_ROLES=inbound go run ./cmd/worker
```

### 3. 前端（开发）

```bash
cd web
npm install
npm run dev
# 默认代理 /api → http://localhost:3000
# 浏览器打开 Vite 地址（常见 http://127.0.0.1:5173）
```

### 4. 生产构建要点

从仓库根目录执行，沿用源码默认版本：

```bash
npm --prefix web run build
go build -o jovemail ./cmd/server
```

默认从 `web/dist` 加载前端。若要嵌入二进制，先将 `web/dist` 的内容复制到 `internal/frontend/dist`，再给 `go build` 加上 `-tags embed_frontend`，参见 `Dockerfile`。

- **构建版本**：Go 默认值来自 `internal/version/version.go`。`npm --prefix web run gen:api` 使用 `web/package.json` 中的前端包版本，同时填写公开 `openapi-snapshot.json` 与内部 `console-contract-snapshot.json` 的 `info.version`。在仓库根目录运行 `go test ./internal/version -count=1`，可检查根目录 `VERSION`、`web/package.json`、锁文件两处根版本及两份契约快照的 `info.version`（共 6 项）是否与 Go 默认版本一致。
- **发行信息**：顶部徽标对应根目录 `VERSION`，源码默认值不表示已发布版本。公开发行请以发布记录为准，运行实例可查 `GET /api/version`。需要指定构建版本时，可给 `go build` 加上 `-ldflags="-X jovemail/internal/version.Version=<版本号>"`，或在镜像构建时传入 `VERSION`、`COMMIT`、`BUILD_TIME`。

## 项目结构

| 路径 | 说明 |
| --- | --- |
| `cmd/server` | HTTP + 可选 all-in-one（含 spool 等） |
| `cmd/worker` | 可选独立 Worker（按 `WORKER_ROLES` 消费 `inbound`/`refresh`/`review`/`export`，默认单机一体无需启动） |
| `cmd/openapi-snapshot` | 输出公开 OpenAPI 与控制台内部契约 JSON（`--scope public\|internal`） |
| `internal/http` | Gin 路由与 handlers（第一方 / 远程分文件） |
| `internal/apispec` | OpenAPI + `/api/docs.md` 生成 |
| `internal/smtp` + `internal/spool` | 入站耐久与物化 |
| `internal/mailstore` | EML/附件落盘 |
| `internal/remotesync` | Gmail/Outlook 同步与刷新 |
| `internal/secret` | AES-GCM 密封 |
| `internal/db` + `internal/models` | 迁移双轨 + GORM 模型 |
| `web/` | Vite React 控制台（产品 UI） |
| `openapi-snapshot.json`、`console-contract-snapshot.json` | 公开与内部双契约快照（分别生成 `web/src/types/generated.ts` 与 `internal.generated.ts`） |

## API 与文档

| 入口 | 说明 |
| --- | --- |
| 官网 `/docs` | 完整 8 章任务场景与公开接口参考 |
| 个人工作台 `/app/api-debug`（API 调试） | 独立接口试调工作台，仅支持公开与 API Key 端点（不含 Session/管理接口），章节可直达官网 `/docs` |
| `GET /api/docs.md` | 与官网 `/docs` 同结构的 8 章 Markdown |
| `GET /api/openapi.json` | 公开 OpenAPI 文档 |
| `GET /api/skill.md` | Agent/技能向说明 |
| `GET /api/version` | 版本元数据与控制台契约握手标识 |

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
npm run gen:api      # 经 cmd/openapi-snapshot --scope public|internal 刷新双契约快照与类型（openapi-snapshot.json、console-contract-snapshot.json、src/types/generated.ts、src/types/internal.generated.ts）
npm run check:api    # 重新生成并校验上述四份产物与工作区完全一致
```

控制台内部写请求通过 `X-Console-Contract` 握手头确保前后端同版配套（错版或缺头返回 `409 CLIENT_VERSION_MISMATCH` 且零副作用）；公开 API Key 自动化调用不受该握手头限制。

## 配置与安全要点

- 生产关闭 `DEV_MODE`，并设置高强度 `SECRET_ENCRYPTION_KEY` / `SESSION_SECRET` / `INBOX_TOKEN_SECRET`。
- 切勿把真实 API Key、OAuth secret、refresh token 写进文档、日志或 Issue。
- 远程 provider 错误必须脱敏；批量接口上限 50，超限 400。
- 默认 SQLite 路径 `storage/jovemail.db`；若与历史默认库并存会 fail-closed，避免静默覆盖。

### 核对中断的 API 调用（运维）

先停止所有实例接收新请求，确认在途请求已排空。在使用站点配置的终端中运行 `jovemail call-review list --root-id ID --inactive-before RFC3339 --confirm-drained`，交互输入 Root 密码。截止时间须换成已确认的排空时刻。清单仅列出早于该时刻的预占编号、账号编号和创建时间。

查明业务结果后，使用相同的全局选项把 `list` 换为 `resolve`，追加 `--user-id ID --hold-id HOLD_ID --result accepted --evidence REF`。已受理用 `accepted` 结算，确定未受理用 `not-accepted` 释放。`REF` 填核对记录编号。结果未知时保留预占，不能仅凭超时释放。账号有余额、待核对调用或待履约订单时，请停用账号并保留核对依据。

### 忘记 Web 登录密码（运维）

登录密码的真相源是数据库 `users.password_hash`，**不是** `.env` 里的占位项。主机/数据库可访问时，用交互式 CLI 重置（强制 TTY，禁止 `--password` 进 argv / 管道）：

```bash
go run ./cmd/server reset-password --email admin@example.com
# 或已编译二进制：
# jovemail reset-password --id 1
```

成功后会：更新密码哈希、吊销该用户全部登录会话、写入审计（不含密码明文）。

## 开发与测试

```bash
go test ./internal/http ./internal/remotesync ./internal/models ./internal/apispec -count=1
go test ./internal/http -run TestOpenAPISpecMatchesRoutes -count=1
go build ./cmd/server ./cmd/worker

cd web
npm test
npm run build
```

CI（GitHub Actions，见 `.github/workflows/ci.yml`）在 `push` 到 `main`、`dev`、`feat/**`、`fix/**`、`refactor/**` 及 `pull_request` 到 `main`、`dev` 时触发（仅文档/脚本等 `paths-ignore` 路径变更时跳过），包含 5 个并行 Job：`Go test, race & build`、`Go lint (golangci-lint)`、`PostgreSQL 16 integration & race`（零跳过门禁）、`Web test & build`、`OpenAPI contract`（`check:api` 四文件双契约校验）。

## 许可证

[MIT](LICENSE)

English documentation: [README.en.md](README.en.md)
