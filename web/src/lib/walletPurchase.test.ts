import { describe, expect, it } from 'vitest';
import { clampBuyCount, clampPurchasable, walletRemaining } from './walletPurchase';
import type { QuotaUsageItem } from '../api';

describe('walletPurchase', () => {
  it('ignores unlimited dimensions when clamping purchasable count', () => {
    const items: QuotaUsageItem[] = [
      { name: 'advanced_lease_total', limit: 0, used: 0, remaining: -1 },
      { name: 'advanced_lease_daily', limit: 3, used: 1, remaining: 2 }
    ];
    expect(walletRemaining(items, 'advanced_lease_total')).toBeNull();
    expect(walletRemaining(items, 'advanced_lease_daily')).toBe(2);
    expect(clampPurchasable(20, 8, walletRemaining(items, 'advanced_lease_total'), walletRemaining(items, 'advanced_lease_daily'))).toBe(2);
  });

  it('does not lift a zero remaining cap to the admin buyMin', () => {
    expect(clampPurchasable(20, 0, 3)).toBe(0);
    expect(walletRemaining([{ name: 'public_box_total', limit: 2, used: 2, remaining: 0 }], 'public_box_total')).toBe(0);
    expect(clampBuyCount(1, 1, 0)).toBe(0);
    expect(clampBuyCount(5, 1, 3)).toBe(3);
  });
});
