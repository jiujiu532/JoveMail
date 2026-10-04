import { describe, expect, it } from 'vitest';
import enUS from '../../locales/en-US';
import zhCN from '../../locales/zh-CN';
import {
  defaultScopesFor,
  gmailFamilyConfig,
  isProviderAllowed,
  localizeFamily,
  outlookFamilyConfig,
  providerLabel,
  secretKindFor
} from './familyConfig';

describe('remote mailbox family config', () => {
  it('keeps hard provider-family isolation', () => {
    expect(isProviderAllowed('gmail', 'gmail_imap')).toBe(true);
    expect(isProviderAllowed('gmail', 'generic_imap')).toBe(true);
    expect(isProviderAllowed('gmail', 'microsoft_graph')).toBe(false);
    expect(isProviderAllowed('outlook', 'microsoft_imap')).toBe(true);
    expect(isProviderAllowed('outlook', 'gmail_imap')).toBe(false);
  });

  it('exposes generic IMAP only as an advanced Gmail option', () => {
    const advanced = gmailFamilyConfig.providers.filter((item) => item.advanced);
    expect(advanced.map((item) => item.value)).toEqual(['generic_imap']);
    expect(outlookFamilyConfig.providers.some((item) => item.value === 'generic_imap')).toBe(false);
  });

  it('maps Microsoft scopes and secret kinds', () => {
    expect(defaultScopesFor('microsoft_graph')).toContain('Mail.ReadWrite');
    expect(defaultScopesFor('microsoft_imap')).toContain('IMAP.AccessAsUser.All');
    expect(secretKindFor('microsoft_graph')).toBe('oauth_refresh');
    expect(secretKindFor('gmail_imap')).toBe('app_password');
  });

  it('localizes chrome without leaking Chinese onto en-US', () => {
    const gmail = localizeFamily(gmailFamilyConfig, enUS);
    expect(gmail.pageTitle).toBe(enUS.remoteMailbox.gmailTitle);
    expect(gmail.pageTitle).not.toMatch(/邮箱管理/);
    expect(gmail.emptyLabel).toBe(enUS.remoteMailbox.gmailEmpty);
    expect(gmail.help.summary).toBe(enUS.remoteMailbox.gmailHelpSummary);
    expect(gmail.help.summary).not.toMatch(/连接 Gmail IMAP/);
    expect(gmail.help.steps).toEqual([
      enUS.remoteMailbox.gmailHelpStep1,
      enUS.remoteMailbox.gmailHelpStep2,
      enUS.remoteMailbox.gmailHelpStep3,
      enUS.remoteMailbox.gmailHelpStep4
    ]);
    const outlook = localizeFamily(outlookFamilyConfig, enUS);
    expect(outlook.help.summary).toBe(enUS.remoteMailbox.outlookHelpSummary);
    expect(outlook.help.steps).toHaveLength(2);
    expect(providerLabel('generic_imap', zhCN)).toBe(zhCN.remoteMailbox.providerGenericImap);
    expect(providerLabel('microsoft_graph', enUS)).toBe(enUS.remoteMailbox.providerGraph);
  });
});
