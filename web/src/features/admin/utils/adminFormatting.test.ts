import { describe, expect, it } from 'vitest';
import zhCN from '../../../locales/zh-CN';
import enUS from '../../../locales/en-US';
import { useAppStore } from '../../../store';
import { configRisks, queryErrorMessage } from './adminFormatting';

describe('queryErrorMessage', () => {
  it('maps stable contract sentences instead of dumping them', () => {
    useAppStore.setState({ language: 'zh-CN' });
    expect(queryErrorMessage(new Error('api route not found'), zhCN.admin.auditLogs.empty)).toBe(zhCN.common.loadFailed);
    expect(queryErrorMessage(new Error('Internal Server Error'), zhCN.admin.quotaAlerts.empty)).toBe(zhCN.common.loadFailed);
    expect(queryErrorMessage(new Error('sql: no such table'), zhCN.admin.quotaAlerts.empty)).toBe(zhCN.admin.quotaAlerts.empty);
    expect(queryErrorMessage('not an error', zhCN.admin.quotaAlerts.empty)).toBe(zhCN.admin.quotaAlerts.empty);
  });

  it('follows the current language', () => {
    useAppStore.setState({ language: 'en-US' });
    expect(queryErrorMessage(new Error('api route not found'), enUS.admin.auditLogs.empty)).toBe(enUS.common.loadFailed);
  });
});

describe('configRisks', () => {
  it('does not treat failed domains as a config risk', () => {
    useAppStore.setState({ language: 'zh-CN' });
    expect(configRisks({
      messages: 0,
      active_domains: 1,
      failed_domains: 3,
      api_usage_today: 0
    })).toEqual([]);
    expect(configRisks({
      messages: 0,
      active_domains: 1,
      failed_domains: 0,
      api_usage_today: 0,
      dev_mode: true
    })).toEqual([{
      level: 'warning',
      title: zhCN.admin.risk.devMode,
      desc: zhCN.admin.risk.devModeDesc
    }]);
  });
});
