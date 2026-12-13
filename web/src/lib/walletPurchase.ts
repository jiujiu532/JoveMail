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

const dimensions = {
  domain: ['mailboxes_total', 'domain_mailbox_daily'],
  advanced: ['advanced_lease_total', 'advanced_lease_daily'],
  public: ['public_box_total', 'public_box_daily']
} as const;

export type PurchaseRules = {
  plane: keyof typeof dimensions;
  min?: number;
  max?: number;
  stock?: number;
  publicDomain?: boolean;
};

type Allowance = {
  kind: 'holding' | 'daily' | 'publicDaily';
  remaining: number | null;
  resetAt?: string | null;
};

export function validRange(min: number | undefined, max: number | undefined, floor: number) {
  return min != null && max != null && Number.isSafeInteger(min) && Number.isSafeInteger(max) && min >= floor && max >= min;
}

// 缺项、过期或不一致的标记不能沿用 walletRemaining 的「忽略该维」语义。
export function purchaseLimits(rules: PurchaseRules, items?: QuotaUsageItem[], admin = false, now = Date.now()) {
  const { min, max, plane, stock } = rules;
  if (min == null || max == null || !validRange(min, max, 1)) return 'rules';
  if (plane === 'advanced' && (stock == null || !Number.isSafeInteger(stock) || stock < 0)) return 'stock';

  const allowances: Allowance[] = [];
  if (!admin) {
    const [holding, daily] = dimensions[plane];
    const required: [Allowance['kind'], string][] = [['holding', holding], ['daily', daily]];
    if (plane === 'domain' && rules.publicDomain) required.push(['publicDaily', 'public_mailbox_daily']);
    for (const [kind, name] of required) {
      const item = Array.isArray(items) && items.find((row) => row?.name === name);
      if (!item || (item.reset_at != null && !(Date.parse(item.reset_at) > now))) return 'quota';
      const unlimited = item.limit === 0 && item.remaining === -1;
      if (!unlimited && (!validRange(item.remaining, item.limit, 0) || item.limit === 0)) return 'quota';
      allowances.push({ kind, remaining: unlimited ? null : item.remaining, resetAt: item.reset_at });
    }
  }
  return {
    min, max: clampPurchasable(max, plane === 'advanced' ? stock : undefined, ...allowances.map((row) => row.remaining)),
    allowances
  };
}

// 高级和公共邮箱只有整批返回了不同的有效 ID，才可以报告成功并选中首项。
export function firstPurchasedMailboxId(items: { id: number }[] | undefined, count: number) {
  if (!Array.isArray(items) || count < 1 || items.length !== count) return;
  const ids = new Set<number>();
  for (const item of items) {
    if (!Number.isSafeInteger(item?.id) || item.id <= 0 || ids.has(item.id)) return;
    ids.add(item.id);
  }
  return items[0].id;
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
