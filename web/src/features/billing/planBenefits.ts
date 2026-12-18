import { quotaDimensionLabelKey } from '../../api';
import { QUOTA_DIMENSION_KEYS } from '../../lib/quotaDimensions';
import type { useText } from '../../locales';
import type { BillingPlan } from './contracts';

type Benefits = Pick<BillingPlan, 'id' | 'code' | 'tier' | 'domain_free_monthly' | 'rental_discount_bps' | 'quota_json'>;

export function benefitLabel(key: string, text: ReturnType<typeof useText>, en: boolean) {
  if (key === 'domain_free_monthly') return en ? 'Free public addresses / month' : '公共域名每月免费建箱';
  if (key === 'rental_discount_bps') return en ? 'Rental discount' : '高级邮箱租金减免';
  if (key === 'message_size_mb') return en ? 'Message size (MiB)' : '单封大小（MiB）';
  const localeKey = quotaDimensionLabelKey(key);
  return (localeKey && text.pricing.dimension[localeKey as keyof typeof text.pricing.dimension]) || key;
}

export function effectiveTier(plan: Pick<Benefits, 'code' | 'tier'>) {
  if (plan.code === 'free') return 0;
  if (plan.tier > 0) return plan.tier;
  return plan.code === 'max' ? 3 : plan.code === 'pro' ? 2 : 1;
}

// 同时比较编辑档的上下两侧。普通配额的零表示不限，独立权益的零表示没有。
export function reducedBenefits(draft: Benefits, others: BillingPlan[]) {
  const warnings: { higher: string; lower: string; fields: string[] }[] = [];
  for (const other of others) {
    if (draft.id === other.id || effectiveTier(draft) === effectiveTier(other)) continue;
    const [high, low] = effectiveTier(draft) > effectiveTier(other) ? [draft, other] : [other, draft];
    const fields: string[] = [];
    if (high.domain_free_monthly < low.domain_free_monthly) fields.push('domain_free_monthly');
    if (high.rental_discount_bps < low.rental_discount_bps) fields.push('rental_discount_bps');
    try {
      const upper = JSON.parse(high.quota_json);
      const lower = JSON.parse(low.quota_json);
      for (const name of QUOTA_DIMENSION_KEYS) {
        if (upper[name] > 0 && (!lower[name] || upper[name] < lower[name])) fields.push(name);
      }
    } catch {
      // 编辑中的不完整 JSON 由原表单单独校验。
    }
    if (fields.length) warnings.push({ higher: high.code, lower: low.code, fields });
  }
  return warnings;
}
