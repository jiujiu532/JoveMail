import { describe, expect, it } from 'vitest';

import { buildPlusAlias } from './ConnectionAliasPanel';

describe('buildPlusAlias', () => {
  it('builds plus address from primary local and tag', () => {
    expect(buildPlusAlias('123@outlook.com', 'shop1')).toBe('123+shop1@outlook.com');
  });

  it('strips existing plus segment from primary local', () => {
    expect(buildPlusAlias('123+old@outlook.com', 'shop2')).toBe('123+shop2@outlook.com');
  });

  it('returns null for empty tag or invalid primary', () => {
    expect(buildPlusAlias('123@outlook.com', '  ')).toBeNull();
    expect(buildPlusAlias('not-an-email', 'shop1')).toBeNull();
  });
});
