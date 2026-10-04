import { describe, expect, it } from 'vitest';
import zhCN from '../locales/zh-CN';
import enUS from '../locales/en-US';
import { dnsErrorMessage } from './dnsErrors';

describe('dnsErrorMessage', () => {
  it('maps English contract sentences to the current locale', () => {
    expect(dnsErrorMessage(new Error('display_name and secret are required'), zhCN)).toBe(
      zhCN.dns.errors.displayNameSecretRequired
    );
    expect(dnsErrorMessage(new Error('zone_name is required'), zhCN)).toBe(zhCN.dns.errors.zoneNameRequired);
    expect(dnsErrorMessage(new Error('change set not found'), enUS)).toBe(enUS.dns.errors.changeSetNotFound);
    expect(dnsErrorMessage(new Error('provider request failed'), zhCN)).toBe(zhCN.dns.errors.providerRequestFailed);
  });

  it('falls back without dumping empty toasts', () => {
    expect(dnsErrorMessage('not an error', zhCN)).toBe(zhCN.dns.failed);
    expect(dnsErrorMessage(new Error('sql: no such table'), zhCN)).toBe('sql: no such table');
  });
});
