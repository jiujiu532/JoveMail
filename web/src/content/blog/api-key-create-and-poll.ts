import type { BlogPost } from './types';

export const apiKeyCreateAndPoll: BlogPost = {
  slug: 'api-key-create-and-poll',
  title: '用 API Key 创建邮箱并拉信',
  date: '2026-09-21',
  readingMinutes: 6,
  tags: ['API', '自动化', '收信'],
  excerpt: '在控制台创建 key-jovemail- 前缀的密钥，用 X-API-Key 调用 available → generate-email → emails/next。远程邮箱走 /api/remote-mail*，不要把 Key 放进 query。',
  category: 'API',
  locale: 'zh-CN',
  markdown: `# 用 API Key 创建邮箱并拉信

最短路径：在控制台创建 API Key，再按「查域名 → 生成邮箱 → 轮询未读」三条接口走完。把 Base URL 换成你的实例地址，密钥用占位符 \`YOUR_KEY\`。

## 在控制台创建 API Key

登录后打开 API 密钥页，创建一个 Key。明文形如 \`key-jovemail-\` 前缀，**只在创建时出现一次**。丢失就轮换：删掉旧 Key，再创建新的。

## 请求头：\`X-API-Key\`

\`\`\`http
X-API-Key: YOUR_KEY
\`\`\`

不要把密钥放进 query。脚本只带 \`X-API-Key\`，不要顺便依赖浏览器里的 \`jovemail_session\`。

## 查可用域名：\`GET /api/domains/available\`

\`\`\`http
GET /api/domains/available
X-API-Key: YOUR_KEY
\`\`\`

优先读 \`data.public_domains\` 和 \`data.private_domains\`。\`data.domains\` 只是旧字段。

私有域在控制台接入，不是 API Key。接入完成后才会出现在这个列表里。

## 生成邮箱：\`POST /api/generate-email\`

\`\`\`http
POST /api/generate-email
X-API-Key: YOUR_KEY
Content-Type: application/json
\`\`\`

不传 body 时使用随机公共域名。新建返回 HTTP \`201\`；同一拥有者再次生成已有邮箱时，可能返回 \`200\` 且 \`data.reuse=true\`。

记下响应里的邮箱地址。配额用尽时返回 429（\`code=QUOTA_EXHAUSTED\`）。同一次调用可以用 \`share=true\` 带上分享链接。

## 拉未读：\`GET /api/emails/next\`

\`\`\`http
GET /api/emails/next?email=USER%40DOMAIN
X-API-Key: YOUR_KEY
\`\`\`

建议每 3 秒一次，最长大约 120 秒。

| 需求 | 用哪个 |
| --- | --- |
| 等验证码 / 取下一封未读 | \`GET /api/emails/next\`（自动标已读；没有则 \`has_email=false\`） |
| 浏览历史、不改变已读 | \`GET /api/emails\` |

## 远程邮箱走 \`/api/remote-mail*\`

Gmail / Outlook 上的信不是第一方邮件。自动化拉取只走 \`/api/remote-mail*\`。不要用 \`/api/emails*\` 去读远程连接。

连接在控制台创建，Key 调管理接口会 401。Plus 地址（\`user+tag@outlook.com\`）只是本地查询键，不会在服务商侧开新邮箱。

## 不要用 API Key 做的事

- 分享链接、Webhook 的管理：会话
- 接入私有域名：会话
- 远程连接管理：会话
- 把 Key 放进 URL、日志、截图

机器可读合同见 \`GET /api/docs.md\` 与 \`GET /api/openapi.json\`。未登录请走公共 \`/docs\`。
`
};
