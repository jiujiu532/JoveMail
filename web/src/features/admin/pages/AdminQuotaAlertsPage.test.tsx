import { describe, expect, it } from 'vitest';
import zhCN from '../../../locales/zh-CN';
import enUS from '../../../locales/en-US';
import { quotaAlertKindLabel } from './AdminQuotaAlertsPage';

describe('quotaAlertKindLabel', () => {
  it('labels users in the current language', () => {
    expect(quotaAlertKindLabel('user', undefined, zhCN)).toBe(zhCN.admin.quotaAlerts.kindUser);
    expect(quotaAlertKindLabel('user', 'ignored', enUS)).toBe(enUS.admin.quotaAlerts.kindUser);
  });

  it('labels API keys and includes the owner when present', () => {
    expect(quotaAlertKindLabel('api_key', undefined, zhCN)).toBe(zhCN.admin.quotaAlerts.kindAPIKey);
    expect(quotaAlertKindLabel('api_key', 'ops@example.com', enUS)).toBe(
      enUS.admin.quotaAlerts.kindAPIKeyWithOwner.replace('{owner}', 'ops@example.com')
    );
  });
});
