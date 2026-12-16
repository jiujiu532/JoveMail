import { describe, expect, it } from 'vitest';
import { parseImportLines, REMOTE_BATCH_MAX } from './parseImport';

describe('REMOTE_BATCH_MAX', () => {
  it('is 50', () => {
    expect(REMOTE_BATCH_MAX).toBe(50);
  });
});

describe('parseImportLines', () => {
  it('parses gmail app password lines', () => {
    const rows = parseImportLines('a@gmail.com----abcd efgh ijkl mnop\n', 'gmail', 'gmail_imap');
    expect(rows).toHaveLength(1);
    expect(rows[0].errorKey).toBeUndefined();
    expect(rows[0].input).toMatchObject({
      provider_kind: 'gmail_imap',
      address: 'a@gmail.com',
      secret: 'abcd efgh ijkl mnop',
      secret_kind: 'app_password'
    });
  });

  it('parses outlook fixed 3-part format email----client_id----refresh_token', () => {
    const rows = parseImportLines(
      'user@outlook.com----client-short----refresh-token-very-long-value',
      'outlook',
      'microsoft_graph'
    );
    expect(rows).toHaveLength(1);
    expect(rows[0].errorKey).toBeUndefined();
    expect(rows[0].input).toMatchObject({
      provider_kind: 'microsoft_graph',
      address: 'user@outlook.com',
      secret: 'refresh-token-very-long-value',
      client_id: 'client-short',
      secret_kind: 'oauth_refresh'
    });
  });

  it('parses outlook 4-part format taking client_id and token after password', () => {
    const rows = parseImportLines(
      'user@outlook.com----password----my-client----my-refresh',
      'outlook',
      'microsoft_graph'
    );
    expect(rows).toHaveLength(1);
    expect(rows[0].errorKey).toBeUndefined();
    expect(rows[0].input).toMatchObject({
      address: 'user@outlook.com',
      client_id: 'my-client',
      secret: 'my-refresh'
    });
  });

  it('parses outlook 6-part format taking parts 3 and 4, not the last two', () => {
    const rows = parseImportLines(
      'user@outlook.com----password----my-client----my-refresh----aux@outlook.com----aux-pass',
      'outlook',
      'microsoft_graph'
    );
    expect(rows).toHaveLength(1);
    expect(rows[0].errorKey).toBeUndefined();
    expect(rows[0].input).toMatchObject({
      address: 'user@outlook.com',
      client_id: 'my-client',
      secret: 'my-refresh'
    });
    expect(rows[0].input?.secret).not.toBe('aux-pass');
    expect(rows[0].input?.client_id).not.toBe('aux@outlook.com');
  });

  it('rejects outlook 5-part lines', () => {
    const rows = parseImportLines(
      'user@outlook.com----password----my-client----my-refresh----extra',
      'outlook',
      'microsoft_graph'
    );
    expect(rows[0].input).toBeUndefined();
    expect(rows[0].errorKey).toBe('outlookNeedThreeParts');
  });

  it('does not guess token order by string length for 3-part lines', () => {
    // Even if refresh is shorter than client_id, parts[1]=client_id, parts[2]=refresh_token.
    const rows = parseImportLines('user@outlook.com----long-client-id-value----rt', 'outlook', 'microsoft_graph');
    expect(rows[0].input?.client_id).toBe('long-client-id-value');
    expect(rows[0].input?.secret).toBe('rt');
  });

  it('rejects outlook 2-part lines', () => {
    const rows = parseImportLines('user@outlook.com----only-one-secret', 'outlook', 'microsoft_graph');
    expect(rows[0].input).toBeUndefined();
    expect(rows[0].errorKey).toBe('outlookNeedThreeParts');
  });

  it('rejects invalid address', () => {
    const rows = parseImportLines('not-an-email----secret', 'gmail', 'gmail_imap');
    expect(rows[0].input).toBeUndefined();
    expect(rows[0].errorKey).toBe('invalidAddress');
  });

  it('keeps original line numbers and skips blank lines', () => {
    const rows = parseImportLines('\na@gmail.com----pw\n\nbad-line\nb@gmail.com----pw', 'gmail', 'gmail_imap');
    expect(rows.map((row) => row.line)).toEqual([2, 4, 5]);
    expect(rows[1].input).toBeUndefined();
    expect(rows[1].errorKey).toBe('tooFewSegments');
  });

  it('emits stable error keys for each failure mode', () => {
    const gmail = parseImportLines('a@gmail.com----', 'gmail', 'gmail_imap');
    expect(gmail[0].errorKey).toBe('gmailMissingSecret');
    const outlookShort = parseImportLines('user@outlook.com----only-one-secret', 'outlook', 'microsoft_graph');
    expect(outlookShort[0].errorKey).toBe('outlookNeedThreeParts');
  });
});
