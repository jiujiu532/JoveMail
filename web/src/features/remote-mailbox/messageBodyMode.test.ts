import { describe, expect, it } from 'vitest';
import { resolveRemoteMessageBodyMode } from './messageBodyMode';

describe('resolveRemoteMessageBodyMode', () => {
  it('prefers HTML when present so callers use buildEmailSrcDoc', () => {
    expect(
      resolveRemoteMessageBodyMode({
        html_content: '<p>hi</p>',
        text_content: 'hi'
      })
    ).toBe('html');
  });

  it('falls back to text when HTML is empty', () => {
    expect(resolveRemoteMessageBodyMode({ html_content: '  ', text_content: 'plain' })).toBe('text');
    expect(resolveRemoteMessageBodyMode({ text_content: 'plain' })).toBe('text');
  });

  it('returns empty when neither body is usable', () => {
    expect(resolveRemoteMessageBodyMode({})).toBe('empty');
    expect(resolveRemoteMessageBodyMode({ html_content: '', text_content: '   ' })).toBe('empty');
  });
});
