import type { FaqSection } from './types';

export const faqSectionsZh: FaqSection[] = [
  {
    slug: 'getting-started',
    title: '开始使用',
    questions: [
      {
        id: 'getting-started-what',
        question: 'JoveMail 是什么？',
        answer: `JoveMail 是自托管的一次性 / 运营邮件控制台：把域名 MX 收信、测试邮箱、API Key、Webhook 和用户额度放在同一套控制台里。

同一工作区还管理已接入的 Gmail / Outlook，但那是另一条「远程」平面，和本地域收信不混用。`
      },
      {
        id: 'getting-started-two-planes',
        question: '本地域邮件和 Gmail/Outlook 有什么区别？',
        answer: `| 平面 | 含义 | 怎么读信 |
| --- | --- | --- |
| 第一方 / 本地域 | 你的域名 MX 指到本实例，SMTP 入站后入库 | 控制台收件箱，或 \`GET /api/emails*\` / \`/api/emails/next\` |
| 远程 | 已授权的 Gmail / Outlook 连接 | 控制台 Gmail/Outlook 页，或 \`GET /api/remote-mail*\` |

远程消息带 \`remote_connection_id\`。不要用 \`/api/emails*\` 去读 Gmail/Outlook，也不要为远程邮箱伪造本地域名或 Mailbox 行。`
      },
      {
        id: 'getting-started-selfhost',
        question: '可以自己部署吗？',
        answer: `可以。仓库开源，二进制直跑或 Docker Compose 均可。默认本地 HTTP \`:3000\`、SMTP \`:2525\`、SQLite \`storage/jovemail.db\`。

首次打开未安装实例会进入安装向导，填写管理员、数据库、网站地址和收信主机名。`
      },
      {
        id: 'getting-started-first-mailbox',
        question: '注册后第一步做什么？',
        answer: `登录控制台 → 在收件箱生成一个邮箱（可选公开域或已验证的自己的域）→ 需要自动化时再创建 API Key。

部分实例会要求先添加并验证公开域名，才允许使用公开域创建邮箱。新用户若开启引导，会按「域名 → 邮箱 → API Key → 文档」走一遍。`
      },
      {
        id: 'getting-started-not-for',
        question: '不能用来做什么？',
        answer: `可以用于开发测试、自动化收信、团队内部域名邮件和必要的通知接收。

不得用于垃圾邮件、钓鱼、欺诈、攻击、绕过访问控制、规避第三方规则、批量创建或交易第三方账号，或其它违法用途。JoveMail **不会**在 Gmail/Outlook 服务商侧创建 sendAs / 代理地址。`
      }
    ]
  },
  {
    slug: 'account',
    title: '账号、登录、通行密钥、OAuth',
    questions: [
      {
        id: 'account-register',
        question: '如何注册？为什么有时不能注册？',
        answer: `由实例管理员控制。「开放注册」是总开关：关闭后，邮箱注册和 GitHub / Linux.do **首次建号**都会被拒绝，已有账号仍可登录。

邮箱+密码注册还需要管理员单独开启，并且发信通道必须先测试成功，否则页面会提示「邮箱注册即将开放」。部分实例只开放第三方登录。`
      },
      {
        id: 'account-password',
        question: '密码有什么要求？',
        answer: `至少 8 位。邮箱注册通常要完成邮箱验证码；人机验证可能是文字验证码或 Cloudflare Turnstile（管理员开启 Turnstile 时不再显示文字验证码）。`
      },
      {
        id: 'account-passkey',
        question: '什么是通行密钥？如何启用？',
        answer: `通行密钥基于 WebAuthn，可用指纹、面容或硬件密钥登录，无需记密码。

管理员须在「登录设置」开启；用户在个人资料里绑定。未开启时资料页提示「管理员尚未开启通行密钥登录」。`
      },
      {
        id: 'account-oauth',
        question: '支持哪些第三方登录？',
        answer: `当前控制台可配置 **GitHub** 与 **Linux.do**。启用后出现在登录页。

第一次用第三方创建账号仍受「开放注册」总开关约束；已绑定账号不受影响。可在个人资料绑定或解绑。`
      },
      {
        id: 'account-session',
        question: '会话和 API Key 有什么不同？',
        answer: `浏览器登录使用 cookie \`jovemail_session\`，用于控制台：域名、远程连接管理、Webhook、分享链接管理等。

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
        answer: `在收件箱选择域名（或随机公开域）后点击生成，可自定义前缀。类型分「普通」（\`user@example.com\`）和「泛子域」（\`user@label.example.com\`，标签可留空自动生成）。

没有可用域时，先到域名管理接入自己的域，或请管理员开放公开域。`
      },
      {
        id: 'mailboxes-public-vs-private',
        question: '公开域名邮箱和私有域名邮箱有何不同？',
        answer: `公开域由实例策略共享，创建会计入账号的 **每日公开邮箱额度**（控制台和 API Key 都算）。

私有域是你自己验证的域，不受该日额影响，但仍受邮箱总数等套餐上限约束。系统可能要求你先验证至少一个公开域，才能使用他人开放的公开域。`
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
        answer: `邮件与附件按实例存储根保存，并按当前套餐的「邮件保留天数」清理；实例还会按配置清理审计 / 活动 / Webhook 投递记录。

到期回落 Free 时配额会按新档重算，但已有数据不会被立刻清空——长期保留仍以套餐与实例清理任务为准。`
      }
    ]
  },
  {
    slug: 'domains',
    title: '自定义域名、MX、DNS',
    questions: [
      {
        id: 'domains-add',
        question: '如何接入自己的域名？',
        answer: `在控制台「域名管理」添加 \`example.com\`（或 \`*.example.com\` 表示按父域管理并开启任意子域邮箱）。每次可单个添加，或批量最多 50 个。

添加与 MX 检测走 **登录会话**，不能用 API Key 代替。`
      },
      {
        id: 'domains-mx',
        question: 'MX 应该怎么填？',
        answer: `把域名的 MX 指到本实例的收信主机（安装时的 \`EXPECTED_MX\` / \`MAIL_HOSTNAME\`，落地页会显示「MX 地址」）。推荐：

- 主机 \`@\`，类型 MX，优先级 **10**，记录值为收信主机（带点，如 \`mail.example.com.\`）
- 只有需要 \`user@任意.example.com\` 时，再加主机 \`*\` 的同样 MX`
      },
      {
        id: 'domains-status',
        question: '为什么一直显示传播中 / 未生效？',
        answer: `DNS 有缓存。常见状态：

- **已生效**：权威与公共解析器都指向收信服务
- **传播中**：权威已对、公共 DNS 仍旧；或相反，请稍后重试
- **配置不匹配**：查到的 MX 不是本实例目标
- **未查询到 MX**：还没加记录
- **根域已生效、泛子域未生效**：通配 MX 还没好，普通 \`user@domain\` 可用，随机子域邮箱还不行`
      },
      {
        id: 'domains-wildcard',
        question: '什么时候需要泛域名 MX？',
        answer: `只在需要子域邮箱（\`user@label.example.com\`）时添加 \`*.example.com\` MX。\`*.example.com\` 是 DNS 模式，不是邮箱后缀。根域邮箱只需要 \`@\` 那一条。`
      },
      {
        id: 'domains-port25',
        question: '邮件到不了，是不是没开 25 端口？',
        answer: `公网发信方连接的是 TCP **25**。本地开发默认 SMTP \`:2525\`。生产需防火墙 / 安全组放行 25，或把公网 25 转发到程序端口。还要确认域名 A/AAAA 指向这台服务器。`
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
        answer: `1. \`GET /api/domains/available\` — 读 \`public_domains\` / \`private_domains\`（\`domains\` 只是旧字段）
2. \`POST /api/generate-email\` — 不传 body 则随机公开域
3. 对方发信后循环 \`GET /api/emails/next?email=\`

人类说明：\`GET /api/docs.md\`；给 Agent：\`GET /api/skill.md\`。控制台「API 文档」页还提供试调（需登录）。`
      },
      {
        id: 'api-keys-not-for',
        question: '哪些事 API Key 做不了？',
        answer: `域名添加 / MX 检查、远程连接的创建与同步、Webhook 管理、分享链接的管理型创建，都是网页会话。

API Key 可以：第一方收信、\`generate-email\`（可带 \`share=true\`），以及 \`/api/remote-mail*\` 取远程信。`
      },
      {
        id: 'api-keys-quota',
        question: 'API 额度如何计算？',
        answer: `套餐含 API 日 / 月调用、密钥数量等。响应里可能带 \`usage\`（字符串数字）。公开域名邮箱创建另走账号日额，与 Key 调用次数分开。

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
        answer: `把你已有的 Gmail 或 Outlook 授权给本实例，在控制台分模块管理（Gmail 邮箱管理 / Outlook 邮箱管理），并用 API 按地址取信。

这 **不是** 把 Gmail 变成本地域 MX 邮箱，也不会在 Google / Microsoft 侧创建别名。`
      },
      {
        id: 'remote-connect',
        question: '如何接入？Outlook 需要什么？',
        answer: `在对应模块用 **已登录会话**创建连接或批量导入（单批最多 50，超限 400，不会静默截断）。凭据加密存储，响应只有 \`has_secret\` 一类元数据，**永不回显** secret / refresh token。

Outlook 创建 / 批量通常需要 \`client_id\` 与 refresh token。部分实例提供 Outlook 密码自动换票队列（可能因 MFA / 风控 / 租户策略失败，这是预期情况）。`
      },
      {
        id: 'remote-api',
        question: '自动化怎么读远程邮件？',
        answer: `管理面：\`/api/remote-connections*\`（必须带 \`family=gmail|outlook\`，会话）。

取信面：API Key 调 \`GET /api/remote-mail\`、\`/api/remote-mail/next\`。

**不要**用 \`/api/emails*\`。用 API Key 调连接管理接口会 401。`
      },
      {
        id: 'remote-alias',
        question: '带加号的地址（如 `user+tag@outlook.com`）是什么？',
        answer: `那是 JoveMail **本地查询别名**，用来指向主号连接读信，不是在微软 / 谷歌后台新建的代理地址。产品不会通过 API 创建 Gmail sendAs 或 Microsoft proxyAddresses。`
      },
      {
        id: 'remote-errors',
        question: '连接显示需要重新授权 / 降级？',
        answer: `| 状态 | 含义 | 建议 |
| --- | --- | --- |
| \`reauthorization_required\` | 授权失效（如 refresh 被吊销） | 在控制台重新授权或更新凭据，不要死循环刷 token |
| \`degraded\` | 网络或上游抖动 | 稍后重试同步 |
| \`error\` | 其它已分类失败 | 只看脱敏短文案，不要把原始服务商响应当作用户提示 |

对外 HTTP / LastError / 刷新日志都经过脱敏。`
      },
      {
        id: 'remote-pool-share',
        question: '号池连接可以分享吗？',
        answer: `库存连接不能分享；仅自绑且可管理的连接才能创建远程分享。远程分享的 \`resource_type\` 为 \`remote_connection\`，与第一方 mailbox 分享分开。`
      }
    ]
  },
  {
    slug: 'billing',
    title: '套餐、配额、订单',
    questions: [
      {
        id: 'billing-plans',
        question: '有哪些套餐？价格在哪看？',
        answer: `以实例「套餐定价」页为准（公开页为 \`/pricing\`，结账仍进登录后的控制台 \`#/pricing\`）。

权益按 12 项配额数字或「不限」列出，例如邮箱总数、每日公开邮箱、域名数、API 密钥 / 调用、Webhook、分享链接、远程连接、保留天数、单邮件大小等。各档具体数字以实例在售套餐为准，FAQ 不写死。`
      },
      {
        id: 'billing-unlimited',
        question: '「不限」是什么意思？',
        answer: `该维度配额值为 0（或缺省 / 非正）时，界面显示「不限」。管理员覆盖与套餐之间取有效上限；用户页上的遗留 API 日 / 总帽会与套餐取较小值。`
      },
      {
        id: 'billing-429',
        question: '提示额度用完怎么办？',
        answer: `操作返回 429，\`code=QUOTA_EXHAUSTED\`，带当前维度的 used / limit 和重置时间。可等待重置（公开邮箱等按 **本地自然日**），或登录后升级套餐。升级链接指向 \`#/pricing\`。`
      },
      {
        id: 'billing-pay',
        question: '如何付费？订单多久失效？',
        answer: `在定价页开通（需登录）。待支付订单 **30 分钟**内有效。若走人工转账，到「订单与余额」提交订单号和凭证备注，管理员核销后开通。

季付 / 年付折扣见定价页脚注；到期未续费回落 Free，已有数据不会被清空。`
      },
      {
        id: 'billing-public-mailbox-daily',
        question: '为什么私有域还能建、公开域不能建？',
        answer: `每日公开邮箱额度只约束公开域上的创建；私有域不走这项日额，但仍受邮箱总数等其它维度限制。`
      }
    ]
  },
  {
    slug: 'webhooks-share',
    title: 'Webhook 与分享链接',
    questions: [
      {
        id: 'share-how',
        question: '如何把收件箱给同事看？',
        answer: `两种创建方式：

1. 控制台「分享链接」（会话）选择自己的邮箱；完整 URL 含 share key，**只显示一次**。
2. API Key 调用 \`POST /api/generate-email\` 时 \`share=true\`，响应带 \`access_url\`。

同事打开 \`/share/:token\`，用 share key 解锁。消费端是公开接口，**不要**再塞 API Key。远程连接另有 \`resource_type=remote_connection\` 的分享，不要和本地域 mailbox 混用。`
      },
      {
        id: 'share-revoke',
        question: '撤销或过期后会怎样？',
        answer: `撤销后公共访问立即失效。过期或撤销再访问为 410；key 错误为 401；token 无效为 404。轮换会作废旧 token / key，新完整链接同样只显示一次。`
      },
      {
        id: 'webhook-what',
        question: 'Webhook 做什么？',
        answer: `入站邮件可推送到你的 HTTPS 地址。当前用户可选事件为「收到新邮件」（\`message.received\`）；另有测试事件 \`endpoint.test\`。

范围：全部自有 / 指定域名 / 指定邮箱。「全部自有」只覆盖 **当前账号**事件。管理接口仅网页会话。`
      },
      {
        id: 'webhook-secret',
        question: 'Secret 能再看吗？URL 必须 HTTPS 吗？',
        answer: `创建或轮换后 secret **只显示一次**，服务端不回传明文。目标 URL 默认要求 HTTPS。

投递在后台重试，控制台可看投递记录（pending / delivering / retry / succeeded / failed）。`
      },
      {
        id: 'webhook-not-remote',
        question: '远程 Gmail 来信会打 Webhook 吗？',
        answer: `第一方 MX 入站路径在 spool 处理后入队 webhook。远程平面不按本地域 mailbox 语义折叠进同一套分享 / Webhook。

**不要假设**远程同步会走你为 MX 邮箱配置的 Webhook。远程来信不走第一方 Webhook。`
      }
    ]
  },
  {
    slug: 'troubleshooting',
    title: '排查',
    questions: [
      {
        id: 'ts-no-mail',
        question: '邮箱一直收不到信？',
        answer: `按平面分开查：

- 第一方：MX 是否指向本实例、是否仍在传播、生产是否放行 TCP 25、目标站是否拒收该公开域（换域或改用私有域）、地址是否复制完整。
- 远程：连接是否 \`reauthorization_required\`；是否误用了 \`/api/emails*\`。`
      },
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
| 400 | 参数非法或批量 > 50 | 对照文档；远程导入拆批 |

不要用 \`error\` 字符串做精确匹配（可能本地化）。远程错误只显示脱敏短文案。`
      },
      {
        id: 'ts-wrong-plane',
        question: '远程邮件在收件箱里找不到？',
        answer: `到 Gmail / Outlook 模块查看，或调用 \`/api/remote-mail*\`。第一方收件箱只列本地域 MX 邮件。`
      },
      {
        id: 'ts-dns-devmode',
        question: '本地 `.test` 域名为什么自动通过？',
        answer: `\`DEV_MODE\` 下以 \`.test\` 结尾的域名会标记 MX 已验证，便于开发。生产应关闭，否则存在安全风险。`
      },
      {
        id: 'ts-docs',
        question: '还需要更详细的接口说明？',
        answer: `打开控制台 API 文档，或实例的 \`/api/docs.md\`、\`/api/skill.md\`、\`/api/openapi.json\`。给 AI 时复制 Skill 链接，避免让它猜测隐藏端点。`
      }
    ]
  }
];
