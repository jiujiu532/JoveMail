import type { BlogPost } from './types';

export const selfHostedInbox: BlogPost = {
  slug: 'self-hosted-inbox',
  title: '作为用户，JoveMail 能帮你做什么',
  date: '2026-09-21',
  readingMinutes: 5,
  tags: ['概念', '收信', 'API'],
  excerpt: '生成邮箱、用 API Key 拉验证码、分清本地域和 Gmail/Outlook。它不是免登录临时邮箱生成器。',
  category: '概念',
  locale: 'zh-CN',
  markdown: `# 作为用户，JoveMail 能帮你做什么

登录之后，你可以得到收信地址、用 API Key 拉验证码，也可以读已经接入的 Gmail / Outlook。它不是打开网页就发一个一次性公开地址的临时邮箱站。

---

## 你能马上做的事

- 在收件箱生成一个地址（公开域，或你已在控制台验证的私有域）
- 在控制台创建 API Key，按「查域名 → 生成邮箱 → 轮询未读」收验证码
- 把某个收件箱分享给同事（\`generate-email\` 带 \`share=true\`，或控制台创建链接）
- 额度用完时看 429 和套餐页，而不是猜限制

会话 cookie 名是 \`jovemail_session\`。API Key 明文前缀是 \`key-jovemail-\`，只在创建时显示一次。

---

## 两个邮件平面，不要混

| 平面 | 怎么读信 |
| --- | --- |
| 第一方 / 本地域 | \`GET /api/emails\`、\`GET /api/emails/next\` |
| 远程 / Gmail Outlook | \`GET /api/remote-mail*\`；连接在控制台创建 |

第一方消息的 \`remote_connection_id\` 为空。不要用 \`/api/emails*\` 去读 Gmail / Outlook，也不要用 API Key 去调连接管理（会 401）。

远程地址上的 \`user+tag@outlook.com\` 只是本地查询别名，不会在服务商侧创建 sendAs 或代理地址。

---

## 它不是临时邮箱站

未登录可以看定价、文档、FAQ、博客和公共统计。真正生成邮箱、拉信，需要进入控制台或持有 API Key。

公开域由实例提供，创建会计入每日公开邮箱额度。私有域在控制台接入，不受这项日额约束，但仍受邮箱总数等套餐上限限制。

---

## 下一步

对照 [用 API Key 创建邮箱并拉信](/blog/api-key-create-and-poll)，或打开公开 [\`/docs\`](/docs)。给脚本或 Agent 时用 \`/api/skill.md\`，不要让它猜测隐藏端点。
`
};
