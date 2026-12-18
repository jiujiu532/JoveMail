import type { AdvancedCatalogItem, MailPlaneFamily } from '../api';
import { validRentalQuote } from '../features/remote-mailbox/remoteMailboxApi';
import { PURCHASABLE_FAMILY } from '../lib/remoteFamilies';

// 与服务端 time.Duration 的整小时上限一致。
export function validLeaseHours(hours: number) {
  return Number.isSafeInteger(hours) && hours > 0 && hours <= 2_562_047;
}

// 仅核对两份已保存快照，不用本地计算值代替服务端报价。
export function matchesRentalQuote(item: AdvancedCatalogItem, rule: MailPlaneFamily | undefined) {
  if (rule?.family !== PURCHASABLE_FAMILY || rule.sell_enabled !== true || item.family !== rule.family ||
    item.sell_enabled !== true || item.lease_hours !== rule.reclaim_hours || !validLeaseHours(item.lease_hours) ||
    !Number.isSafeInteger(item.available) || item.available < 0 || !validRentalQuote(item)) return false;
  // 与 QuoteRental 的 int64 防溢出边界保持一致。
  if (BigInt(item.unit_cents) * 10_000n + 5_000n > (1n << 63n) - 1n) return false;
  // QuoteRental 先按基点对单价四舍五入，正价折后最低一分，再乘数量。
  const rounded = (BigInt(item.unit_cents) * BigInt(10_000 - item.discount_bps) + 5_000n) / 10_000n;
  return BigInt(item.amount_cents) === (rounded || 1n);
}
