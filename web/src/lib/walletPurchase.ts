import type { QuotaUsageItem } from '../api';

export function walletRemaining(items: QuotaUsageItem[] | undefined, name: string): number | null {
  const item = items?.find((row) => row.name === name);
  if (!item || item.limit <= 0 || item.remaining < 0) return null;
  return Math.max(0, item.remaining);
}

export function clampPurchasable(buyMax: number, ...caps: Array<number | null | undefined>): number {
  let max = Math.max(0, buyMax);
  for (const cap of caps) {
    if (cap == null) continue;
    max = Math.min(max, Math.max(0, cap));
  }
  return max;
}

export function clampBuyCount(value: number, buyMin: number, maxPurchasable: number): number {
  if (!Number.isFinite(value)) {
    return maxPurchasable >= buyMin ? buyMin : Math.max(0, maxPurchasable);
  }
  const next = Math.trunc(value);
  if (maxPurchasable < buyMin) {
    return Math.min(Math.max(0, next), Math.max(0, maxPurchasable));
  }
  return Math.min(Math.max(next, buyMin), maxPurchasable);
}
