import { describe, expect, it } from 'vitest';
import zhCN from '../../../locales/zh-CN';
import enUS from '../../../locales/en-US';
import { useAppStore } from '../../../store';
import { auditActionLabel, auditMetadataLabel } from './AdminAuditPage';

describe('auditActionLabel', () => {
  it('labels live billing, governance, settings, and cdk actions instead of snake.case', () => {
    useAppStore.setState({ language: 'zh-CN' });
    expect(auditActionLabel('billing.checkout')).toBe(zhCN.admin.auditLogs.actions['billing.checkout']);
    expect(auditActionLabel('cdk.redeem')).toBe(zhCN.admin.auditLogs.actions['cdk.redeem']);
    expect(auditActionLabel('user.authorization')).toBe(zhCN.admin.auditLogs.actions['user.authorization']);
    expect(auditActionLabel('registration_settings.patch')).toBe(zhCN.admin.auditLogs.actions['registration_settings.patch']);
    expect(auditActionLabel('login_security.patch')).toBe(zhCN.admin.auditLogs.actions['login_security.patch']);
    expect(auditActionLabel('billing_rules.patch')).toBe(zhCN.admin.auditLogs.actions['billing_rules.patch']);
    expect(auditActionLabel('payment_settings.patch')).toBe(zhCN.admin.auditLogs.actions['payment_settings.patch']);
    expect(auditActionLabel('quota_settings.patch')).toBe(zhCN.admin.auditLogs.actions['quota_settings.patch']);
    for (const liveAction of [
      'user.entitlement_grant',
      'user.entitlement_revoke',
      'billing.order_reject',
      'billing.order_compensate',
      'billing.delivery_settle',
      'site_calendar.confirm',
      'donate.settings',
      'donate.unblock',
      'remote_inventory.recover_read',
      'batch.key.create',
    ]) {
      expect(auditActionLabel(liveAction)).toBe(zhCN.admin.auditLogs.actions[liveAction]);
      expect(auditActionLabel(liveAction)).not.toBe(zhCN.admin.auditLogs.unknownAction);
    }
    expect(auditActionLabel('not.a.real.action')).toBe(zhCN.admin.auditLogs.unknownAction);
  });

  it('follows the current language', () => {
    useAppStore.setState({ language: 'en-US' });
    expect(auditActionLabel('feedback.reply')).toBe(enUS.admin.auditLogs.actions['feedback.reply']);
    for (const liveAction of [
      'user.entitlement_grant',
      'user.entitlement_revoke',
      'billing.order_reject',
      'billing.order_compensate',
      'billing.delivery_settle',
      'site_calendar.confirm',
      'donate.settings',
      'donate.unblock',
      'remote_inventory.recover_read',
      'batch.key.create',
    ]) {
      expect(auditActionLabel(liveAction)).toBe(enUS.admin.auditLogs.actions[liveAction]);
      expect(auditActionLabel(liveAction)).not.toBe(enUS.admin.auditLogs.unknownAction);
    }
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
