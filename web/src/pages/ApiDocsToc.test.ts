import { describe, expect, it } from 'vitest';

import { buildApiDocsSpyIds, buildApiDocsTocItems } from './ApiDocsToc';

describe('buildApiDocsTocItems', () => {
  it('inserts try-it as chapter 3 for the console', () => {
    const items = buildApiDocsTocItems(true);
    expect(items.map((item) => item.id)).toEqual([
      'quickstart',
      'concepts',
      'try-it',
      'scenario-verification-code',
      'scenario-bulk-mailbox',
      'scenario-remote-mailbox',
      'scenario-share',
      'reference',
      'errors'
    ]);
    expect(buildApiDocsSpyIds(true)).toEqual(items.map((item) => item.id));
  });

  it('omits try-it for the public article', () => {
    const items = buildApiDocsTocItems(false);
    expect(items.map((item) => item.id)).toEqual([
      'quickstart',
      'concepts',
      'scenario-verification-code',
      'scenario-bulk-mailbox',
      'scenario-remote-mailbox',
      'scenario-share',
      'reference',
      'errors'
    ]);
    expect(items.some((item) => item.id === 'try-it')).toBe(false);
    expect(buildApiDocsSpyIds(false)).toEqual(items.map((item) => item.id));
  });
});
