import type { FaqSection } from './types';

export const faqSectionsZh: FaqSection[] = [
  {
    slug: 'getting-started',
    title: '开始使用',
    questions: [
      {
        id: 'getting-started-what',
        question: 'JoveMail 是什么？',
        answer: `JoveMail 是运营收信控制台：登录后生成邮箱，用 API Key 轮询验证码。

同一工作区也能读已接入的 Gmail / Outlook，但那是另一条「远程」平面，和本地域收信不混用。`
      },
      {
        id: 'getting-started-two-planes',
        question: '本地域邮件和 Gmail/Outlook 有什么区别？',
        answer: `| 平面 | 怎么读信 |
| --- | --- |
| 第一方 / 本地域 | 控制台收件箱，或 \`GET /api/emails*\` / \`/api/emails/next\` |
| 远程 | 控制台 Gmail/Outlook 页，或 \`GET /api/remote-mail*\` |

远程消息带 \`remote_connection_id\`。不要用 \`/api/emails*\` 去读 Gmail/Outlook。`
      },
      {
        id: 'getting-started-first-mailbox',
        question: '注册后第一步做什么？',
        answer: `登录后生成一个邮箱（公开域，或已在控制台接入的私有域），再创建 API Key，用 \`GET /api/emails/next\` 轮询验证码。

私有域在控制台接入，不是 API Key。`
      },
      {
        id: 'getting-started-not-for',
        question: '不能用来做什么？',
        answer: `适合开发测试、自动化收信和必要的通知。不是免登录临时邮箱生成器：必须有账号或 API Key 才能建箱拉信。

不得用于垃圾邮件、钓鱼、欺诈、绕过访问控制或批量交易第三方账号。JoveMail 不会在 Gmail/Outlook 服务商侧创建 sendAs / 代理地址。`
      }
    ]
  },
  {
    slug: 'account',
    title: '账号与登录',
    questions: [
      {
        id: 'account-register',
        question: '如何注册？为什么有时不能注册？',
        answer: `由实例管理员控制。关闭开放注册后，邮箱注册和第三方**首次建号**都会被拒绝，已有账号仍可登录。

部分实例只开放第三方登录，或要求先完成邮箱验证码。`
      },
      {
        id: 'account-password',
        question: '密码有什么要求？',
        answer: `至少 8 位。邮箱注册通常要完成邮箱验证码；人机验证可能是文字验证码或 Cloudflare Turnstile。`
      },
      {
        id: 'account-session',
        question: '会话和 API Key 有什么不同？',
        answer: `浏览器登录使用 cookie \`jovemail_session\`，用于控制台。

脚本自动化使用请求头 \`X-API-Key\`。用 API Key 去调会话端点会得到 401。`
      }
    ]
  },
  {
    slug: 'mailboxes',
    title: '收信邮箱',
    questions: [
      {
        id: 'mailboxes-generate',
        question: '如何生成邮箱？',
        answer: `在收件箱选择域名（或随机公开域）后点击生成，可自定义前缀。类型分「普通」（\`user@example.com\`）和「泛子域」（\`user@label.example.com\`）。

没有可用域时，请管理员开放公开域，或在控制台接入自己的域。`
      },
      {
        id: 'mailboxes-public-vs-private',
        question: '公开域名邮箱和私有域名邮箱有何不同？',
        answer: `公共域和私有域共用账号的持有、每日新建和单批上限，网页与 API Key 共用额度。

私有域建箱免费。公共域可选择仅套餐、仅余额或套餐优先再由余额补差。套餐抵扣每月 1 日重置。`
      },
      {
        id: 'mailboxes-reuse',
        question: '为什么有时生成的是旧地址？',
        answer: `同一拥有者再次生成已有邮箱时，接口可能返回 HTTP 200 且 \`reuse=true\`，而不是新建。控制台也会提示「复用已有邮箱」。`
      },
      {
        id: 'mailboxes-next-vs-list',
        question: '轮询未读和浏览历史有什么区别？',
        answer: `- \`GET /api/emails/next?email=\`：取最新未读并 **自动标已读**；没有则 \`has_email=false\`。适合等验证码。
- \`GET /api/emails\`：分页浏览，**不改**已读。适合人工查看。

建议验证码场景每 3 秒一次、最长约 120 秒。远程地址请改走 \`/api/remote-mail/next\`。`
      },
      {
        id: 'mailboxes-retention',
        question: '邮件会保存多久？',
        answer: `邮件与附件按实例存储根保存，并按当前套餐的「邮件保留天数」清理。

到期回落 Free 时配额会按新档重算，但已有数据不会被立刻清空。`
      }
    ]
  },
  {
    slug: 'api-keys',
    title: 'API 密钥与自动化',
    questions: [
      {
        id: 'api-keys-create',
        question: '如何创建 API Key？明文能再看吗？',
        answer: `在控制台「API 密钥」创建。完整密钥形如 \`key-jovemail-…\`，**只在创建时显示一次**（列表此后只显示前缀）。

请立即复制；丢失则轮换或新建。服务端只存哈希。`
      },
      {
        id: 'api-keys-header',
        question: '请求怎么带密钥？',
        answer: `\`\`\`
X-API-Key: YOUR_KEY
\`\`\`

不要把 key 放进 URL query。Base URL 用你的实例地址，不要假设存在统一官方 API 域名。`
      },
      {
        id: 'api-keys-shortest-path',
        question: '最短调用路径是什么？',
        answer: `1. \`GET /api/domains/available\`
2. \`POST /api/generate-email\`（不传 body 则随机公开域）
3. 对方发信后循环 \`GET /api/emails/next?email=\`

给人读：\`/docs\` 或 \`GET /api/docs.md\`。给 Agent：\`GET /api/skill.md\`。`
      },
      {
        id: 'api-keys-not-for',
        question: '哪些事 API Key 做不了？',
        answer: `域名接入、远程连接的创建与同步、Webhook 管理、分享链接的管理型创建，都是网页会话。

API Key 可以：第一方收信、\`generate-email\`（可带 \`share=true\`），以及 \`/api/remote-mail*\` 取远程信。`
      },
      {
        id: 'api-keys-quota',
        question: 'API 额度如何计算？',
        answer: `套餐含 API 日 / 月调用、密钥数量等。响应里可能带 \`usage\`。所有 Key 共用账号日月额度和 API 次数钱包。计次接口成功查询或受理一次计 1 次，空结果和批量也一样。网页操作不计 API 次数。

超限 HTTP 429，\`code=QUOTA_EXHAUSTED\`。`
      }
    ]
  },
  {
    slug: 'remote',
    title: '远程 Gmail / Outlook',
    questions: [
      {
        id: 'remote-what',
        question: '远程邮箱是什么？',
        answer: `把你已有的 Gmail 或 Outlook 授权给本实例，在控制台分模块管理，并用 API 按地址取信。

这不是把 Gmail 变成本地域邮箱，也不会在 Google / Microsoft 侧创建别名。`
      },
      {
        id: 'remote-api',
        question: '自动化怎么读远程邮件？',
        answer: `连接在控制台创建。用 API Key 调 \`GET /api/remote-mail\`、\`/api/remote-mail/next\`。

**不要**用 \`/api/emails*\`。用 API Key 调连接管理接口会 401。`
      },
      {
        id: 'remote-alias',
        question: '带加号的地址（如 `user+tag@outlook.com`）是什么？',
        answer: `那是 JoveMail **本地查询别名**，用来指向主号连接读信，不是在微软 / 谷歌后台新建的代理地址。产品不会通过 API 创建 Gmail sendAs 或 Microsoft proxyAddresses。`
      }
    ]
  },
  {
    slug: 'billing',
    title: '套餐与配额',
    questions: [
      {
        id: 'billing-plans',
        question: '有哪些套餐？价格在哪看？',
        answer: `以实例「套餐定价」页为准（公开页为 \`/pricing\`，结账仍进登录后的控制台 \`/app/pricing\`）。

权益按配额数字或「不限」列出。各档具体数字以实例在售套餐为准，FAQ 不写死。`
      },
      {
        id: 'billing-429',
        question: '提示额度用完怎么办？',
        answer: `操作返回 429，\`code=QUOTA_EXHAUSTED\`，带当前维度的 used / limit 和重置时间。可等待重置（域名邮箱新建量按 **站点本地自然日** 重置），或登录后升级套餐。升级链接指向 \`/app/pricing\`。`
      },
      {
        id: 'billing-public-mailbox-daily',
        question: '为什么私有域还能建、公开域不能建？',
        answer: `私有域建箱免费。公共域可能因暂停供应或仅套餐模式下本月抵扣不足而无法购买。余额支付仍受持有和每日新建上限约束。`
      }
    ]
  },
  {
    slug: 'webhooks-share',
    title: '分享链接',
    questions: [
      {
        id: 'share-how',
        question: '如何把收件箱给同事看？',
        answer: `API Key 调用 \`POST /api/generate-email\` 时 \`share=true\`，响应带 \`access_url\`。控制台也可以创建分享链接。

同事打开 \`/share/:token\`，用 share key 解锁。消费端是公开接口，**不要**再塞 API Key。`
      },
      {
        id: 'share-revoke',
        question: '撤销或过期后会怎样？',
        answer: `撤销后公共访问立即失效。过期或撤销再访问为 410；key 错误为 401；token 无效为 404。`
      },
      {
        id: 'webhook-not-remote',
        question: '远程 Gmail 来信会打 Webhook 吗？',
        answer: `远程来信不走第一方 Webhook。不要假设远程同步会打到你为第一方邮箱配置的 Webhook。`
      }
    ]
  },
  {
    slug: 'troubleshooting',
    title: '排查',
    questions: [
      {
        id: 'ts-http',
        question: '接口报 401 / 403 / 404 / 410 / 429？',
        answer: `| HTTP | 常见原因 | 处理 |
| --- | --- | --- |
| 401 | API Key 错 / 缺；分享 key 错；会话失效 | 检查 \`X-API-Key\` 或登录；分享用 query \`key\` |
| 403 | 已登录但不是资源拥有者 | 不要跨账号猜 ID |
| 404 | 资源不存在或不在可见范围；跨平面 ID 不可复用 | 先 list |
| 410 | 分享过期或撤销 | 重新生成 |
| 429 | 限流或配额耗尽 | 降频；看 \`usage\` / \`quota\` |
| 400 | 参数非法 | 对照文档 |

不要用 \`error\` 字符串做精确匹配（可能本地化）。`
      },
      {
        id: 'ts-wrong-plane',
        question: '远程邮件在收件箱里找不到？',
        answer: `到 Gmail / Outlook 模块查看，或调用 \`/api/remote-mail*\`。第一方收件箱只列本地域邮件。`
      },
      {
        id: 'ts-docs',
        question: '还需要更详细的接口说明？',
        answer: `打开公开 \`/docs\`，或实例的 \`/api/docs.md\`、\`/api/skill.md\`、\`/api/openapi.json\`。给 AI 时复制 Skill 链接，避免让它猜测隐藏端点。`
      }
    ]
  }
];
