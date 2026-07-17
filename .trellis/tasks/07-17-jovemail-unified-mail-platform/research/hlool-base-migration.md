# HloolMail 二开基座切换

日期: 2026-07-17

## 变更
- 废弃 mock 首切片 UI（移至 `legacy-first-slice/`）
- 将 `参考库/HloolMail-main` 的 `web/`、`cmd/`、`internal/`、`go.mod` 等迁入仓库根目录作为 JoveMail 二开基座
- 模块名 `gptmail` → `jovemail`
- 前端品牌 HLOOL/HloolMail → JoveMail
- 首切片实验包 `provider`/`ingress` 暂移至 `legacy-first-slice/experimental/`，后续再按 Hlool 包结构并入

## 验证
- `web`: npm run build 通过；npm test 149 passed
- `go build ./cmd/server` 通过（GOPROXY=goproxy.cn）
