import { describe, expect, it } from 'vitest';
import enUS from '../locales/en-US';
import zhCN from '../locales/zh-CN';
import { shareErrorMessage } from './ShareLinksPage';

describe('shareErrorMessage', () => {
  it('maps English API contract errors to Chinese copy', () => {
    expect(shareErrorMessage(new Error('mailbox_id is required'), zhCN)).toBe(zhCN.shareLinks.mailboxIdRequired);
    expect(shareErrorMessage(new Error('remote_connection_id is required'), zhCN)).toBe(
      zhCN.shareLinks.remoteConnectionIdRequired
    );
    expect(shareErrorMessage(new Error('mailbox not found'), zhCN)).toBe(zhCN.shareLinks.mailboxNotFound);
    expect(shareErrorMessage(new Error('mailbox access denied'), zhCN)).toBe(zhCN.shareLinks.mailboxAccessDenied);
    expect(shareErrorMessage(new Error('unsupported resource_type'), zhCN)).toBe(zhCN.shareLinks.unsupportedResource);
    expect(shareErrorMessage(new Error('only mailbox and remote_connection sharing is supported'), zhCN)).toBe(
      zhCN.shareLinks.unsupportedResource
    );
    expect(shareErrorMessage(new Error('message_id is no longer supported for share creation'), zhCN)).toBe(
      zhCN.shareLinks.messageShareUnsupported
    );
    expect(shareErrorMessage(new Error('invalid json'), zhCN)).toBe(zhCN.shareLinks.invalidJSON);
    expect(shareErrorMessage(new Error('expires_at must be an RFC3339 time'), zhCN)).toBe(zhCN.shareLinks.expiresAtInvalid);
    expect(shareErrorMessage(new Error('expires_at must be in the future'), zhCN)).toBe(zhCN.shareLinks.expiresAtPast);
  });

  it('maps the same English contract to English copy', () => {
    expect(shareErrorMessage(new Error('mailbox_id is required'), enUS)).toBe(enUS.shareLinks.mailboxIdRequired);
    expect(shareErrorMessage(new Error('remote_connection_id is required'), enUS)).toBe(
      enUS.shareLinks.remoteConnectionIdRequired
    );
    expect(shareErrorMessage(new Error('invalid json'), enUS)).toBe(enUS.shareLinks.invalidJSON);
  });

  it('falls back to createFailed when the error has no message', () => {
    expect(shareErrorMessage(new Error(''), zhCN)).toBe(zhCN.shareLinks.createFailed);
    expect(shareErrorMessage({}, enUS)).toBe(enUS.shareLinks.createFailed);
  });

  it('keeps unknown messages intact', () => {
    expect(shareErrorMessage(new Error('rate limited'), zhCN)).toBe('rate limited');
  });
});
