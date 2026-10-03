import { describe, expect, it } from 'vitest';
import zhCN from '../locales/zh-CN';
import { redeemErrorMessage } from './RedeemPage';

describe('redeemErrorMessage', () => {
  it('maps CDK public English errors to Chinese toasts without changing the API contract', () => {
    expect(redeemErrorMessage('invalid code', zhCN)).toBe(zhCN.redeem.invalid);
    expect(redeemErrorMessage('code is required', zhCN)).toBe(zhCN.redeem.required);
    expect(redeemErrorMessage('already redeemed', zhCN)).toBe(zhCN.redeem.already);
    expect(redeemErrorMessage('code fully redeemed', zhCN)).toBe(zhCN.redeem.full);
  });

  it('keeps unknown messages intact', () => {
    expect(redeemErrorMessage('network error', zhCN)).toBe('network error');
  });
});
