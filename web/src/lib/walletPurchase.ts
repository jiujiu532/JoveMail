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
