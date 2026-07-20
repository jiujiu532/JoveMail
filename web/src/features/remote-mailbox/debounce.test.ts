import { describe, expect, it } from 'vitest';
import { SEARCH_DEBOUNCE_MS } from './debounce';

describe('SEARCH_DEBOUNCE_MS', () => {
  it('defaults to ~300ms for search inputs', () => {
    expect(SEARCH_DEBOUNCE_MS).toBe(300);
  });
});
