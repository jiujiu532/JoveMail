import { describe, expect, it } from 'vitest';
import {
  defaultScopesFor,
  gmailFamilyConfig,
  isProviderAllowed,
  outlookFamilyConfig,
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
});
