import { describe, expect, it } from 'vitest';
import zhCN from '../locales/zh-CN';
import enUS from '../locales/en-US';
import { parseNonNegativeInteger, validateQuotaForm } from './UsersPage';

describe('validateQuotaForm', () => {
  it('accepts whole numbers including 0', () => {
    expect(
      validateQuotaForm(
        { public_domain_mailbox_limit: '0', user_daily_public_mailbox_limit: '12' },
        zhCN.admin.quotaSettings.invalid
      )
    ).toBe('');
  });

  it('returns the locale message for empty or negative input', () => {
    expect(
      validateQuotaForm(
        { public_domain_mailbox_limit: '', user_daily_public_mailbox_limit: '1' },
        zhCN.admin.quotaSettings.invalid
      )
    ).toBe(zhCN.admin.quotaSettings.invalid);
    expect(
      validateQuotaForm(
        { public_domain_mailbox_limit: '-1', user_daily_public_mailbox_limit: '1' },
        enUS.admin.quotaSettings.invalid
      )
    ).toBe(enUS.admin.quotaSettings.invalid);
  });
});

describe('parseNonNegativeInteger', () => {
  it('parses valid values', () => {
    expect(parseNonNegativeInteger('0', zhCN.admin.quotaSettings.invalid)).toBe(0);
    expect(parseNonNegativeInteger('42', enUS.admin.quotaSettings.invalid)).toBe(42);
  });

  it('throws the locale message for invalid values', () => {
    expect(() => parseNonNegativeInteger('abc', zhCN.admin.quotaSettings.invalid)).toThrow(
      zhCN.admin.quotaSettings.invalid
    );
    expect(() => parseNonNegativeInteger('', enUS.admin.quotaSettings.invalid)).toThrow(
      enUS.admin.quotaSettings.invalid
    );
  });
});
