import { describe, expect, it } from 'vitest';
import zhCN from '../locales/zh-CN';
import enUS from '../locales/en-US';
import { parseSMTPPort } from '../features/admin/pages/AdminRegistrationSettingsPage';

describe('parseSMTPPort', () => {
  it('defaults to 587 when empty and not required', () => {
    expect(parseSMTPPort('', false, zhCN.loginSettings.smtpPortInvalid)).toBe(587);
    expect(parseSMTPPort('   ', false, enUS.loginSettings.smtpPortInvalid)).toBe(587);
  });

  it('parses a valid port', () => {
    expect(parseSMTPPort('25', true, zhCN.loginSettings.smtpPortInvalid)).toBe(25);
    expect(parseSMTPPort('65535', false, enUS.loginSettings.smtpPortInvalid)).toBe(65535);
  });

  it('throws the locale message for invalid ports', () => {
    expect(() => parseSMTPPort('0', true, zhCN.loginSettings.smtpPortInvalid)).toThrow(
      zhCN.loginSettings.smtpPortInvalid
    );
    expect(() => parseSMTPPort('abc', true, enUS.loginSettings.smtpPortInvalid)).toThrow(
      enUS.loginSettings.smtpPortInvalid
    );
    expect(() => parseSMTPPort('65536', true, zhCN.loginSettings.smtpPortInvalid)).toThrow(
      zhCN.loginSettings.smtpPortInvalid
    );
    expect(() => parseSMTPPort('', true, enUS.loginSettings.smtpPortInvalid)).toThrow(
      enUS.loginSettings.smtpPortInvalid
    );
  });
});
