import type { FaqSection } from './types';

export const faqSectionsEn: FaqSection[] = [
  {
    slug: 'getting-started',
    title: 'Getting started',
    questions: [
      {
        id: 'getting-started-what',
        question: 'What is JoveMail?',
        answer: `JoveMail is an operations mail console: sign in, generate a mailbox, and poll verification mail with an API key.

The same workspace can also read connected Gmail / Outlook, but that is a separate **remote** plane and is never mixed with first-party mail.`
      },
      {
        id: 'getting-started-two-planes',
        question: 'How is local-domain mail different from Gmail/Outlook?',
        answer: `| Plane | How you read mail |
| --- | --- |
| First-party / local domain | Console inbox, or \`GET /api/emails*\` / \`/api/emails/next\` |
| Remote | Console Gmail/Outlook pages, or \`GET /api/remote-mail*\` |

Remote messages carry \`remote_connection_id\`. Do not use \`/api/emails*\` to read Gmail/Outlook.`
      },
      {
        id: 'getting-started-first-mailbox',
        question: 'What should I do first after signing up?',
        answer: `Sign in, generate a mailbox (a public domain, or a private domain already connected in the console), then create an API key and poll \`GET /api/emails/next\`.

Private domains are connected in the console, not with an API key.`
      },
      {
        id: 'getting-started-not-for',
        question: 'What must I not use it for?',
        answer: `Use it for development, automated intake, and necessary notifications. It is not a no-login temp mailbox generator: you need an account or an API key to create addresses and fetch mail.

Do not use it for spam, phishing, fraud, bypassing access controls, or bulk-trading third-party accounts. JoveMail does not create sendAs / proxy addresses on the Gmail or Outlook provider side.`
      }
    ]
  },
  {
    slug: 'account',
    title: 'Account and sign-in',
    questions: [
      {
        id: 'account-register',
        question: 'How do I register? Why is registration sometimes closed?',
        answer: `The instance admin controls this. When open registration is off, email signup and first-time third-party account creation are rejected. Existing accounts can still sign in.

Some instances only offer third-party login, or require an email verification code first.`
      },
      {
        id: 'account-password',
        question: 'What are the password rules?',
        answer: `At least 8 characters. Email signup usually requires an email verification code. Human checks may be a text captcha or Cloudflare Turnstile.`
      },
      {
        id: 'account-session',
        question: 'How is a session different from an API key?',
        answer: `Browser sign-in uses the \`jovemail_session\` cookie for console work.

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
        answer: `In the inbox, pick a domain (or a random public domain) and generate. You can set a custom prefix. Types are “normal” (\`user@example.com\`) and “wildcard subdomain” (\`user@label.example.com\`).

If no domain is available, ask an admin to open a public domain, or add your own in the console.`
      },
      {
        id: 'mailboxes-public-vs-private',
        question: 'How do public-domain mailboxes differ from private-domain ones?',
        answer: `Public and private domains share the same holding, daily creation and batch limits across the console and all API keys.

Private domain creation is free. Public domain orders use plan coverage, balance, or plan first with the balance covering the rest. Coverage resets on the first of each month.`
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
        answer: `Mail and attachments are stored under the instance storage root and cleaned up according to the plan’s mailbox retention days.

When a paid plan lapses back to Free, quotas are recalculated, but existing data is not wiped immediately.`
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

Do not put the key in the URL query. Use your instance’s base URL. There is no single official API hostname to assume.`
      },
      {
        id: 'api-keys-shortest-path',
        question: 'What is the shortest call path?',
        answer: `1. \`GET /api/domains/available\`
2. \`POST /api/generate-email\` (omit the body to pick a random public domain)
3. After the other side sends mail, loop \`GET /api/emails/next?email=\`

Human docs: \`/docs\` or \`GET /api/docs.md\`. For agents: \`GET /api/skill.md\`.`
      },
      {
        id: 'api-keys-not-for',
        question: 'What can an API key not do?',
        answer: `Adding domains, creating and syncing remote connections, managing webhooks, and admin-style share-link creation are all web-session operations.

An API key **can** fetch first-party mail, call \`generate-email\` (optionally with \`share=true\`), and read remote mail via \`/api/remote-mail*\`.`
      },
      {
        id: 'api-keys-quota',
        question: 'How is API quota counted?',
        answer: `Plans include daily / monthly API calls and key count. Responses may include \`usage\`. All keys share the account’s daily and monthly limits and call wallet. Each successful metered query or accepted request counts once, including empty and batch results. Console actions use no API calls.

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
        answer: `You authorize an existing Gmail or Outlook account to this instance, manage it in a dedicated console module, and fetch mail by address via the API.

This does not turn Gmail into a local-domain mailbox, and it does not create aliases on the Google / Microsoft side.`
      },
      {
        id: 'remote-api',
        question: 'How do I read remote mail from automation?',
        answer: `Connections are created in the console. Call \`GET /api/remote-mail\` and \`/api/remote-mail/next\` with an API key.

**Do not** use \`/api/emails*\`. Calling connection-management APIs with an API key returns 401.`
      },
      {
        id: 'remote-alias',
        question: 'What is a plus-address such as `user+tag@outlook.com`?',
        answer: `That is a **local query alias** in JoveMail. It points at the primary connection so you can read mail. It is not a proxy address created in the Microsoft / Google admin console. The product does not create Gmail sendAs or Microsoft proxyAddresses via API.`
      }
    ]
  },
  {
    slug: 'billing',
    title: 'Plans and quotas',
    questions: [
      {
        id: 'billing-plans',
        question: 'Which plans exist, and where are prices?',
        answer: `Use the instance pricing page (public pathname \`/pricing\`; checkout still happens in the signed-in console at \`/app/pricing\`).

Benefits are quota numbers or “Unlimited”. Exact figures come from the plans this instance is selling; this FAQ does not hard-code them.`
      },
      {
        id: 'billing-429',
        question: 'What should I do when quota is exhausted?',
        answer: `The call returns 429 with \`code=QUOTA_EXHAUSTED\`, plus used / limit for that dimension and a reset time. Wait for the reset (domain mailbox creation follows the **local calendar day** of the site) or sign in and upgrade. The upgrade link points at \`/app/pricing\`.`
      },
      {
        id: 'billing-public-mailbox-daily',
        question: 'Why can I still create on a private domain but not a public one?',
        answer: `Private domain creation is free. Public supply may be paused or plan coverage exhausted. Paying from your balance still requires room under the holding and daily creation limits.`
      }
    ]
  },
  {
    slug: 'webhooks-share',
    title: 'Share links',
    questions: [
      {
        id: 'share-how',
        question: 'How do I let a colleague see an inbox?',
        answer: `Call \`POST /api/generate-email\` with an API key and \`share=true\`; the response includes \`access_url\`. The console can also create a share link.

They open \`/share/:token\` and unlock it with the share key. The consumer API is public. **Do not** also send an API key.`
      },
      {
        id: 'share-revoke',
        question: 'What happens after revoke or expiry?',
        answer: `Public access stops immediately after revoke. Visiting an expired or revoked share returns 410; a wrong key returns 401; a bad token returns 404.`
      },
      {
        id: 'webhook-not-remote',
        question: 'Does remote Gmail mail fire my webhook?',
        answer: `Remote mail does not go through first-party webhooks. Do not assume a remote sync will hit the webhook you configured for a first-party mailbox.`
      }
    ]
  },
  {
    slug: 'troubleshooting',
    title: 'Troubleshooting',
    questions: [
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
| 400 | Bad params | Check the docs |

Do not match on the \`error\` string (it may be localized).`
      },
      {
        id: 'ts-wrong-plane',
        question: 'I cannot find remote mail in the inbox?',
        answer: `Open the Gmail / Outlook module, or call \`/api/remote-mail*\`. The first-party inbox only lists local-domain mail.`
      },
      {
        id: 'ts-docs',
        question: 'Where is the full API reference?',
        answer: `Open public \`/docs\`, or this instance’s \`/api/docs.md\`, \`/api/skill.md\`, and \`/api/openapi.json\`. When briefing an AI, paste the Skill URL so it does not invent hidden endpoints.`
      }
    ]
  }
];
