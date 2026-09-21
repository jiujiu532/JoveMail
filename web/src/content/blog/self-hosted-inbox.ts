import type { BlogPost } from './types';

export const selfHostedInbox: BlogPost = {
  slug: 'self-hosted-inbox',
  title: '什么是自托管收信平台',
  date: '2026-09-21',
  readingMinutes: 8,
  tags: ['概念', '双平面', '自托管'],
  excerpt: 'JoveMail 把本地域 MX 收信和已接入的 Gmail / Outlook 放在同一个控制台，但读取路径互不相通。它不是免注册临时邮箱生成器。',
  category: '概念',
  locale: 'zh-CN',
  markdown: `# 什么是自托管收信平台

JoveMail 是一套**自托管的运营收信控制台**：你把域名 MX 指到自己的实例，邮件进入本地 spool，再出现在控制台和 API 里。同一工作区也可以接入已有的 Gmail / Outlook，但那是另一条平面，不能和本地域邮箱混用。

它解决的是「团队要稳定收信、脚本要拉验证码、域名要自己管」这类运营问题，而不是给访客发一个一次性公开地址。

---

## 两个邮件平面：本地域 MX vs Gmail / Outlook

JoveMail 在同一工作区管理两类邮箱，**读取路径互不相通**：

| 平面 | 含义 | 主要读取入口 |
| --- | --- | --- |
| 第一方 / 本地域 | 本地域名 MX 入站 → spool → 本地 Message | \`GET /api/emails\`、\`GET /api/emails/next\` |
| 远程 / 外部邮箱 | 已接入的 Gmail / Outlook 连接上的邮件 | \`GET /api/remote-mail*\`；连接管理在 Web 会话侧 |

第一方消息的 \`remote_connection_id\` 为空；远程导入消息该字段非空。产品刻意禁止为 Gmail / Outlook **伪造** Domain / Mailbox 行，也不要把远程邮件塞进第一方 Webhook 或「按邮箱分享」的语义里。

远程分享用的是 \`resource_type=remote_connection\`。本地查询别名（例如 \`123+tag@outlook.com\` 解析到主地址）只是查询键，**不会**在服务商侧创建别名。

---

## JoveMail 解决什么

一次把域名 MX 指到实例之后，控制台可以：

- 按需生成或自定义本地域收信地址
- 用会话管理域名、分享链接、Webhook、远程连接
- 用 API Key 走自动化：创建邮箱、拉未读、读正文
- 按套餐配额限制邮箱数、API 调用、远程连接等维度

会话 cookie 名是 \`jovemail_session\`。API Key 明文前缀是 \`key-jovemail-\`，只在创建时显示一次，服务端只存哈希。

远程平面解决的是另一件事：你已经有 Gmail / Outlook 账号，希望在 JoveMail 里同步、检索、给脚本提供 \`/api/remote-mail*\` 拉取，而不是再申请一套 MX。

---

## 明确不做什么

JoveMail **不会**通过 API 在服务商侧创建 Gmail sendAs，也不会写入 Microsoft 的 proxyAddresses。远程接入是「读取已有邮箱」，不是「在 Google / Microsoft 里开新别名」。

同样不要指望：

- 把远程邮件当成 MX 入站去挂第一方 Webhook
- 用第一方 \`/api/emails*\` 去读 Gmail / Outlook
- 用 API Key 去调远程连接的创建 / 同步 / 管理（那些是 Web 会话端点，Key 调用会 401）

失败时，远程路径只返回对用户可公开的错误分类，不会把 refresh token、密文或 \`err.Error()\` 原样送进 HTTP / 日志。

---

## 和「临时邮箱」产品的差别

常见的免注册临时邮箱是：打开网页就给一个公开地址，信来了就能看，用完即走。JoveMail 不是这条产品线。

| | 自托管收信控制台 | 免注册临时邮箱 |
| --- | --- | --- |
| 域名 | 你自己的域，或实例管理员开放的公共域 | 运营方提供的共享域 |
| 身份 | 账号 / 会话 / API Key | 常常无账号 |
| 配额 | 套餐维度（邮箱、调用、保留天数等） | 通常按站点策略回收 |
| 远程邮箱 | 可选接入 Gmail / Outlook | 一般没有 |
| 部署 | 你可以跑自己的实例 | 你用别人的 SaaS |

因此落地页不会提供「未登录生成一个地址就开始收信」。未登录可以看定价、文档、FAQ、博客和公共统计；真正创建邮箱、指 MX、拉信，需要进入控制台或持有 API Key。

---

## 下一步

1. 把域名 MX 指到本实例，并在控制台添加域名、等待探测。见 [如何把域名 MX 指到 JoveMail](/blog/point-mx-at-jovemail)。
2. 在控制台创建 API Key，用 \`X-API-Key\` 生成邮箱并轮询未读。见 [用 API Key 创建邮箱并拉信](/blog/api-key-create-and-poll)。
3. 需要读已有 Gmail / Outlook 时，用会话在对应管理页接入连接，自动化拉取只走 \`/api/remote-mail*\`。
`
};
