import type { BlogPost } from './types';

export const pointMxAtJovemail: BlogPost = {
  slug: 'point-mx-at-jovemail',
  title: '如何把域名 MX 指到 JoveMail',
  date: '2026-09-21',
  readingMinutes: 7,
  tags: ['域名', 'MX', 'DNS'],
  excerpt: '在 DNS 里给根域加一条优先级 10、值为 ExpectedMX（带尾点）的 MX，再在控制台用会话添加域名。可选通配 * 以启用泛子域邮箱。',
  category: '域名',
  locale: 'zh-CN',
  markdown: `# 如何把域名 MX 指到 JoveMail

要把 \`user@your-domain.com\` 收到 JoveMail 实例，关键只有两步：DNS 上的 MX 指向本实例公布的主机名，然后在 **Web 控制台** 添加该域名并等待探测。添加域名是会话端点，**不要**写成「用 API Key 改 DNS」。

---

## 先拿到本实例的 MX 目标

公开安装状态 \`GET /api/install/status\` 会给出 \`config.expected_mx\` 和 \`config.mail_hostname\`。落地页也展示同一套值。把末尾的点去掉后，通常就是你要填进 DNS 的主机，例如 \`mail.example.com\`。

控制台「域名管理」里的指引与探测使用同一目标。下文把它叫做 **ExpectedMX**。

---

## 添加一条 MX：主机 \`@\`，优先级 \`10\`，值带尾点

根域邮箱（\`user@example.com\`）对应的记录是：

| 字段 | 值 |
| --- | --- |
| 类型 | MX |
| 主机 / Name | \`@\` |
| 优先级 | \`10\` |
| 值 | ExpectedMX，**带尾点**，例如 \`mail.example.com.\` |

JoveMail 生成的指引会调用 \`ensureDot\`，保证值以 \`.\` 结尾。不少 DNS 面板会在保存时自动补点；如果面板按「主机名」而不是 FQDN 保存，漏掉尾点可能被理解成相对名，探测就会对不上。

你不需要为每个邮箱各写一条 MX。MX 管的是「这个域的信送到哪台机器」，邮箱本地部分是在 JoveMail 里生成的。

---

## 可选：通配 MX \`*\` 以启用泛子域邮箱

只有需要 \`user@label.example.com\` 这类子域邮箱时，才加第二条：

| 字段 | 值 |
| --- | --- |
| 类型 | MX |
| 主机 / Name | \`*\` |
| 优先级 | \`10\` |
| 值 | 同一个 ExpectedMX（同样带尾点） |

控制台里这对应 wildcard 能力。根域已 verified、但随机子域探测未过时，状态可能是「根域 MX 已生效，通配还在等待」。不要在只想收 \`user@example.com\` 时强行开通配。

---

## 在控制台添加域名并等待探测

登录后打开域名管理，用 **Web 会话** 添加域名。这不是 API Key 自动化面：用 Key 去调会话域名接口会 401。

探测结果里最常见的三种状态：

| 状态 | 含义 |
| --- | --- |
| \`verified\` | 解析到的 MX 已指向 ExpectedMX，根域可以使用 |
| \`propagating\` | 已看到记录，但尚未在探测源上稳定通过（TTL / 多解析器不一致很常见） |
| \`misconfigured\` | 记录存在，但指向了错误主机，或没有满足实例的匹配规则 |

另外还有 \`not_found\`（还查不到 MX）和 \`error\`（探测本身失败）。开发模式下 \`*.test\` 域名可能被直接标记通过，那只适用于本地，不要拿到公网域去套。

私有域名从「已添加」到能被 \`POST /api/generate-email\` 使用，还要等 MX 真正 verified（以及你是否需要通配）。公共域名由实例管理员开放，不走你自己的 DNS。

---

## 常见失败

- **指到了错误主机**：写成邮箱服务商的 MX、旧服务器，或漏了 \`mail.\` 前缀。探测比的是实例配置的 ExpectedMX，不是「随便一台会收 SMTP 的机器」。
- **未加尾点**：\`mail.example.com\` 在部分面板里会变成 \`mail.example.com.example.com\`。对照控制台指引里带点的值。
- **严格 MX（MXStrict）**：实例若开启严格校验，MX 必须精确匹配 ExpectedMX；多出来的无关 MX、或者混了其他主机，更容易变成 \`misconfigured\`。
- **TTL 未扩散**：刚改记录时，有的解析器仍是旧值。状态会在 \`propagating\` 停留一段时间；把 TTL 调低再等几个周期通常比反复保存同一条记录更有效。
- **只改了 A / CNAME**：收信看 MX，不是看网站的 A 记录。网站可以继续指到别的地方。

改完 DNS 后回到控制台手动检查一次 MX。通过后再去生成邮箱；自动化拉信见 [用 API Key 创建邮箱并拉信](/blog/api-key-create-and-poll)。
`
};
