import { describe, expect, it } from 'vitest';

import { pickScrollSpyId } from './useScrollSpy';

describe('pickScrollSpyId', () => {
  const ids = ['getting-started', 'account', 'troubleshooting'];

  it('keeps the first section before any heading crosses the spy line', () => {
    expect(pickScrollSpyId(ids, [120, 400, 900], 80)).toBe('getting-started');
  });

  it('selects the last heading that has crossed the spy line', () => {
    expect(pickScrollSpyId(ids, [-40, 60, 420], 80)).toBe('account');
  });

  it('selects the last section when its heading sits on the sticky line', () => {
    expect(pickScrollSpyId(ids, [-800, -400, 80], 80)).toBe('troubleshooting');
  });

  it('still selects the last section when that heading has gone above the line', () => {
    expect(pickScrollSpyId(ids, [-900, -500, -20], 80)).toBe('troubleshooting');
  });

  it('skips missing nodes and does not fall back to an empty highlight', () => {
    expect(pickScrollSpyId(ids, [null, null, 40], 80)).toBe('troubleshooting');
    expect(pickScrollSpyId([], [], 80)).toBe('');
  });

  it('forces the last section only after the page has actually been scrolled to the end', () => {
    expect(pickScrollSpyId(ids, [120, 400, 520], 80, { atMaxScroll: true, hasScrolled: false })).toBe(
      'getting-started'
    );
    expect(pickScrollSpyId(ids, [-200, 40, 160], 80, { atMaxScroll: true, hasScrolled: true })).toBe(
      'troubleshooting'
    );
  });

  it('keeps a last heading active even when later tops are missing', () => {
    expect(pickScrollSpyId(['quickstart', 'errors'], [null, 80], 80)).toBe('errors');
  });
});
