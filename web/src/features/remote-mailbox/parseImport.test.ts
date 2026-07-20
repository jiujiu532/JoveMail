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
    expect(rows[0].error).toBeUndefined();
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
    expect(rows[0].error).toBeUndefined();
    expect(rows[0].input).toMatchObject({
      provider_kind: 'microsoft_graph',
      address: 'user@outlook.com',
      secret: 'refresh-token-very-long-value',
      client_id: 'client-short',
      secret_kind: 'oauth_refresh'
    });
  });

  it('parses outlook 4-part format taking last two segments', () => {
    const rows = parseImportLines(
      'user@outlook.com----password----my-client----my-refresh',
      'outlook',
      'microsoft_graph'
    );
    expect(rows).toHaveLength(1);
    expect(rows[0].error).toBeUndefined();
    expect(rows[0].input).toMatchObject({
      address: 'user@outlook.com',
      client_id: 'my-client',
      secret: 'my-refresh'
    });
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
    expect(rows[0].error).toMatch(/client_id/);
  });

  it('rejects invalid address', () => {
    const rows = parseImportLines('not-an-email----secret', 'gmail', 'gmail_imap');
    expect(rows[0].error).toBe('邮箱地址无效');
  });
});
