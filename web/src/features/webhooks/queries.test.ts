import { describe, expect, it } from 'vitest';
import zhCN from '../../locales/zh-CN';
import enUS from '../../locales/en-US';
import { formFromEndpoint, validateWebhookForm, webhookErrorMessage, type WebhookValidationMessages } from './queries';

function messagesOf(text: typeof zhCN): WebhookValidationMessages {
  return {
    nameRequired: text.webhooks.nameRequired,
    urlRequired: text.webhooks.urlRequired,
    urlInvalid: text.webhooks.urlInvalid,
    urlHttps: text.webhooks.urlHttps,
    urlHostBlocked: text.webhooks.urlHostBlocked,
    eventRequired: text.webhooks.eventRequired,
    domainIdRequired: text.webhooks.domainIdRequired,
    mailboxIdRequired: text.webhooks.mailboxIdRequired
  };
}

function form(overrides: Partial<ReturnType<typeof formFromEndpoint>> = {}) {
  return { ...formFromEndpoint(), name: 'hook', url: 'https://example.com/jovemail/webhook', ...overrides };
}

describe('validateWebhookForm', () => {
  const zh = messagesOf(zhCN);

  it('blocks empty name and URL before submit', () => {
    const errors = validateWebhookForm(formFromEndpoint(), zh);
    expect(errors.name).toBe(zh.nameRequired);
    expect(errors.url).toBe(zh.urlRequired);
  });

  it('rejects http URLs with the HTTPS copy', () => {
    expect(validateWebhookForm(form({ url: 'http://example.com/hook' }), zh).url).toBe(zh.urlHttps);
  });

  it('rejects localhost and private hosts with the blocked-host copy', () => {
    expect(validateWebhookForm(form({ url: 'https://localhost/hook' }), zh).url).toBe(zh.urlHostBlocked);
    expect(validateWebhookForm(form({ url: 'https://127.0.0.1/hook' }), zh).url).toBe(zh.urlHostBlocked);
    expect(validateWebhookForm(form({ url: 'https://192.168.1.8/hook' }), zh).url).toBe(zh.urlHostBlocked);
  });

  it('rejects userinfo and empty host as invalid URL', () => {
    expect(validateWebhookForm(form({ url: 'https://user:pass@example.com/hook' }), zh).url).toBe(zh.urlInvalid);
    expect(validateWebhookForm(form({ url: 'not a url' }), zh).url).toBe(zh.urlInvalid);
  });

  it('accepts a public HTTPS URL with a name', () => {
    expect(validateWebhookForm(form(), zh)).toEqual({});
  });
});

describe('webhookErrorMessage', () => {
  it('maps English API contract errors to Chinese copy', () => {
    const zh = messagesOf(zhCN);
    expect(webhookErrorMessage('url is required', zh)).toBe(zh.urlRequired);
    expect(webhookErrorMessage('invalid url', zh)).toBe(zh.urlInvalid);
    expect(webhookErrorMessage('webhook url must use https', zh)).toBe(zh.urlHttps);
    expect(webhookErrorMessage('webhook host is not allowed', zh)).toBe(zh.urlHostBlocked);
    expect(webhookErrorMessage('webhook host address is not allowed', zh)).toBe(zh.urlHostBlocked);
    expect(webhookErrorMessage('webhook url must not include userinfo', zh)).toBe(zh.urlInvalid);
  });

  it('maps the same English contract to English copy', () => {
    const en = messagesOf(enUS);
    expect(webhookErrorMessage('url is required', en)).toBe(en.urlRequired);
    expect(webhookErrorMessage('webhook url must use https', en)).toBe(en.urlHttps);
    expect(webhookErrorMessage('webhook host is not allowed', en)).toBe(en.urlHostBlocked);
  });

  it('keeps unknown messages intact', () => {
    expect(webhookErrorMessage('rate limited', messagesOf(zhCN))).toBe('rate limited');
  });
});
