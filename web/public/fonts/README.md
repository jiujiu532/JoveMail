# DawmUI 开源字体资产包

本目录收录 3 套轻量可变字体（WOFF2，总计 ~88 KB），均采用 **SIL Open Font License 1.1（OFL 1.1）** 开源协议，可自由商用、嵌入与再分发：

| 文件 | 字体名 | 来源 / 标杆 | 协议 | 用途 |
|---|---|---|---|---|
| `public-sans-latin-wght-normal.woff2` | Public Sans Variable | USWDS / New API v1.0 | SIL OFL 1.1 | 现代 SaaS 主 UI 字体，字形舒展柔和，无锐化感 |
| `lora-latin-wght-normal.woff2` | Lora Variable | Cyreal / New API Anthropic 主题 | SIL OFL 1.1 | 暖纸刊物 / 长文与 Anthropic 风格衬线体 |
| `geist-mono-latin-wght-normal.woff2` | Geist Mono Variable | Vercel | SIL OFL 1.1 | 等宽数据、日志、KPI 滚筒、代码与模型 ID |

## 中文渲染与防锐化规则
- 中文字体栈优先匹配圆润、支持可变字重的黑体：`"Noto Sans SC", "Source Han Sans SC", "HarmonyOS Sans SC", "PingFang SC", "MiSans"`；
- **严禁将 `Microsoft YaHei UI` 排入首选栈**（Windows ClearType 下小字号极其干瘦锐化）；
- 字重统一使用标准整数 `400 / 500 / 600 / 700`，避免非标准小数/半截字重在静态字库上触发伪粗体锯齿。
