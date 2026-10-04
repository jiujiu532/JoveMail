import { describe, expect, it } from 'vitest';
import zhCN from '../../../locales/zh-CN';
import enUS from '../../../locales/en-US';
import { useAppStore } from '../../../store';
import { auditActionLabel, auditMetadataLabel } from './AdminAuditPage';

describe('auditActionLabel', () => {
  it('labels live billing and cdk actions instead of snake.case', () => {
    useAppStore.setState({ language: 'zh-CN' });
    expect(auditActionLabel('billing.checkout')).toBe(zhCN.admin.auditLogs.actions['billing.checkout']);
    expect(auditActionLabel('cdk.redeem')).toBe(zhCN.admin.auditLogs.actions['cdk.redeem']);
    expect(auditActionLabel('not.a.real.action')).toBe(zhCN.admin.auditLogs.unknownAction);
  });

  it('follows the current language', () => {
    useAppStore.setState({ language: 'en-US' });
    expect(auditActionLabel('feedback.reply')).toBe(enUS.admin.auditLogs.actions['feedback.reply']);
    expect(auditActionLabel('ghost.action')).toBe(enUS.admin.auditLogs.unknownAction);
  });
});

describe('auditMetadataLabel', () => {
  it('does not dump internal drafts onto the table', () => {
    useAppStore.setState({ language: 'zh-CN' });
    expect(auditMetadataLabel('billing.checkout', 'plan=pro duration=monthly amount_cents=9900')).toBe(
      zhCN.admin.auditLogs.metadataHidden
    );
    expect(auditMetadataLabel('api_key.reveal', 'admin user key view')).toBe('');
    expect(auditMetadataLabel('mailbox.create', '')).toBe('');
  });
});
