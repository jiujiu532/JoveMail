import { describe, expect, it } from 'vitest';
import { ApiError } from '../../api';
import { isCompletePurchase } from './useMailboxGeneration';
import { isConflictError } from './utils';

const item = { id: 17, email: 'one@example.test', expires_at: '2030-03-04T01:02:03+08:00' };

describe('domain purchase result', () => {
  it('requires a complete response matching the requested lifetime', () => {
    expect(isCompletePurchase([item], 1, 2)).toBe(true);
    expect(isCompletePurchase([item], 1, 0)).toBe(false);
    expect(isCompletePurchase([{ ...item, expires_at: null }], 1, 0)).toBe(true);
    expect(isCompletePurchase([{ ...item, expires_at: null }], 1, 2)).toBe(false);
    expect(isCompletePurchase([{ ...item, expires_at: 'bad date' }], 1, 2)).toBe(false);
    expect(isCompletePurchase([{ ...item, id: 0 }], 1, 2)).toBe(false);
    expect(isCompletePurchase([{ ...item, email: ' ' }], 1, 2)).toBe(false);
    expect(isCompletePurchase([item], 2, 2)).toBe(false);
    expect(isCompletePurchase([], 0, 0)).toBe(false);
  });
});

// 只有旧单箱接口明确说明地址占用时，换随机前缀才有意义。
describe('mailbox address conflicts', () => {
  it.each([
    'email address already in use; change the prefix or generate a random address',
    '邮箱地址已被占用，请更换前缀或先随机生成'
  ])('recognizes the legacy rejection: %s', (message) => {
    expect(isConflictError(new ApiError(message, 409))).toBe(true);
    expect(isConflictError(new ApiError(message, 409, { kind: 'parse' }))).toBe(false);
    expect(isConflictError(new ApiError(message, 500))).toBe(false);
  });

  it.each([
    'count is outside the allowed range',
    'ttl is outside the allowed range',
    'domain plane is disabled',
    'subdomain is already registered as a domain; choose another subdomain',
    'unexpected conflict'
  ])('does not treat %s as a prefix collision', (message) => {
    expect(isConflictError(new ApiError(message, 409))).toBe(false);
  });
});
