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

  const batch = { name: 'advanced_lease_batch', limit: 0, used: 0, remaining: -1 };

  it('checks each batch against the account, site and inventory without mixing planes', () => {
    const limited = { ...batch, limit: 4, remaining: 4 };
    const items = [unlimited, daily, limited,
      { ...unlimited, name: 'mailboxes_total' }, { ...daily, name: 'domain_mailbox_daily' },
      { ...limited, name: 'domain_mailbox_batch', limit: 2, remaining: 2 },
      { ...daily, name: 'public_mailbox_daily', remaining: 0 }];
    expect(purchaseLimits(rules, items)).toMatchObject({ min: 3, max: 4 });
    expect(purchaseLimits({ ...rules, plane: 'domain' }, items)).toMatchObject({ min: 3, max: 2 });
    expect(purchaseLimits({ ...rules, max: 3 }, items)).toMatchObject({ max: 3 });
    expect(purchaseLimits({ ...rules, stock: 1 }, items)).toMatchObject({ max: 1 });
    expect(purchaseLimits(rules, items, true)).toMatchObject({ max: 8, allowances: [] });
    expect(purchaseLimits(rules, [unlimited, daily])).toBe('quota');
    expect(purchaseLimits(rules, [unlimited, daily, { ...limited, used: 1, remaining: 3 }])).toBe('quota');
  });

  it.each([5, 3, 2, 0])('retains the true lower bound, upper bound and reason for %i remaining', (remaining) => {
    expect(purchaseLimits(rules, [unlimited, { ...daily, used: 10 - remaining, remaining }, batch])).toMatchObject({
      min: 3, max: remaining, allowances: [{ kind: 'holding', remaining: null }, { kind: 'daily', remaining }, { kind: 'batch', remaining: null }]
    });
  });

  it('requires explicit unlimited markers and current data, and never substitutes a default for missing rules', () => {
    expect(purchaseLimits(rules, [daily, batch])).toBe('quota');
    expect(purchaseLimits(rules, [{ ...unlimited, remaining: 0 }, daily, batch])).toBe('quota');
    expect(purchaseLimits(rules, [unlimited, { ...daily, remaining: -1 }, batch])).toBe('quota');
    expect(purchaseLimits(rules, [unlimited, { ...daily, reset_at: '2000-01-01T00:00:00Z' }, batch])).toBe('quota');
    expect(purchaseLimits({ ...rules, min: undefined }, [unlimited, daily])).toBe('rules');
    expect(purchaseLimits({ ...rules, max: 2 }, [unlimited, daily])).toBe('rules');
    expect(purchaseLimits({ ...rules, stock: undefined }, [unlimited, daily])).toBe('stock');
    expect(purchaseLimits({ ...rules, stock: 0 }, undefined, true)).toMatchObject({ min: 3, max: 0 });
    expect(purchaseLimits({ ...rules, max: 6 }, undefined, true)).toMatchObject({ min: 3, max: 6 });
  });

  it('does not lift a zero remaining cap to the admin buyMin', () => {
    expect(clampPurchasable(20, 0, 3)).toBe(0);
    expect(walletRemaining([{ name: 'mailboxes_total', limit: 2, used: 2, remaining: 0 }], 'mailboxes_total')).toBe(0);
    expect(clampBuyCount(1, 1, 0)).toBe(0);
    expect(clampBuyCount(5, 1, 3)).toBe(3);
  });
});
