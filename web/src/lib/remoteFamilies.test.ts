import { describe, expect, it } from 'vitest';
import { isHostedRemoteFamily, isSelfBoundConnection, REMOTE_FAMILY_ORDER } from './remoteFamilies';

describe('remoteFamilies', () => {
  it('treats only non-pool rows as self-bound', () => {
    expect(isSelfBoundConnection('self_bound')).toBe(true);
    expect(isSelfBoundConnection(undefined)).toBe(true);
    expect(isSelfBoundConnection('pool')).toBe(false);
  });

  it('hosts gmail and outlook, and leaves the rest unhosted', () => {
    expect(isHostedRemoteFamily('gmail')).toBe(true);
    expect(isHostedRemoteFamily('outlook')).toBe(true);
    expect(REMOTE_FAMILY_ORDER.filter((family) => !isHostedRemoteFamily(family))).toContain('icloud');
  });
});
