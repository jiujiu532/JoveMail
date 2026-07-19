import { describe, expect, it } from 'vitest';
import { remoteMailboxKeys } from './remoteMailboxApi';

describe('remoteMailboxKeys', () => {
  it('scopes query keys by family and connection', () => {
    expect(remoteMailboxKeys.connections('gmail')).toEqual(['remote-connections', 'gmail', null, null, '']);
    expect(remoteMailboxKeys.connections('outlook', { groupId: 3, tagId: 9, q: 'work' })).toEqual([
      'remote-connections',
      'outlook',
      3,
      9,
      'work'
    ]);
    expect(remoteMailboxKeys.messages(12)).toEqual(['remote-connection-messages', 12]);
    expect(remoteMailboxKeys.aliases(12)).toEqual(['remote-connection-aliases', 12]);
  });
});
