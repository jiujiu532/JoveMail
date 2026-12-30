# 可选独立 Worker 与部署指南

本文档说明 JoveMail 如何从默认的**单机一体部署**按需拆出独立 `jovemail-worker` 进程，以及离线排队、就绪门禁、跨机共享存储和**拆分回退一体**的标准运维流程。

---

## 1. 架构原则

1. **单站单 Server（严禁多活 Server）**
   - 每个 JoveMail 站点有且仅有一个 `jovemail`（`cmd/server`）进程负责 HTTP/API、SMTP 接入、任务受理、数据库迁移（`RunMigrations` + `AutoMigrate`）、站点业务时区与配置维护、定时巡检/清理调度、启动恢复与跨进程事件桥接（`runtime_events` → 本地 `text/event-stream` Hub）。
   - 切勿并行启动两个 `jovemail` Server 连向同一数据库。需要扩展后台吞吐时，请按职责拆出无状态/可水平扩展的独立 `jovemail-worker`（`cmd/worker`）。
2. **默认单机 SQLite + 本地存储一体即用**
   - 4 类可拆执行职责默认全部为 `local`（`INBOUND_WORKER_MODE=local`、`REFRESH_WORKER_MODE=local`、`REVIEW_WORKER_MODE=local`、`EXPORT_WORKER_MODE=local`）。
   - 单机只需运行单个 `jovemail` 进程即可完成全部业务，零额外进程、零配置破坏；默认 `docker compose up -d` 亦不会启动任何独立 Worker 容器。
3. **零 Redis / MQ 依赖**
   - 所有任务队列、角色模式与代次围栏、节点心跳、私有卷身份核验及跨进程增量通知均依托共享数据库完成：
     - `storage_identities`：唯一 Server 登记的私有存储卷身份（`mail` / `export`）；
     - `worker_role_states`：4 类职责的运行模式（`local|external`）、配置代次（`config_epoch`）与扫描型职责选主租约（`lease_holder` / `lease_fence` / `lease_expires_at`）；
     - `worker_instances`：独立 Worker 实例的职责、应用版本、Schema 版本与心跳（仅 Root 站长可见）；
     - `runtime_events`：基于数据库的轻量跨进程事件发件箱，由唯一 Server 轮询并桥接至控制台 `text/event-stream`（严禁写入邮件正文、凭据、密钥或内部存储路径）。
4. **数据库边界**
   - **生产环境跨机拆分**：必须使用 **PostgreSQL** 与共享私有存储卷。严禁通过 NFS/SMB 跨主机共享 SQLite 数据库文件。
   - **单机本地验证 SQLite 拆分**：默认被生产策略拒绝（fail-closed）；仅当确认 Server 与 Worker 位于同一宿主机且访问同一本地 SQLite 文件时，才可显式设置 `ALLOW_SQLITE_EXTERNAL_WORKER=true`（或 `DEV_MODE=true`）。

---

## 2. 4 类可拆职责与最小依赖矩阵

独立 Worker 遵循**最小权限原则**：按 `WORKER_ROLES` 仅授予所需存储目录与解密能力，**严禁向任何 Worker 进程透传 `SESSION_SECRET`、`INBOX_TOKEN_SECRET` 或 Server 的 `CONFIG_ENV_PATH` 文件**。

| 职责 (`WORKER_ROLES`) | Server 开关环境变量 | 共享数据库 | 站点业务时区 (`site_calendar`) | `MAIL_STORAGE_ROOT` | `EXPORT_STORAGE_ROOT` | `SECRET_ENCRYPTION_KEY` | 说明与额外参数 |
| --- | --- | --- | --- | --- | --- | --- | --- |
| `inbound`（入站邮件物化） | `INBOUND_WORKER_MODE=external` | 必需 | 必需 | **必需**（校验 `mail` 卷身份） | 不需要 | 不需要 | 消费 SMTP 落盘的 spool 队列并入库/投递 Webhook；建议与 Server 对齐 `MAX_MESSAGE_BYTES`、`MAX_ATTACHMENT_BYTES`、`MESSAGE_RETENTION_HOURS`、`WEBHOOKS_ENABLED`。 |
| `refresh`（外部邮箱批量刷新） | `REFRESH_WORKER_MODE=external` | 必需 | 必需 | 不需要 | 不需要 | **必需**（生产必填） | 拉取 Gmail / Outlook 自绑连接并落库；仅此类节点需要解密远程凭据，建议单独部署以隔离 `SECRET_ENCRYPTION_KEY`。 |
| `review`（批量收件核对） | `REVIEW_WORKER_MODE=external` | 必需 | 必需 | 不需要 | 不需要 | 不需要 | 扫描活跃核对轮次并收轮；支持多副本高可用，通过 `worker_role_states` 角色级选主租约防重复全表扫描。若调整过 `BATCH_REVIEW_GRACE_SECONDS`，`app` 与 `review` Worker 应保持一致。 |
| `export`（后台快照导出生成） | `EXPORT_WORKER_MODE=external` | 必需 | 不需要 | 不需要 | **必需**（校验 `export` 卷身份） | 不需要 | 仅读取 Server 受理时冻结的私有快照并编码成品（`.xlsx` / `.csv`）；绝不要求任何厂商凭据或会话密钥。 |

> 路径隔离约束：`MAIL_STORAGE_ROOT` 与 `EXPORT_STORAGE_ROOT` 严禁互相重叠或嵌套，且均不得与 `FRONTEND_DIST` 重叠。

### 明确不外置的职责

以下能力**始终保留在唯一 Server 进程内**，不拆入 `cmd/worker`：

- **`remote_import`（外部邮箱批量导入）**：待导入凭据仅保留在受理 Server 内存中，不写入数据库也不落盘；进程中断后不会自动续跑，用户重新提交原文件时已创建项自动去重跳过。
- **维护、巡检与迁移调度**：站点域名健康巡检（`domain_check`）、数据库版本迁移（`RunMigrations` + `AutoMigrate`）、过期消息/spool/审计日志/导出文件清理、账单订单到期与对账、以及 `runtime_events` 跨进程事件桥接，均由唯一 Server 单主运行。

---

## 3. 部署模式与启动示例

### 模式 A：单机一体（默认，零额外进程）

默认配置下 4 类 `*_WORKER_MODE` 均为 `local`，适用于绝大多数单机与中小规模站点：

```bash
# 二进制 + SQLite 默认一体启动
cp .env.example .env
# 编辑 .env 填写 SECRET_ENCRYPTION_KEY / SESSION_SECRET / INBOX_TOKEN_SECRET / 域名信息
./jovemail
```

或使用 Docker Compose 默认一体启动（仅启动 `app` + `postgres`，不启动 `worker`）：

```bash
cp .env.compose.example .env
# 编辑 .env 填写 POSTGRES_PASSWORD / SECRET_ENCRYPTION_KEY / PUBLIC_BASE_URL 等
docker compose up -d
```

### 模式 B：Docker Compose 可选独立 Worker（`--profile worker`）

容器镜像内同时包含 `/usr/local/bin/jovemail` 与 `/usr/local/bin/jovemail-worker`，默认入口仍为 `jovemail`。

1. 编辑宿主机 `.env`，将需要拆出的职责改为 `external`，并设置 `WORKER_ROLES`：

   ```dotenv
   # 示例：将入站、核对、导出拆给独立 worker 容器，刷新保留在 app 内（无需向 worker 注入 SECRET_ENCRYPTION_KEY）
   INBOUND_WORKER_MODE=external
   REVIEW_WORKER_MODE=external
   EXPORT_WORKER_MODE=external
   REFRESH_WORKER_MODE=local

   WORKER_ROLES=inbound,review,export
   # 仅当 WORKER_ROLES 包含 refresh 时，才取消下方留空并填写与 Server 相同的密钥：
   WORKER_SECRET_ENCRYPTION_KEY=
   ```

2. 先更新 Server 配置，再启用 `worker` profile：

   ```bash
   docker compose --profile worker up -d
   ```

3. 如需横向扩展不含 `refresh` 的无状态 Worker 副本，可在不重复启动 `app` 的前提下调整副本数：

   ```bash
   docker compose --profile worker up -d --scale worker=2 --no-deps worker
   ```

   > **多副本 `WORKER_ID` 警告**：横向扩展多副本时，`.env` 中的 `WORKER_ID` **必须留空**，以便每个容器自动生成唯一的 `<hostname>-<rand>` 标识；若显式写死同一个 `WORKER_ID`，多副本会在 `worker_instances` 表发生主键冲突并相互覆盖心跳状态。

> **安全提醒（三卷物理隔离）**：`docker-compose.yml` 采用三卷分离设计——`app-storage:/app/storage` **仅供 `app` 容器独占**（保存 `/app/storage/.env` 及安装态配置），而 `worker` 容器**仅挂载** `mail-storage:/app/storage/mail` 与 `export-storage:/app/storage/exports` 两个独立共享卷，文件系统层面完全无法访问 `/app/storage/.env` 中的明文密钥。同时 `worker` 仅通过 `WORKER_SECRET_ENCRYPTION_KEY` 按需映射 `SECRET_ENCRYPTION_KEY`，绝不透传 `SESSION_SECRET`、`INBOX_TOKEN_SECRET` 或 `CONFIG_ENV_PATH`。若同时拆分 `refresh` 与其他职责，推荐将 `refresh` 放到独立进程/容器中，避免向 `inbound`/`export`/`review` 节点暴露加密密钥。

#### 存量旧 Compose 单卷升级迁移提示

若现有站点使用旧版 `docker-compose.yml`（原单卷 `app-storage` 下直接存放了 `mail/` 与 `exports/` 子目录），升级到三卷分离配置前请先将原目录迁入新命名卷，避免既有原信附件与导出快照不可见：

```bash
# 1. 停止当前服务（如有运行中的 worker 请先优雅停止）
docker compose --profile worker stop -t 60 app worker

# 2. 一次性把旧 app-storage 中的 mail/ 与 exports/ 迁入独立命名卷（保持 UID/GID 10001 权限）
docker run --rm \
  -v jovemail_app-storage:/old:ro \
  -v jovemail_mail-storage:/new-mail \
  -v jovemail_export-storage:/new-export \
  alpine:3.21 sh -ec '
    [ -d /old/mail ] && cp -a /old/mail/. /new-mail/
    [ -d /old/exports ] && cp -a /old/exports/. /new-export/
    chown -R 10001:10001 /new-mail /new-export
  '

# 3. 启动升级后的服务（核对原信与导出读取正常后，可再清理旧卷中冗余的 mail/exports 目录）
docker compose up -d
```

> 注：实际卷名前缀取决于 Compose 项目名（默认 `docker-compose.yml` 中 `name: jovemail`，对应 `jovemail_app-storage` / `jovemail_mail-storage` / `jovemail_export-storage`；可通过 `docker volume ls` 确认）。

### 模式 C：跨机 PostgreSQL + 共享私有卷

跨机部署时，Server 与需要对应存储卷的 Worker 必须连接到同一个 PostgreSQL 实例，并将共享存储（如 NFSv4 / CephFS / 共享块存储）挂载到各自可见的 `MAIL_STORAGE_ROOT` / `EXPORT_STORAGE_ROOT`：

1. **主机 A（唯一 Server）**

   ```bash
   export DATABASE_DRIVER=postgres
   export DATABASE_URL="postgres://jovemail:STRONG_PASS@db.internal:5432/jovemail?sslmode=require"
   export DEV_MODE=false
   export MAIL_STORAGE_ROOT="/mnt/jovemail-shared/mail"
   export EXPORT_STORAGE_ROOT="/mnt/jovemail-shared/exports"
   export INBOUND_WORKER_MODE=external
   export REFRESH_WORKER_MODE=external
   export REVIEW_WORKER_MODE=external
   export EXPORT_WORKER_MODE=external
   export SECRET_ENCRYPTION_KEY="<strong-32-byte-key>"
   export SESSION_SECRET="<strong-session-secret>"
   export INBOX_TOKEN_SECRET="<strong-inbox-secret>"

   ./jovemail
   ```

2. **主机 B（入站 + 导出 + 核对 Worker —— 无需任何密钥）**

   ```bash
   export DATABASE_DRIVER=postgres
   export DATABASE_URL="postgres://jovemail:STRONG_PASS@db.internal:5432/jovemail?sslmode=require"
   export DEV_MODE=false
   export WORKER_ROLES="inbound,review,export"
   export WORKER_ID="worker-storage-01"
   export MAIL_STORAGE_ROOT="/mnt/jovemail-shared/mail"
   export EXPORT_STORAGE_ROOT="/mnt/jovemail-shared/exports"
   # 注意：不设置 SECRET_ENCRYPTION_KEY / SESSION_SECRET / INBOX_TOKEN_SECRET

   ./jovemail-worker
   ```

3. **主机 C（外部刷新 Worker —— 仅挂载网络与 `SECRET_ENCRYPTION_KEY`，无需挂载存储卷）**

   ```bash
   export DATABASE_DRIVER=postgres
   export DATABASE_URL="postgres://jovemail:STRONG_PASS@db.internal:5432/jovemail?sslmode=require"
   export DEV_MODE=false
   export WORKER_ROLES="refresh"
   export WORKER_ID="worker-refresh-01"
   export SECRET_ENCRYPTION_KEY="<strong-32-byte-key>"
   # 注意：不设置 SESSION_SECRET / INBOX_TOKEN_SECRET

   ./jovemail-worker
   ```

---

## 4. 就绪门禁与离线排队行为

### 4.1 Worker 启动 Fail-Closed 门禁

`cmd/worker` **绝不执行 `AutoMigrate` 或任何 DDL**。启动与运行前依次执行严格就绪校验，任一检查不通过均立即拒绝就绪并退出，绝不静默降级或错卷写入：

1. **职责与最小配置校验**：`WORKER_ROLES` 非空且仅含 `inbound|refresh|review|export`；生产使用 SQLite 且未显式设置 `ALLOW_SQLITE_EXTERNAL_WORKER=true` 时拒绝启动；含 `refresh` 且非 `DEV_MODE` 时缺失 `SECRET_ENCRYPTION_KEY` 拒绝启动。
2. **数据库与 Schema 版本门禁**：必须先由唯一 Server 完成版本迁移并对齐 Schema 版本；版本落后、未初始化或旧权益兼容检查不通过时拒绝启动。
3. **站点业务时区门禁**：启用 `inbound` / `refresh` / `review` 时，必须成功加载已确认且有效的 `site_calendar`（未确认或非法则拒绝就绪，严禁退回宿主机 `time.Local` 或 UTC）；纯 `export` 节点不要求 `site_calendar`。
4. **私有存储卷身份核验**：
   - 含 `inbound` 时，核对 `MAIL_STORAGE_ROOT` 下的卷身份与数据库 `storage_identities(kind='mail')` 完全一致；
   - 含 `export` 时，核对 `EXPORT_STORAGE_ROOT` 下的卷身份与数据库 `storage_identities(kind='export')` 完全一致；
   - 防止容器漏挂卷、挂错空卷或挂载到另一站点目录导致原信/快照静默丢失。
5. **角色模式与配置代次门禁**：所消费职责在 `worker_role_states` 中必须处于 `external` 模式，并在领取与心跳期持续核验 `config_epoch`；一旦 Server 切回 `local` 推进代次，旧节点自动失权停止领取并拒写。

### 4.2 节点离线排队与恢复语义

- **离线继续受理、Server 绝不代跑**：当某个已拆出职责（`*_WORKER_MODE=external`）下暂无兼容且就绪的 Worker 实例时：
  - Server 仍正常受理符合条件的请求并完成原子持久化（如刷新任务与后台快照导出任务呈现 `waiting_worker`「等待执行节点」，SMTP 入站原信正常耐久落入 spool 队列）；
  - **Server 绝不静默启动本地消费器代跑已拆出职责**，避免双消费竞争与不可控的资源抢占；
  - 其余未拆出或节点健康的职责完全不受影响。
- **节点恢复后精确续进**：
  - `inbound`：按 spool 租约与原领取标识物化，不重复入库、计费或投递 Webhook；
  - `refresh`：仅续跑原固定清单中明确未开始（`not_started`）且仍获权的连接；因失租/中断导致结果不明的在途项转 `unknown` 独立核对，绝不自动重发外部请求；
  - `review`：继续扫描原活跃轮次并严格遵守原 `deadline` / `check_until` 窗口，不自动延长期限；
  - `export`：仍处于排队等待且快照完好的导出按原受理快照继续生成并仅发布一次；生成已开始后失租中断的导出标为 `interrupted`，不会自动续跑，需用户按需重提新快照；
  - 等待节点中的外部刷新任务在「外部邮箱」刷新抽屉与「任务中心」均可由本人主动停止。

### 4.3 站长专属观测与个人零拓扑泄露

- **仅 Root 站长可观测**：`GET /api/admin/workers/status` 仅向唯一 Root 开放，返回 4 类职责的运行模式、`config_epoch`、在线/离线状态、待排队作业数及兼容健康/排空实例聚合计数（`healthy_instances` / `draining_instances`）；管理后台仅在拆出职责离线时向站长渲染汇总告警条，不暴露主机名、IP 或单实例列表。
- **普通管理员与个人工作台零拓扑泄露**：非 Root 管理员访问节点接口返回拒绝；个人工作台、导出记录抽屉、刷新抽屉与脱敏错误码（`WORKER_UNAVAILABLE`）仅展示「等待执行节点 / 当前暂无可用执行节点，任务已排队等待」，绝不暴露节点数量、主机名、Worker ID 或部署拓扑。

---

## 5. 拆分回退一体：四步标准演练清单

当需要将一个或多个已拆出职责（`external`）安全回退到唯一 Server 进程内执行（`local`）时，请严格按以下四步执行：

### 步骤 ①：停新或切窗

- 选择低峰维护窗口（或通过业务公告/暂停人工批量发起减少新入队任务）。
- 在站长管理后台检查 `GET /api/admin/workers/status` 及任务中心，确认当前在途任务分布。

### 步骤 ②：优雅排空旧 Worker（`SIGTERM` 等待 Drain）

- 向目标职责对应的全部外部 Worker 进程发送 `SIGTERM`，**切勿直接 `kill -9`**：

  ```bash
  # Docker Compose 示例（给予足够优雅退出宽限时间）
  docker compose --profile worker stop -t 60 worker

  # 二进制 / systemd 示例
  kill -TERM <worker_pid>
  ```

- 等待旧 Worker 进入 `draining` 状态，停止领取新任务、等待在途可收尾工作完成并释放未开始单元及角色选主租约，直至进程完全退出。
- 确认不再有旧进程存活，并通过 `GET /api/admin/workers/status` 确认对应职责的 `healthy_instances` 与 `draining_instances` 均已归零（或直接查询数据库确认 `worker_instances.status = 'stopped'`）。

### 步骤 ③：Server 显式切回 `*_WORKER_MODE=local`（推进 `config_epoch`）

- 修改唯一 Server 的 `.env` 或运行环境变量，将目标职责显式改回 `local`：

  ```dotenv
  INBOUND_WORKER_MODE=local
  REFRESH_WORKER_MODE=local
  REVIEW_WORKER_MODE=local
  EXPORT_WORKER_MODE=local
  ```

- 重启唯一 Server（如 `docker compose up -d app` 或重启 `jovemail` 服务）。
- Server 启动时会调用 `SyncWorkerRoleMode` 原子更新 `worker_role_states.mode = 'local'`、**递增 `config_epoch`** 并推进角色选主 `lease_fence`：
  - 即使存在因网络分区未能及时下线的残留旧 Worker，在其尝试领单、续租或回写结果时也会因 `config_epoch` / `lease_fence` 失配被**强制拒写并失权**；
  - 唯一 Server 随后以新代次安全接管本地消费，继续处理排队中的有效待执行任务。

### 步骤 ④：核对未决项与任务历史（严禁删表）

- 在站长后台与任务中心逐项核对：
  1. 外部刷新任务中是否存在 `unknown`（在途结果未明）项，按独立核对流程确认后再决定是否重刷；
  2. 后台导出中因中断标为 `interrupted` 的任务状态是否明确（用户可按需重提新快照），排队中完好快照是否已由本地接管完成；
  3. 活跃批量核对轮次与入站 spool 队列是否恢复正常推进。
- **严禁通过删表、回滚迁移版本或清空任务历史来执行回退**：`storage_identities`、`worker_role_states`、`worker_instances`、`runtime_events` 及全部业务任务历史均无害保留，确保可审计与随时再次平滑拆出。
