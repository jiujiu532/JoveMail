import type { BlogPost } from './types';

export const apiKeyCreateAndPoll: BlogPost = {
  slug: 'api-key-create-and-poll',
  title: '用 API Key 创建邮箱并拉信',
  date: '2026-09-21',
  readingMinutes: 8,
  tags: ['API', '自动化', '收信'],
  excerpt: '在控制台创建 key-jovemail- 前缀的密钥，用 X-API-Key 调用 available → generate-email → emails/next。远程邮箱走 /api/remote-mail*，不要把 Key 放进 query。',
  category: 'API',
  locale: 'zh-CN',
  markdown: `# 用 API Key 创建邮箱并拉信

最短路径：在 Web 控制台创建 API Key，再按「查域名 → 生成邮箱 → 轮询未读」三条自动化接口走完。把文档里的 Base URL 换成你的实例地址，密钥用占位符 \`YOUR_KEY\`，不要把真实密钥写进仓库、Issue 或博客。

---

## 在控制台创建 API Key

登录控制台打开 API 密钥页，创建一个 Key。明文形如 \`key-jovemail-...\`，**只在创建响应里出现一次**。服务端保存的是哈希、前缀和额度元数据，之后无法再把完整明文读回来。

丢失就轮换：删掉旧 Key，再创建新的。不要把 Key 写进前端页面或分享链接。

---

## 请求头：\`X-API-Key\`

所有 API Key 自动化请求使用：

\`\`\`http
X-API-Key: YOUR_KEY
\`\`\`

不要把密钥放进 query（\`?api_key=\` / \`?key=\`）。\`robots.txt\` 已 Disallow 这类查询；安全头也会对带这些参数的 URL 发 noindex。Query 会出现在日志、Referer 和浏览器历史里。

脚本应 \`credentials: omit\` 或等价地只带 \`X-API-Key\`，不要同时依赖浏览器里的 \`jovemail_session\` cookie 去「顺便」调会话接口。

---

## 查可用域名：\`GET /api/domains/available\`

\`\`\`http
GET /api/domains/available
X-API-Key: YOUR_KEY
\`\`\`

响应里优先读：

- \`data.public_domains\`：实例开放的公共域名
- \`data.private_domains\`：当前 Key 可访问的私有域名

\`data.domains\` 只是旧客户端兼容字段。条目上的 \`root_ready\` 表示可生成 \`user@example.com\`；\`wildcard_ready\`（或 capabilities 含 \`subdomain_mailbox\`）表示可生成 \`user@label.example.com\`。

私有域要先在控制台用**会话**完成 MX，再出现在这个列表里。Key 不能代替 DNS 配置。

---

## 生成邮箱：\`POST /api/generate-email\`

\`\`\`http
POST /api/generate-email
X-API-Key: YOUR_KEY
Content-Type: application/json
\`\`\`

不传 body 时使用随机公共域名。也可以指定本地部分、域名或子域标签（字段以 OpenAPI 为准）。

- 新建返回 HTTP \`201\`
- 同一拥有者再次生成已有邮箱时，可能返回 \`200\` 且 \`data.reuse=true\`

记下响应里的邮箱地址，填入下一步。配额用尽时会返回结构化 429（\`code=QUOTA_EXHAUSTED\`），而不是一个含糊的失败字符串。

同一次调用里可以用 \`share=true\` 给新邮箱带上分享；分享链接的**管理**仍是会话端点。细节见控制台 API 文档第 6 章。

---

## 拉未读：\`GET /api/emails/next\`

目标站点把信发到该地址后，循环调用：

\`\`\`http
GET /api/emails/next?email=USER%40DOMAIN
X-API-Key: YOUR_KEY
\`\`\`

建议每 3 秒一次，最长大约 120 秒。

| 需求 | 用哪个 | 原因 |
| --- | --- | --- |
| 等验证码 / 取下一封未读 | \`GET /api/emails/next\` | 返回最新未读并**自动标已读**；没有则 \`has_email=false\` |
| 浏览历史、不改变已读 | \`GET /api/emails\` | 分页列表，不自动标已读 |

\`next\` 适合脚本；人为翻历史用 \`emails\` 列表。不要两条混着用同一套「有没有新验证码」逻辑。

---

## 远程邮箱走 \`/api/remote-mail*\`

Gmail / Outlook 上的信**不是**第一方 MX 邮件。自动化拉取只走 \`/api/remote-mail*\`（例如列表与 next-unread 的远程对应接口）。不要用 \`/api/emails*\` 去读远程连接。

远程连接的创建、同步、批量刷新是 **Web 会话** 管理面，需要登录，且管理调用要带 \`family=gmail|outlook\`。用 API Key 去调这些管理接口会 401。

Plus 地址（\`123+tag@outlook.com\`）在 JoveMail 里是本地查询键，不会在 Microsoft 侧创建 proxyAddresses，也不会在 Google 侧创建 sendAs。

---

## 不要放进 API Key 自动化的事

- 分享链接、Webhook 的创建与开关：会话
- 添加 / 校验私有域名：会话
- 远程连接管理：会话
- 把 Key 放进 URL、日志、截图、博客示例

机器可读合同见 \`GET /api/docs.md\` 与 \`GET /api/openapi.json\`。控制台 \`#/api-docs\` 是登录后的试调工作台；未登录请走公共 \`/docs\` 阅读页。
`
};
