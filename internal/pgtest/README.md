# PostgreSQL 实库回归

此包会创建和删除数据库。请仅使用独立的一次性本机实例，勿指向站点数据库。未设置 `JOVEMAIL_TEST_PG_PORT` 时，实库用例跳过。

## 准备

- PostgreSQL 16 监听 `127.0.0.1`，端口范围为 1024 至 65535。预建维护库 `jm_test` 和同名登录角色，赋予该角色连接维护库和 `CREATEDB` 权限。
- 通过 `PGPASSFILE` 提供仅供此实例使用的口令文件路径。该条目需匹配维护库和动态库名。将文件保存在源码之外并限制读取权限。不要配置 `PGHOSTADDR`、`PGSERVICE`、`PGSERVICEFILE` 或 `PGPASSWORD`。
- 将同版本的 `pg_dump` 和 `pg_restore` 放入当前终端的 `PATH`。备份恢复测试会用到这两个工具。Windows 上运行 `-race` 还需启用 CGO 并提供支持 Go Race 的 MinGW-w64 GCC。

## 执行

在设置好上述环境和 `JOVEMAIL_TEST_PG_PORT` 的终端中从仓库根目录运行。`-count` 确保重新执行，`-v` 用于区分跳过和通过。

```sh
go test -v -count=1 ./internal/pgtest
go test -v -race -count=3 -timeout=10m ./internal/pgtest
```

每个用例通过 `db.Open` 连接固定维护库，校验回环地址、角色和库名，再从 `template0` 创建随机的 `jm_case_` 库。用例使用合成数据，恢复测试另建空库并复制临时邮件目录。正常结束时先关闭业务连接，再删除本次创建的库。若测试进程被强制终止，清理回调可能无法运行，请在销毁一次性实例前核对残留库。
