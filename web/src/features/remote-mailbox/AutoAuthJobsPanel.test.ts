import { describe, expect, it } from 'vitest';
import { parseAutoAuthLines } from './AutoAuthJobsPanel';

describe('parseAutoAuthLines', () => {
  it('parses ---- rows and optional client_id / proxy', () => {
    const result = parseAutoAuthLines(
      'user@outlook.com----password\nuser2@outlook.com----secret----cid----socks5://127.0.0.1:1080'
    );
    expect(result.errors).toEqual([]);
    expect(result.items).toEqual([
      { email: 'user@outlook.com', mailbox_password: 'password' },
      {
        email: 'user2@outlook.com',
        mailbox_password: 'secret',
        client_id: 'cid',
        proxy_url: 'socks5://127.0.0.1:1080'
      }
    ]);
  });

  it('accepts tab separators and skips comments or blank lines', () => {
    const result = parseAutoAuthLines('# comment\n\nuser@outlook.com\tpassword');
    expect(result.errors).toEqual([]);
    expect(result.items).toEqual([{ email: 'user@outlook.com', mailbox_password: 'password' }]);
  });

  it('never splits on commas inside passwords or proxies', () => {
    const result = parseAutoAuthLines('user@outlook.com----p,ass----cid----socks5://h:1080,alt');
    expect(result.errors).toEqual([]);
    expect(result.items).toEqual([
      {
        email: 'user@outlook.com',
        mailbox_password: 'p,ass',
        client_id: 'cid',
        proxy_url: 'socks5://h:1080,alt'
      }
    ]);
  });

  it('returns structured errors without embedding Chinese', () => {
    const result = parseAutoAuthLines('only-email\n----password\nuser@outlook.com----');
    expect(result.items).toEqual([]);
    expect(result.errors).toEqual([
      { line: 1, code: 'needEmailPassword' },
      { line: 2, code: 'emailPasswordRequired' },
      { line: 3, code: 'emailPasswordRequired' }
    ]);
    expect(JSON.stringify(result.errors)).not.toMatch(/[一-鿿]/);
  });
});
