import { describe, expect, it } from 'vitest';

import { faqSectionsEn } from './en';
import { faqSectionsFor } from './index';
import type { FaqSection } from './types';
import { faqSectionsZh } from './zh';

const EXPECTED_SLUGS = [
  'getting-started',
  'account',
  'mailboxes',
  'domains',
  'api-keys',
  'remote',
  'billing',
  'webhooks-share',
  'troubleshooting'
] as const;

const EXPECTED_QUESTION_IDS: Record<(typeof EXPECTED_SLUGS)[number], string[]> = {
  'getting-started': [
    'getting-started-what',
    'getting-started-two-planes',
    'getting-started-selfhost',
    'getting-started-first-mailbox',
    'getting-started-not-for'
  ],
  account: ['account-register', 'account-password', 'account-passkey', 'account-oauth', 'account-session'],
  mailboxes: [
    'mailboxes-generate',
    'mailboxes-public-vs-private',
    'mailboxes-reuse',
    'mailboxes-next-vs-list',
    'mailboxes-retention'
  ],
  domains: ['domains-add', 'domains-mx', 'domains-status', 'domains-wildcard', 'domains-port25'],
  'api-keys': [
    'api-keys-create',
    'api-keys-header',
    'api-keys-shortest-path',
    'api-keys-not-for',
    'api-keys-quota'
  ],
  remote: ['remote-what', 'remote-connect', 'remote-api', 'remote-alias', 'remote-errors', 'remote-pool-share'],
  billing: ['billing-plans', 'billing-unlimited', 'billing-429', 'billing-pay', 'billing-public-mailbox-daily'],
  'webhooks-share': ['share-how', 'share-revoke', 'webhook-what', 'webhook-secret', 'webhook-not-remote'],
  troubleshooting: ['ts-no-mail', 'ts-http', 'ts-wrong-plane', 'ts-dns-devmode', 'ts-docs']
};

function sectionSlugs(sections: FaqSection[]) {
  return sections.map((section) => section.slug);
}

function questionIds(section: FaqSection) {
  return section.questions.map((question) => question.id);
}

function allText(sections: FaqSection[]) {
  return sections
    .flatMap((section) => [
      section.title,
      ...section.questions.flatMap((question) => [question.question, question.answer])
    ])
    .join('\n');
}

describe('faq content', () => {
  it('zh/en have identical section slug sets in research order', () => {
    expect(sectionSlugs(faqSectionsZh)).toEqual([...EXPECTED_SLUGS]);
    expect(sectionSlugs(faqSectionsEn)).toEqual([...EXPECTED_SLUGS]);
  });

  it('zh/en have identical question id sets per section', () => {
    expect(faqSectionsZh).toHaveLength(faqSectionsEn.length);

    for (let index = 0; index < faqSectionsZh.length; index += 1) {
      const zh = faqSectionsZh[index];
      const en = faqSectionsEn[index];
      expect(en.slug).toBe(zh.slug);
      expect(questionIds(en)).toEqual(questionIds(zh));
      expect(questionIds(zh)).toEqual(EXPECTED_QUESTION_IDS[zh.slug as (typeof EXPECTED_SLUGS)[number]]);
      expect(new Set(questionIds(zh)).size).toBe(zh.questions.length);
    }
  });

  it('faqSectionsFor selects the matching locale modules', () => {
    expect(faqSectionsFor('zh-CN')).toBe(faqSectionsZh);
    expect(faqSectionsFor('en-US')).toBe(faqSectionsEn);
  });

  it('includes a remote chapter and does not hardcode plan prices or secrets', () => {
    const remoteZh = faqSectionsZh.find((section) => section.slug === 'remote');
    const remoteEn = faqSectionsEn.find((section) => section.slug === 'remote');
    expect(remoteZh?.questions.some((question) => question.id === 'remote-what')).toBe(true);
    expect(remoteEn?.questions.some((question) => question.id === 'remote-what')).toBe(true);

    const blob = `${allText(faqSectionsZh)}\n${allText(faqSectionsEn)}`;
    expect(blob).not.toMatch(/yyds|hlool|gptmail/i);
    expect(blob).not.toMatch(/SECRET_ENCRYPTION_KEY/);
    expect(blob).not.toMatch(/key-jovemail-[A-Za-z0-9]{12,}/);
    expect(blob).not.toMatch(/\$\d+/);
    expect(blob).not.toMatch(/¥\d+/);
  });

  it('states attachment storage and that remote mail skips first-party webhooks', () => {
    const retentionZh = faqSectionsZh
      .find((section) => section.slug === 'mailboxes')
      ?.questions.find((question) => question.id === 'mailboxes-retention')?.answer;
    const retentionEn = faqSectionsEn
      .find((section) => section.slug === 'mailboxes')
      ?.questions.find((question) => question.id === 'mailboxes-retention')?.answer;
    expect(retentionZh).toMatch(/存储根/);
    expect(retentionZh).not.toMatch(/附件不会保存/);
    expect(retentionEn).toMatch(/storage root/i);
    expect(retentionEn).not.toMatch(/attachments are not stored/i);

    const webhookZh = faqSectionsZh
      .find((section) => section.slug === 'webhooks-share')
      ?.questions.find((question) => question.id === 'webhook-not-remote')?.answer;
    const webhookEn = faqSectionsEn
      .find((section) => section.slug === 'webhooks-share')
      ?.questions.find((question) => question.id === 'webhook-not-remote')?.answer;
    expect(webhookZh).toMatch(/不走第一方 Webhook/);
    expect(webhookEn).toMatch(/does not go through first-party webhooks/i);
  });
});
