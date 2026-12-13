import { describe, expect, it } from 'vitest';
import { clampBuyCount, clampPurchasable, purchaseLimits, walletRemaining } from './walletPurchase';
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

  const rules = { plane: 'advanced' as const, min: 3, max: 10, stock: 8 };
  const unlimited = { name: 'advanced_lease_total', limit: 0, used: 0, remaining: -1 };
  const daily = { name: 'advanced_lease_daily', limit: 10, used: 5, remaining: 5 };

  it.each([5, 3, 2, 0])('retains the true lower bound, upper bound and reason for %i remaining', (remaining) => {
    expect(purchaseLimits(rules, [unlimited, { ...daily, used: 10 - remaining, remaining }])).toMatchObject({
      min: 3, max: remaining, allowances: [{ kind: 'holding', remaining: null }, { kind: 'daily', remaining }]
    });
  });

  it('requires explicit unlimited markers and current data, and never substitutes a default for missing rules', () => {
    expect(purchaseLimits(rules, [daily])).toBe('quota');
    expect(purchaseLimits(rules, [{ ...unlimited, remaining: 0 }, daily])).toBe('quota');
    expect(purchaseLimits(rules, [unlimited, { ...daily, remaining: -1 }])).toBe('quota');
    expect(purchaseLimits(rules, [unlimited, { ...daily, reset_at: '2000-01-01T00:00:00Z' }])).toBe('quota');
    expect(purchaseLimits({ ...rules, min: undefined }, [unlimited, daily])).toBe('rules');
    expect(purchaseLimits({ ...rules, max: 2 }, [unlimited, daily])).toBe('rules');
    expect(purchaseLimits({ ...rules, stock: undefined }, [unlimited, daily])).toBe('stock');
    expect(purchaseLimits({ ...rules, stock: 0 }, undefined, true)).toMatchObject({ min: 3, max: 0 });
    expect(purchaseLimits({ ...rules, max: 6 }, undefined, true)).toMatchObject({ min: 3, max: 6 });
  });

  it('does not lift a zero remaining cap to the admin buyMin', () => {
    expect(clampPurchasable(20, 0, 3)).toBe(0);
    expect(walletRemaining([{ name: 'public_box_total', limit: 2, used: 2, remaining: 0 }], 'public_box_total')).toBe(0);
    expect(clampBuyCount(1, 1, 0)).toBe(0);
    expect(clampBuyCount(5, 1, 3)).toBe(3);
  });
});
