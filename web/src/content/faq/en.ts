import type { FaqSection } from './types';

export const faqSectionsEn: FaqSection[] = [
  {
    slug: 'getting-started',
    title: 'Getting started',
    questions: [
      {
        id: 'getting-started-what',
        question: 'What is JoveMail?',
        answer: `JoveMail is a self-hosted disposable / operations mail console. It puts domain MX intake, test mailboxes, API keys, webhooks, and user quotas in one workspace.

The same workspace can also manage connected Gmail / Outlook accounts, but that is a separate **remote** plane and is never mixed with first-party domain mail.`
      },
      {
        id: 'getting-started-two-planes',
        question: 'How is local-domain mail different from Gmail/Outlook?',
        answer: `| Plane | Meaning | How you read mail |
| --- | --- | --- |
| First-party / local domain | Your domain MX points at this instance; SMTP inbound is stored locally | Console inbox, or \`GET /api/emails*\` / \`/api/emails/next\` |
| Remote | An authorized Gmail / Outlook connection | Console Gmail/Outlook pages, or \`GET /api/remote-mail*\` |

Remote messages carry \`remote_connection_id\`. Do not use \`/api/emails*\` to read Gmail/Outlook, and do not invent local Domain or Mailbox rows for remote accounts.`
      },
      {
        id: 'getting-started-selfhost',
        question: 'Can I self-host it?',
        answer: `Yes. The repository is open source. Run the binary directly or use Docker Compose. Local defaults are HTTP \`:3000\`, SMTP \`:2525\`, and SQLite \`storage/jovemail.db\`.

The first visit to an uninstalled instance opens the setup wizard for the admin account, database, public site URL, and mail hostname.`
      },
      {
        id: 'getting-started-first-mailbox',
        question: 'What should I do first after signing up?',
        answer: `Sign in → generate a mailbox in the inbox (a public domain or one of your verified domains) → create an API key when you need automation.

Some instances require you to add and verify a public domain before you can create mailboxes on shared public domains. If onboarding is enabled, it walks through Domain → Mailbox → API Key → Docs.`
      },
      {
        id: 'getting-started-not-for',
        question: 'What must I not use it for?',
        answer: `Use it for development, automated intake, internal domain mail, and necessary notifications.

Do not use it for spam, phishing, fraud, attacks, bypassing access controls, evading third-party rules, bulk-creating or trading third-party accounts, or other illegal activity. JoveMail **does not** create sendAs / proxy addresses on the Gmail or Outlook provider side.`
      }
    ]
  },
  {
    slug: 'account',
    title: 'Account, sign-in, passkeys, OAuth',
    questions: [
      {
        id: 'account-register',
        question: 'How do I register? Why is registration sometimes closed?',
        answer: `The instance admin controls this. **Open registration** is the master switch: when it is off, email signup and first-time GitHub / Linux.do account creation are rejected. Existing accounts can still sign in.

Email-and-password signup also needs a separate admin toggle, and the outbound mail channel must pass a test first — otherwise the page says registration is “coming soon”. Some instances only offer third-party login.`
      },
      {
        id: 'account-password',
        question: 'What are the password rules?',
        answer: `At least 8 characters. Email signup usually requires an email verification code. Human checks may be a text captcha or Cloudflare Turnstile (when Turnstile is on, the text captcha is hidden).`
      },
      {
        id: 'account-passkey',
        question: 'What is a passkey, and how do I enable it?',
        answer: `Passkeys use WebAuthn. You can sign in with fingerprint, face unlock, or a hardware key — no password to remember.

An admin must enable passkeys under Login settings; you bind one in your profile. If they are off, the profile page says the admin has not enabled passkey login.`
      },
      {
        id: 'account-oauth',
        question: 'Which third-party logins are supported?',
        answer: `The console can currently configure **GitHub** and **Linux.do**. Once enabled, they appear on the login page.

Creating an account with a third-party provider for the first time still follows the open-registration switch; already-linked accounts are unaffected. You can link or unlink them in your profile.`
      },
      {
        id: 'account-session',
        question: 'How is a session different from an API key?',
        answer: `Browser sign-in uses the \`jovemail_session\` cookie for console work: domains, remote-connection management, webhooks, and share-link administration.

Scripts use the \`X-API-Key\` request header. Calling a session-only endpoint with an API key returns 401.`
      }
    ]
  },
  {
    slug: 'mailboxes',
    title: 'Mailboxes',
    questions: [
      {
        id: 'mailboxes-generate',
        question: 'How do I generate a mailbox?',
        answer: `In the inbox, pick a domain (or a random public domain) and generate. You can set a custom prefix. Types are “normal” (\`user@example.com\`) and “wildcard subdomain” (\`user@label.example.com\`; leave the label empty to auto-generate).

If no domain is available, add your own under Domain management, or ask an admin to open a public domain.`
      },
      {
        id: 'mailboxes-public-vs-private',
        question: 'How do public-domain mailboxes differ from private-domain ones?',
        answer: `Public domains are shared by instance policy. Creating one counts against your **daily public-mailbox quota** (console and API keys both count).

A private domain is one you verified yourself. It is not limited by that daily quota, but it still follows plan caps such as total mailboxes. The instance may require you to verify at least one public domain before using someone else’s public domain.`
      },
      {
        id: 'mailboxes-reuse',
        question: 'Why did I get an old address back?',
        answer: `If the same owner generates a mailbox that already exists, the API may return HTTP 200 with \`reuse=true\` instead of creating a new one. The console also says it reused an existing mailbox.`
      },
      {
        id: 'mailboxes-next-vs-list',
        question: 'What is the difference between polling unread mail and browsing history?',
        answer: `- \`GET /api/emails/next?email=\`: returns the latest unread message and **marks it read**. If none, \`has_email=false\`. Use this for verification codes.
- \`GET /api/emails\`: paginated history; **does not** change read state. Use this for human browsing.

For verification codes, poll about every 3 seconds for up to ~120 seconds. For remote addresses, use \`/api/remote-mail/next\` instead.`
      },
      {
        id: 'mailboxes-retention',
        question: 'How long is mail kept?',
        answer: `Mail and attachments are stored under the instance storage root and cleaned up according to the plan’s mailbox retention days. The instance also purges audit / activity / webhook-delivery records by its own settings.

When a paid plan lapses back to Free, quotas are recalculated, but existing data is not wiped immediately — long-term retention still follows the plan and instance cleanup jobs.`
      }
    ]
  },
  {
    slug: 'domains',
    title: 'Custom domains, MX, DNS',
    questions: [
      {
        id: 'domains-add',
        question: 'How do I add my own domain?',
        answer: `In Domain management, add \`example.com\` (or \`*.example.com\` to manage by parent domain and allow arbitrary subdomain mailboxes). You can add one at a time, or up to 50 in a batch.

Adding domains and checking MX uses a **signed-in session**. An API key cannot replace it.`
      },
      {
        id: 'domains-mx',
        question: 'How should I set MX records?',
        answer: `Point the domain’s MX at this instance’s mail host (\`EXPECTED_MX\` / \`MAIL_HOSTNAME\` from install; the landing page shows the MX address). Recommended:

- Host \`@\`, type MX, priority **10**, value = the mail host (with a trailing dot, e.g. \`mail.example.com.\`)
- Add the same MX on host \`*\` only if you need \`user@any.example.com\``
      },
      {
        id: 'domains-status',
        question: 'Why does it stay on propagating / not ready?',
        answer: `DNS is cached. Common states:

- **Verified**: both authoritative and public resolvers point at this mail service
- **Propagating**: authority is correct but public DNS is stale, or the reverse — retry later
- **Misconfigured**: the MX that was found is not this instance’s target
- **MX not found**: the record is missing
- **Apex verified, wildcard pending**: catch-all MX is not ready; normal \`user@domain\` works, random subdomain mailboxes do not yet`
      },
      {
        id: 'domains-wildcard',
        question: 'When do I need a wildcard MX?',
        answer: `Add a \`*.example.com\` MX only when you need subdomain mailboxes (\`user@label.example.com\`). \`*.example.com\` is a DNS pattern, not a mailbox suffix. Apex mailboxes only need the \`@\` record.`
      },
      {
        id: 'domains-port25',
        question: 'Mail never arrives — is port 25 closed?',
        answer: `Public senders connect to TCP **25**. Local development defaults to SMTP \`:2525\`. In production, open 25 on the firewall / security group, or forward public 25 to the process port. Also confirm the domain’s A/AAAA records point at this server.`
      }
    ]
  },
  {
    slug: 'api-keys',
    title: 'API keys and automation',
    questions: [
      {
        id: 'api-keys-create',
        question: 'How do I create an API key? Can I see the plaintext again?',
        answer: `Create it under API Keys in the console. The full secret looks like \`key-jovemail-…\` and is **shown only once** (the list later shows the prefix only).

Copy it immediately; if you lose it, rotate or create a new one. The server stores a hash only.`
      },
      {
        id: 'api-keys-header',
        question: 'How do I send the key?',
        answer: `\`\`\`
X-API-Key: YOUR_KEY
\`\`\`

Do not put the key in the URL query. Use your instance’s base URL — there is no single official API hostname to assume.`
      },
      {
        id: 'api-keys-shortest-path',
        question: 'What is the shortest call path?',
        answer: `1. \`GET /api/domains/available\` — read \`public_domains\` / \`private_domains\` (\`domains\` is a legacy field)
2. \`POST /api/generate-email\` — omit the body to pick a random public domain
3. After the other side sends mail, loop \`GET /api/emails/next?email=\`

Human docs: \`GET /api/docs.md\`. For agents: \`GET /api/skill.md\`. The console API Docs page also has a try-it workspace (sign-in required).`
      },
      {
        id: 'api-keys-not-for',
        question: 'What can an API key not do?',
        answer: `Adding domains / checking MX, creating and syncing remote connections, managing webhooks, and admin-style share-link creation are all web-session operations.

An API key **can** fetch first-party mail, call \`generate-email\` (optionally with \`share=true\`), and read remote mail via \`/api/remote-mail*\`.`
      },
      {
        id: 'api-keys-quota',
        question: 'How is API quota counted?',
        answer: `Plans include daily / monthly API calls and key count. Responses may include \`usage\` (numeric strings). Creating a public-domain mailbox uses a separate per-account daily quota, not the key call counter.

Over the limit: HTTP 429, \`code=QUOTA_EXHAUSTED\`.`
      }
    ]
  },
  {
    slug: 'remote',
    title: 'Remote Gmail / Outlook',
    questions: [
      {
        id: 'remote-what',
        question: 'What is a remote mailbox?',
        answer: `You authorize an existing Gmail or Outlook account to this instance, manage it in a dedicated console module (Gmail mailboxes / Outlook mailboxes), and fetch mail by address via the API.

This does **not** turn Gmail into a local MX mailbox, and it does not create aliases on the Google / Microsoft side.`
      },
      {
        id: 'remote-connect',
        question: 'How do I connect? What does Outlook need?',
        answer: `In the matching module, create a connection or batch-import with a **signed-in session** (max 50 per batch; over the limit returns 400, never a silent truncate). Credentials are stored encrypted. Responses only expose metadata such as \`has_secret\` — they **never** echo the secret or refresh token.

Outlook create / batch usually needs a \`client_id\` and refresh token. Some instances offer an Outlook password auto-exchange queue (MFA, risk checks, or tenant policy can fail — that is expected).`
      },
      {
        id: 'remote-api',
        question: 'How do I read remote mail from automation?',
        answer: `Management: \`/api/remote-connections*\` (must include \`family=gmail|outlook\`, session).

Fetch: call \`GET /api/remote-mail\` and \`/api/remote-mail/next\` with an API key.

**Do not** use \`/api/emails*\`. Calling connection-management APIs with an API key returns 401.`
      },
      {
        id: 'remote-alias',
        question: 'What is a plus-address such as `user+tag@outlook.com`?',
        answer: `That is a **local query alias** in JoveMail. It points at the primary connection so you can read mail — it is not a proxy address created in the Microsoft / Google admin console. The product does not create Gmail sendAs or Microsoft proxyAddresses via API.`
      },
      {
        id: 'remote-errors',
        question: 'The connection says reauthorization required / degraded?',
        answer: `| Status | Meaning | What to do |
| --- | --- | --- |
| \`reauthorization_required\` | Authorization is dead (for example the refresh token was revoked) | Reauthorize or update credentials in the console; do not loop-refresh the token |
| \`degraded\` | Network or upstream blip | Retry sync later |
| \`error\` | Another classified failure | Trust the short sanitized copy; do not surface raw provider responses |

Outbound HTTP, LastError, and refresh logs are all sanitized.`
      },
      {
        id: 'remote-pool-share',
        question: 'Can a pool connection be shared?',
        answer: `Inventory (pool) connections cannot be shared. Only self-bound, manageable connections can create a remote share. Remote shares use \`resource_type=remote_connection\` and stay separate from first-party mailbox shares.`
      }
    ]
  },
  {
    slug: 'billing',
    title: 'Plans, quotas, orders',
    questions: [
      {
        id: 'billing-plans',
        question: 'Which plans exist, and where are prices?',
        answer: `Use the instance pricing page (public pathname \`/pricing\`; checkout still happens in the signed-in console at \`#/pricing\`).

Benefits are the 12 quota numbers or “Unlimited” — total mailboxes, daily public mailboxes, domains, API keys / calls, webhooks, share links, remote connections, retention days, per-message size, and so on. Exact figures come from the plans this instance is selling; this FAQ does not hard-code them.`
      },
      {
        id: 'billing-unlimited',
        question: 'What does “Unlimited” mean?',
        answer: `When that dimension’s quota is 0 (or missing / non-positive), the UI shows “Unlimited”. Effective limits take the tighter of admin overrides and the plan; leftover per-user API daily / total caps are also min’d with the plan.`
      },
      {
        id: 'billing-429',
        question: 'What should I do when quota is exhausted?',
        answer: `The call returns 429 with \`code=QUOTA_EXHAUSTED\`, plus used / limit for that dimension and a reset time. Wait for the reset (public mailboxes use the **local calendar day**) or sign in and upgrade. The upgrade link points at \`#/pricing\`.`
      },
      {
        id: 'billing-pay',
        question: 'How do I pay, and when do orders expire?',
        answer: `Start from the pricing page (sign-in required). Unpaid orders stay valid for **30 minutes**. For a manual transfer, open Orders & balance, submit the order number and a proof note; an admin fulfills it.

Quarterly / yearly discounts are in the pricing footnote. If you do not renew, you fall back to Free; existing data is not deleted.`
      },
      {
        id: 'billing-public-mailbox-daily',
        question: 'Why can I still create on a private domain but not a public one?',
        answer: `The daily public-mailbox quota only limits creates on public domains. Private domains skip that daily cap, but they still follow other dimensions such as total mailboxes.`
      }
    ]
  },
  {
    slug: 'webhooks-share',
    title: 'Webhooks and share links',
    questions: [
      {
        id: 'share-how',
        question: 'How do I let a colleague see an inbox?',
        answer: `Two ways to create a share:

1. Console Share links (session): pick one of your mailboxes. The full URL includes the share key and is **shown only once**.
2. API key \`POST /api/generate-email\` with \`share=true\`; the response includes \`access_url\`.

They open \`/share/:token\` and unlock it with the share key. The consumer API is public — **do not** also send an API key. Remote connections have a separate share with \`resource_type=remote_connection\`; do not mix it with a local mailbox share.`
      },
      {
        id: 'share-revoke',
        question: 'What happens after revoke or expiry?',
        answer: `Public access stops immediately after revoke. Visiting an expired or revoked share returns 410; a wrong key returns 401; a bad token returns 404. Rotating invalidates the old token / key; the new full link is also shown only once.`
      },
      {
        id: 'webhook-what',
        question: 'What do webhooks do?',
        answer: `Inbound mail can be posted to your HTTPS URL. The user-selectable event today is “new message received” (\`message.received\`); there is also a test event \`endpoint.test\`.

Scope: all owned / one domain / one mailbox. “All owned” covers **the current account** only. Management APIs are session-only.`
      },
      {
        id: 'webhook-secret',
        question: 'Can I see the secret again? Must the URL be HTTPS?',
        answer: `After create or rotate, the secret is **shown only once**; the server never returns plaintext later. Target URLs must be HTTPS by default.

Deliveries retry in the background. The console shows delivery records (pending / delivering / retry / succeeded / failed).`
      },
      {
        id: 'webhook-not-remote',
        question: 'Does remote Gmail mail fire my webhook?',
        answer: `First-party MX intake enqueues a webhook after spool processing. The remote plane is not folded into the same first-party share / webhook semantics.

**Do not assume** a remote sync will hit the webhook you configured for an MX mailbox. Remote mail does not go through first-party webhooks.`
      }
    ]
  },
  {
    slug: 'troubleshooting',
    title: 'Troubleshooting',
    questions: [
      {
        id: 'ts-no-mail',
        question: 'Why is the mailbox not receiving mail?',
        answer: `Debug by plane:

- First-party: does MX point here, is it still propagating, is TCP 25 open in production, is the sender rejecting that public domain (switch domain or use a private one), and did you copy the full address?
- Remote: is the connection \`reauthorization_required\`? Did you accidentally call \`/api/emails*\`?`
      },
      {
        id: 'ts-http',
        question: 'The API returned 401 / 403 / 404 / 410 / 429?',
        answer: `| HTTP | Typical cause | What to do |
| --- | --- | --- |
| 401 | Bad/missing API key; bad share key; dead session | Check \`X-API-Key\` or sign in; shares use query \`key\` |
| 403 | Signed in but not the resource owner | Do not guess another account’s IDs |
| 404 | Missing, or outside your visibility; IDs do not cross planes | List first |
| 410 | Share expired or revoked | Create a new one |
| 429 | Rate limit or quota exhausted | Slow down; inspect \`usage\` / \`quota\` |
| 400 | Bad params or batch > 50 | Check the docs; split remote imports |

Do not match on the \`error\` string (it may be localized). Remote failures only show a short sanitized message.`
      },
      {
        id: 'ts-wrong-plane',
        question: 'I cannot find remote mail in the inbox?',
        answer: `Open the Gmail / Outlook module, or call \`/api/remote-mail*\`. The first-party inbox only lists local-domain MX mail.`
      },
      {
        id: 'ts-dns-devmode',
        question: 'Why do local `.test` domains verify automatically?',
        answer: `In \`DEV_MODE\`, domains ending in \`.test\` are marked MX-verified for development. Turn that off in production — leaving it on is a security risk.`
      },
      {
        id: 'ts-docs',
        question: 'Where is the full API reference?',
        answer: `Open console API Docs, or this instance’s \`/api/docs.md\`, \`/api/skill.md\`, and \`/api/openapi.json\`. When briefing an AI, paste the Skill URL so it does not invent hidden endpoints.`
      }
    ]
  }
];
