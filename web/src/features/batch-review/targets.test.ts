import { describe, expect, it } from 'vitest';
import { mergeTargets } from './targets';

const a = 'a@example.test';
const b = 'b@example.test';
const c = 'c@example.test';

describe('batch review address sheet', () => {
  it('takes the pasted order and preserves an optional per-address value', () => {
    expect(mergeTargets([], ` ${b}\tP-02 west\r\n\n${a}\n${c},P-03 `)).toEqual({
      targets: [{ email: b, expected: 'P-02 west' }, { email: a }, { email: c, expected: 'P-03' }],
      issues: [],
    });
  });

  it('joins values by address, keeps selected rows without a value and flags extras', () => {
    const result = mergeTargets([a, b], `${b.toUpperCase()} P-2\n${c} P-3`);
    expect(result.targets).toEqual([{ email: a }, { email: b, expected: 'P-2' }]);
    expect(result.issues).toEqual([{ line: 2, type: 'outside' }]);
  });

  it('does not choose between duplicates, accept malformed addresses or discard columns', () => {
    const result = mergeTargets([], `${a} P1\n${a} P2\n\ninvalid\n${b}\tP2\tP3`);
    expect(result.issues).toEqual([
      { line: 2, type: 'duplicate' },
      { line: 4, type: 'invalid' },
      { line: 5, type: 'columns' },
    ]);
  });
});
