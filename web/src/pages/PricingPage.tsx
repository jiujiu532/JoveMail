import { useMemo, useState, type CSSProperties } from 'react';
import { useMutation, useQuery } from '@tanstack/react-query';
import {
  Check,
  ChevronDown,
  Copy,
  Infinity as InfinityIcon,
  Layers,
  Sparkles,
  X
} from 'lucide-react';
import { toast } from 'sonner';
import type { CheckoutResultDTO, PlanDTO, PlanQuotaValues } from '../api';
import { api, postJSON, quotaDimensionLabelKey } from '../api';
import { checkoutErrorMessage } from '../lib/billingErrors';
import { QUOTA_DIMENSION_KEYS } from '../lib/quotaDimensions';
import { useText } from '../locales';
import { useAppStore } from '../store';
import { queryKeys } from '../lib/queryKeys';
import { formatQuotaValue } from '../lib/pricingQuota';
import { Button } from '../components/ui';
import { DialogShell, IconButton, SegmentedTabs, type SegmentedTabItem } from '../components/shared';
import '../styles/pricing.css';

type BillingCycle = 'monthly' | 'quarterly' | 'yearly';

const CYCLE_MONTHS: Record<Exclude<BillingCycle, 'monthly'>, number> = {
  quarterly: 3,
  yearly: 12
};

const DIMENSION_KEYS = QUOTA_DIMENSION_KEYS;

type DimensionKey = (typeof DIMENSION_KEYS)[number];

// 卡片内精选展示的 7 项高频配额，其余维度统一收进下方完整对比矩阵。
const CORE_DIMENSION_KEYS: readonly DimensionKey[] = [
  'mailboxes_total',
  'domains',
  'api_keys',
  'api_call_daily',
  'remote_connections',
  'mailbox_retention_days',
  'message_size_mb'
];

// 完整配额对比矩阵分组定义（按业务域分组，未命中维度自动归入末尾兜底组）。
const MATRIX_GROUP_DEFS: ReadonlyArray<{
  id: 'mail' | 'api' | 'planes';
  titleZh: string;
  titleEn: string;
  keys: readonly DimensionKey[];
}> = [
  {
    id: 'mail',
    titleZh: '邮箱与域名',
    titleEn: 'Mailboxes & Domains',
    keys: [
      'mailboxes_total',
      'domains',
      'domain_mailbox_daily',
      'domain_rps',
      'mailbox_retention_days',
      'message_size_mb',
      'storage_bytes'
    ]
  },
  {
    id: 'api',
    titleZh: 'API 与自动化',
    titleEn: 'API & Automation',
    keys: [
      'api_keys',
      'api_call_daily',
      'api_call_monthly',
      'webhooks',
      'webhook_deliveries_daily',
      'share_links',
      'remote_connections'
    ]
  },
  {
    id: 'planes',
    titleZh: '高级与公共平面',
    titleEn: 'Advanced & Public Planes',
    keys: [
      'public_mailbox_daily',
      'advanced_lease_total',
      'advanced_lease_daily',
      'advanced_rps',
      'public_box_total',
      'public_box_daily',
      'public_rps'
    ]
  }
];

// /api/plans 不可用时的兜底价格表（design.md §9），保持页面在旧后端/迁移前可用。
type FallbackTier = { code: 'free' | 'plus' | 'pro' | 'max'; priceMonthlyCents: number; highlight?: boolean };

const FALLBACK_TIERS: FallbackTier[] = [
  { code: 'free', priceMonthlyCents: 0 },
  { code: 'plus', priceMonthlyCents: 990 },
  { code: 'pro', priceMonthlyCents: 2990, highlight: true },
  { code: 'max', priceMonthlyCents: 9990 }
];

const CYCLE_DISCOUNT: Record<Exclude<BillingCycle, 'monthly'>, number> = {
  quarterly: 0.9,
  yearly: 0.7
};

// design.md §9 档位数值（0 = 不限，与后端 QuotaJSON 语义同源），仅在
// /api/plans 加载失败时兜底展示。
const FALLBACK_QUOTA_MATRIX: Array<{ key: DimensionKey; values: Record<FallbackTier['code'], number> }> = [
  { key: 'mailboxes_total', values: { free: 10, plus: 100, pro: 500, max: 0 } },
  { key: 'public_mailbox_daily', values: { free: 15, plus: 100, pro: 500, max: 0 } },
  { key: 'domains', values: { free: 1, plus: 3, pro: 10, max: 50 } },
  { key: 'api_keys', values: { free: 2, plus: 10, pro: 30, max: 0 } },
  { key: 'api_call_daily', values: { free: 200, plus: 5000, pro: 30000, max: 0 } },
  { key: 'api_call_monthly', values: { free: 3000, plus: 100000, pro: 800000, max: 0 } },
  { key: 'webhooks', values: { free: 1, plus: 5, pro: 20, max: 0 } },
  { key: 'share_links', values: { free: 3, plus: 20, pro: 100, max: 0 } },
  { key: 'remote_connections', values: { free: 1, plus: 5, pro: 30, max: 200 } },
  { key: 'mailbox_retention_days', values: { free: 7, plus: 30, pro: 90, max: 365 } },
  { key: 'message_size_mb', values: { free: 5, plus: 10, pro: 25, max: 50 } },
  { key: 'webhook_deliveries_daily', values: { free: 100, plus: 2000, pro: 10000, max: 0 } },
  { key: 'storage_bytes', values: { free: 0, plus: 0, pro: 0, max: 0 } }
];

type PricingTier = {
  id: number | null;
  code: string;
  name: string;
  tagline: string;
  highlight: boolean;
  monthlyCents: number;
  quarterlyCents: number;
  yearlyCents: number;
  quota: PlanQuotaValues;
};

function parsePlanQuota(plan: PlanDTO): PlanQuotaValues {
  try {
    const parsed = JSON.parse(plan.quota_json) as unknown;
    if (parsed && typeof parsed === 'object' && !Array.isArray(parsed)) {
      return parsed as PlanQuotaValues;
    }
  } catch {
    // 非法 QuotaJSON 按空表处理（展示为不限）。
  }
  return {};
}

const DEFAULT_ZH_PLAN_TAGLINES = new Set([
  '轻量体验，够用即走',
  '更多邮箱与更长保留',
  '自定义域名 + API 自动化',
  '高并发大容量，重度自动化'
]);

function planTagline(plan: { code: string; tagline?: string }, text: ReturnType<typeof useText>) {
  const stored = (plan.tagline || '').trim();
  const localized = text.pricing.plan[plan.code as keyof typeof text.pricing.plan];
  // 后端默认种子标语为中文；未自定义时在英文等语言下回退到对应 locale 标语。
  if (stored && !(DEFAULT_ZH_PLAN_TAGLINES.has(stored) && localized?.tagline)) return stored;
  return localized ? localized.tagline : stored;
}

function planDisplayName(plan: { code: string; name?: string }, text: ReturnType<typeof useText>) {
  const stored = (plan.name || '').trim();
  if (stored && stored.toLowerCase() !== plan.code.toLowerCase()) return stored;
  const localized = text.pricing.plan[plan.code as keyof typeof text.pricing.plan];
  return localized?.name || stored || plan.code;
}

function formatPriceNumber(cents: number): string {
  if (cents <= 0) return '0';
  const amount = cents / 100;
  return Number.isInteger(amount) ? String(amount) : amount.toFixed(2);
}

type PricingPageProps = {
  variant?: 'console' | 'public';
  signedIn?: boolean;
};

export function PricingPage({ variant = 'console', signedIn = false }: PricingPageProps) {
  const text = useText();
  const language = useAppStore((state) => state.language);
  const setPage = useAppStore((state) => state.setPage);
  const isPublic = variant === 'public';
  const isEn = language === 'en-US';
  const [cycle, setCycle] = useState<BillingCycle>('monthly');
  const [matrixOpen, setMatrixOpen] = useState(false);
  const [manualDialog, setManualDialog] = useState<CheckoutResultDTO | null>(null);
  const [copiedOrderNo, setCopiedOrderNo] = useState(false);

  const plansQuery = useQuery({
    queryKey: queryKeys.plans,
    queryFn: () => api<{ plans: PlanDTO[] }>('/api/plans'),
    staleTime: 60_000
  });

  const tiers: PricingTier[] = useMemo(() => {
    // 仅在加载失败（而非加载中）时落兜底表，避免首屏闪现默认价。
    if (plansQuery.isError) {
      return FALLBACK_TIERS.map((tier) => ({
        id: null,
        code: tier.code,
        name: text.pricing.plan[tier.code].name,
        tagline: text.pricing.plan[tier.code].tagline,
        highlight: Boolean(tier.highlight),
        monthlyCents: tier.priceMonthlyCents,
        quarterlyCents: 0,
        yearlyCents: 0,
        quota: Object.fromEntries(
          FALLBACK_QUOTA_MATRIX.map((row) => [row.key, row.values[tier.code]])
        ) as PlanQuotaValues
      }));
    }
    const plans = plansQuery.data?.plans;
    if (plans && plans.length > 0) {
      const anyFeatured = plans.some((plan) => plan.featured);
      return plans.map((plan) => ({
        id: plan.id,
        code: plan.code,
        name: planDisplayName(plan, text),
        tagline: planTagline(plan, text),
        highlight: anyFeatured ? Boolean(plan.featured) : plan.code === 'pro',
        monthlyCents: plan.price_monthly_cents,
        quarterlyCents: plan.price_quarterly_cents,
        yearlyCents: plan.price_yearly_cents,
        quota: parsePlanQuota(plan)
      }));
    }
    return [];
  }, [plansQuery.data, plansQuery.isError, text]);

  const cycleTabs = useMemo(() => {
    const plans = plansQuery.data?.plans;
    const catalogLoaded = Boolean(plans && plans.length > 0);
    const paidPlans = catalogLoaded ? plans!.filter((plan) => plan.price_monthly_cents > 0) : [];
    const quarterlyAllExplicit = paidPlans.length > 0 && paidPlans.every((plan) => plan.price_quarterly_cents > 0);
    const yearlyAllExplicit = paidPlans.length > 0 && paidPlans.every((plan) => plan.price_yearly_cents > 0);

    const hasQuarterlyDiscount = !quarterlyAllExplicit
      || paidPlans.some((plan) => plan.price_quarterly_cents < plan.price_monthly_cents * CYCLE_MONTHS.quarterly);
    const hasYearlyDiscount = !yearlyAllExplicit
      || paidPlans.some((plan) => plan.price_yearly_cents < plan.price_monthly_cents * CYCLE_MONTHS.yearly);

    const tabs: Array<SegmentedTabItem<BillingCycle>> = [
      { value: 'monthly', label: text.pricing.cycleMonthly },
      {
        value: 'quarterly',
        label: text.pricing.cycleQuarterly,
        badge: hasQuarterlyDiscount ? (isEn ? '-10%' : '9 折') : undefined
      },
      {
        value: 'yearly',
        label: text.pricing.cycleYearly,
        badge: hasYearlyDiscount ? (isEn ? '-30%' : '7 折') : undefined
      }
    ];
    return tabs;
  }, [plansQuery.data, text.pricing, isEn]);

  // 计算周期总价与折合月价：API 价为周期总价（季=月×2.7、年=月×8.4）；兜底表用月价×折扣。
  const cycleTotalCentsFor = (tier: PricingTier, targetCycle: BillingCycle) => {
    if (tier.monthlyCents <= 0) return 0;
    if (targetCycle === 'monthly') return tier.monthlyCents;
    if (targetCycle === 'quarterly') {
      return tier.quarterlyCents || Math.round(tier.monthlyCents * CYCLE_MONTHS.quarterly * CYCLE_DISCOUNT.quarterly);
    }
    return tier.yearlyCents || Math.round(tier.monthlyCents * CYCLE_MONTHS.yearly * CYCLE_DISCOUNT.yearly);
  };

  const perMonthCentsFor = (tier: PricingTier) => {
    if (cycle === 'monthly') return tier.monthlyCents;
    const cycleTotal = cycleTotalCentsFor(tier, cycle);
    return Math.round(cycleTotal / CYCLE_MONTHS[cycle]);
  };

  const savingsPercentFor = (tier: PricingTier) => {
    if (cycle === 'monthly' || tier.monthlyCents <= 0) return 0;
    const fullTotal = tier.monthlyCents * CYCLE_MONTHS[cycle];
    const discountedTotal = cycleTotalCentsFor(tier, cycle);
    if (discountedTotal >= fullTotal) return 0;
    return Math.round(((fullTotal - discountedTotal) / fullTotal) * 100);
  };

  const dimensionLabel = (key: DimensionKey) => {
    const localeKey = quotaDimensionLabelKey(key);
    return (
      (localeKey && text.pricing.dimension[localeKey as keyof typeof text.pricing.dimension])
      || key
    );
  };

  // 构建完整配额矩阵分组，确保 QUOTA_DIMENSION_KEYS 全部 21 项无一遗漏。
  const matrixGroups = useMemo(() => {
    const validSet = new Set<DimensionKey>(DIMENSION_KEYS);
    const assigned = new Set<DimensionKey>();
    const groups = MATRIX_GROUP_DEFS.map((group) => {
      const keys = group.keys.filter((key) => {
        if (!validSet.has(key)) return false;
        assigned.add(key);
        return true;
      });
      return {
        id: group.id,
        title: isEn ? group.titleEn : group.titleZh,
        keys
      };
    }).filter((group) => group.keys.length > 0);

    const remaining = DIMENSION_KEYS.filter((key) => !assigned.has(key));
    if (remaining.length > 0) {
      groups.push({
        id: 'planes',
        title: isEn ? 'Other Quotas' : '其他配额',
        keys: remaining
      });
    }
    return groups;
  }, [isEn]);

  const goToLoginForConsolePricing = () => {
    if (isPublic) {
      window.location.href = '/login#/pricing';
      return;
    }
    window.location.hash = '#/login';
  };

  const goToConsoleBilling = () => {
    if (isPublic) {
      window.location.href = '/#/billing';
      return;
    }
    setPage('billing');
  };

  const checkout = useMutation({
    mutationFn: (plan: PricingTier) =>
      postJSON<CheckoutResultDTO>('/api/billing/checkout', { plan_id: plan.id, duration: cycle }),
    onSuccess: (data) => {
      if (data.pay_url) {
        window.location.href = data.pay_url;
        return;
      }
      setCopiedOrderNo(false);
      setManualDialog(data);
    },
    onError: (error) => {
      const status = (error as { httpStatus?: number }).httpStatus;
      if (status === 401) {
        toast.error(text.pricing.checkoutLoginRequired);
        goToLoginForConsolePricing();
        return;
      }
      toast.error(checkoutErrorMessage(error, text));
    }
  });

  const handleSubscribe = (tier: PricingTier) => {
    if (tier.monthlyCents <= 0) {
      toast.info(text.pricing.freeNoCheckout);
      return;
    }
    if (isPublic && !signedIn) {
      goToLoginForConsolePricing();
      return;
    }
    if (tier.id == null) {
      toast.error(text.pricing.checkoutUnavailable);
      return;
    }
    checkout.mutate(tier);
  };

  // 后端语义 0 = 不限（与 QuotaJSON 同源），负值视同不限做容错。
  const formatQuota = (value: number | undefined) => formatQuotaValue(value, language);

  const copyOrderNo = async () => {
    if (!manualDialog) return;
    try {
      await navigator.clipboard.writeText(manualDialog.order.order_no);
      setCopiedOrderNo(true);
    } catch {
      setCopiedOrderNo(false);
    }
  };

  return (
    <div className="pricing-page">
      <header className="pricing-header">
        <div className="pricing-header-copy">
          {isPublic && <h1>{text.pricing.title}</h1>}
          <p className="pricing-subtitle">{text.pricing.subtitle}</p>
        </div>
        <div className="pricing-cycle-wrap">
          <SegmentedTabs
            className="pricing-cycle-tabs"
            value={cycle}
            items={cycleTabs}
            onValueChange={(value) => setCycle(value)}
            ariaLabel={text.pricing.cycleAria}
          />
        </div>
      </header>

      {plansQuery.isPending ? (
        <div
          className="pricing-grid"
          style={{ '--pricing-cols': FALLBACK_TIERS.length } as CSSProperties}
          aria-busy="true"
          aria-label={text.common.loading}
        >
          {FALLBACK_TIERS.map((tier) => (
            <section
              className={`pricing-tier ${tier.highlight ? 'pricing-tier-highlight' : ''}`}
              key={`skeleton-${tier.code}`}
            >
              <div className="pricing-tier-head">
                <span className="pricing-tier-name">{text.pricing.plan[tier.code].name}</span>
              </div>
              <p className="pricing-tier-tagline">{text.pricing.plan[tier.code].tagline}</p>
              <div className="pricing-tier-price-block">
                <div className="pricing-skeleton-line pricing-skeleton-amount" />
                <div className="pricing-tier-price-meta" aria-hidden="true" />
              </div>
              <div className="pricing-tier-cta pricing-skeleton-line pricing-skeleton-cta" aria-hidden="true" />
              <div className="pricing-tier-section-label">
                <span className="pricing-skeleton-line pricing-skeleton-label" />
              </div>
              <ul className="pricing-tier-features" aria-hidden="true">
                {CORE_DIMENSION_KEYS.map((key) => (
                  <li key={key}>
                    <span className="pricing-tier-feature-name pricing-skeleton-line" />
                  </li>
                ))}
              </ul>
            </section>
          ))}
        </div>
      ) : (
        <div className="pricing-grid" style={{ '--pricing-cols': Math.max(tiers.length, 1) } as CSSProperties}>
          {tiers.map((tier) => {
            const perMonthCents = perMonthCentsFor(tier);
            const totalCents = cycleTotalCentsFor(tier, cycle);
            const savingsPct = savingsPercentFor(tier);
            const isPaidDiscounted = cycle !== 'monthly' && tier.monthlyCents > 0;
            const cycleUnitLabel = cycle === 'quarterly'
              ? (isEn ? 'quarter' : '季')
              : (isEn ? 'year' : '年');

            return (
              <section
                className={`pricing-tier ${tier.highlight ? 'pricing-tier-highlight' : ''}`}
                key={tier.id ?? tier.code}
              >
                {tier.highlight ? <span className="pricing-tier-top-glow" aria-hidden="true" /> : null}
                <div className="pricing-tier-head">
                  <span className="pricing-tier-name">{tier.name}</span>
                  {tier.highlight ? (
                    <span className="pricing-tier-flag">
                      <Sparkles size={11} aria-hidden="true" />
                      <span>{text.pricing.popular}</span>
                    </span>
                  ) : null}
                </div>
                <p className="pricing-tier-tagline">{tier.tagline}</p>

                <div className="pricing-tier-price-block">
                  <div className="pricing-tier-price">
                    <span className="pricing-tier-currency" aria-hidden="true">¥</span>
                    <span className="pricing-tier-amount">{formatPriceNumber(perMonthCents)}</span>
                    <span className="pricing-tier-cycle">/ {text.pricing.perMonth}</span>
                  </div>
                  <div className="pricing-tier-price-meta">
                    {isPaidDiscounted ? (
                      <>
                        <span className="pricing-tier-billed">
                          {isEn
                            ? `¥${formatPriceNumber(totalCents)} / ${cycleUnitLabel}`
                            : `${cycle === 'quarterly' ? text.pricing.cycleQuarterly : text.pricing.cycleYearly} ¥${formatPriceNumber(totalCents)}`}
                        </span>
                        {savingsPct > 0 ? (
                          <span className="pricing-tier-save-pill">
                            {isEn ? `Save ${savingsPct}%` : `省 ${savingsPct}%`}
                          </span>
                        ) : null}
                      </>
                    ) : tier.monthlyCents <= 0 ? (
                      <span className="pricing-tier-billed">
                        {isEn ? 'Forever free · No card needed' : '永久免费 · 无需绑卡'}
                      </span>
                    ) : (
                      <span className="pricing-tier-billed">
                        {isEn ? 'Billed monthly · Cancel anytime' : '按月灵活计费 · 随时升降档'}
                      </span>
                    )}
                  </div>
                </div>

                <Button
                  variant={tier.highlight ? 'primary' : 'secondary'}
                  className={`pricing-tier-cta ${tier.highlight ? 'pricing-tier-cta-featured' : ''}`}
                  disabled={
                    (checkout.isPending && checkout.variables?.id === tier.id)
                    || (tier.monthlyCents > 0 && tier.id == null)
                  }
                  onClick={() => handleSubscribe(tier)}
                >
                  {tier.monthlyCents <= 0
                    ? text.pricing.startFree
                    : (tier.id == null ? text.pricing.checkoutUnavailable : text.pricing.subscribe)}
                </Button>

                <div className="pricing-tier-section-label">
                  <span>{isEn ? 'Core Quotas' : '核心高频配额'}</span>
                  <span className="pricing-tier-section-count">{CORE_DIMENSION_KEYS.length}</span>
                </div>

                <ul className="pricing-tier-features">
                  {CORE_DIMENSION_KEYS.map((key) => {
                    const formatted = formatQuota(tier.quota[key]);
                    const unlimited = formatted === null;
                    return (
                      <li key={key} className={unlimited ? 'is-unlimited' : undefined}>
                        <span className={`pricing-tier-feature-icon ${unlimited ? 'is-infinity' : ''}`} aria-hidden="true">
                          {unlimited ? <InfinityIcon size={13} /> : <Check size={13} />}
                        </span>
                        <span className="pricing-tier-feature-name">{dimensionLabel(key)}</span>
                        <span className={`pricing-tier-feature-value ${unlimited ? 'is-unlimited' : ''}`}>
                          {formatted ?? text.pricing.unlimited}
                        </span>
                      </li>
                    );
                  })}
                </ul>
              </section>
            );
          })}
        </div>
      )}

      {tiers.length > 0 ? (
        <section className="pricing-matrix-card" aria-label={isEn ? 'Full quota comparison' : '完整配额对比矩阵'}>
          <div className="pricing-matrix-header">
            <div className="pricing-matrix-title-group">
              <span className="pricing-matrix-icon" aria-hidden="true">
                <Layers size={16} />
              </span>
              <div className="pricing-matrix-copy">
                <div className="pricing-matrix-title-row">
                  <span className="pricing-matrix-title">
                    {isEn ? 'Full Quota Matrix' : '完整配额对比矩阵'}
                  </span>
                  <span className="pricing-matrix-count-pill">
                    {isEn ? `${DIMENSION_KEYS.length} metrics` : `${DIMENSION_KEYS.length} 项全维度`}
                  </span>
                </div>
                <p className="pricing-matrix-desc">
                  {isEn
                    ? 'Side-by-side comparison across mailbox, API automation, and advanced/public planes.'
                    : '按邮箱与域名、API 与自动化、高级与公共平面分组，横向核对全档位配额上限。'}
                </p>
              </div>
            </div>
            <Button
              variant="secondary"
              size="sm"
              className="pricing-matrix-toggle"
              aria-expanded={matrixOpen}
              trailingIcon={
                <ChevronDown
                  size={15}
                  className={`pricing-matrix-chevron ${matrixOpen ? 'is-open' : ''}`}
                  aria-hidden="true"
                />
              }
              onClick={() => setMatrixOpen((open) => !open)}
            >
              {matrixOpen
                ? (isEn ? 'Collapse matrix' : '收起完整对比')
                : (isEn ? 'Expand all quotas' : '展开全部配额')}
            </Button>
          </div>

          {matrixOpen ? (
            <div className="pricing-matrix-scroll">
              <table className="pricing-matrix-table">
                <thead>
                  <tr>
                    <th scope="col" className="pricing-matrix-dim-col">
                      {isEn ? 'Quota Metric' : '配额维度'}
                    </th>
                    {tiers.map((tier) => (
                      <th
                        key={tier.id ?? tier.code}
                        scope="col"
                        className={`pricing-matrix-tier-col ${tier.highlight ? 'is-featured' : ''}`}
                      >
                        <span className="pricing-matrix-tier-head">
                          <span>{tier.name}</span>
                          {tier.highlight ? (
                            <span className="pricing-matrix-featured-dot" aria-hidden="true" />
                          ) : null}
                        </span>
                      </th>
                    ))}
                  </tr>
                </thead>
                <tbody>
                  {matrixGroups.map((group) => (
                    <MatrixGroupRows
                      key={group.id}
                      title={group.title}
                      keys={group.keys}
                      tiers={tiers}
                      dimensionLabel={dimensionLabel}
                      formatQuota={formatQuota}
                      unlimitedLabel={text.pricing.unlimited}
                    />
                  ))}
                </tbody>
              </table>
            </div>
          ) : null}
        </section>
      ) : null}

      <p className="pricing-footnote">{plansQuery.isError ? text.pricing.loadFailedHint : text.pricing.footnote}</p>

      <DialogShell
        open={manualDialog != null}
        titleId="pricing-manual-title"
        descriptionId="pricing-manual-desc"
        onClose={() => setManualDialog(null)}
      >
        <div className="modal-header">
          <div>
            <h2 id="pricing-manual-title">{text.pricing.manualTitle}</h2>
            <p id="pricing-manual-desc">{manualDialog?.instructions || text.billing.claimDesc}</p>
          </div>
          <IconButton title={text.common.close} onClick={() => setManualDialog(null)}>
            <X size={16} />
          </IconButton>
        </div>
        {manualDialog && (
          <div className="grid gap-3 p-4 text-sm">
            <div className="flex flex-wrap items-center justify-between gap-2 rounded-lg border border-[var(--border)] bg-[var(--soft)] px-3 py-2">
              <span className="text-xs text-[var(--muted)]">{text.pricing.manualOrderNo}</span>
              <span className="inline-flex items-center gap-1.5">
                <code className="font-mono text-xs font-medium">{manualDialog.order.order_no}</code>
                <IconButton title={text.common.copy} onClick={() => void copyOrderNo()}>
                  <Copy size={14} />
                </IconButton>
                {copiedOrderNo && <span className="text-xs text-[var(--good)]">{text.common.copied}</span>}
              </span>
            </div>
            <div className="flex items-center justify-between gap-2 rounded-lg border border-[var(--border)] bg-[var(--soft)] px-3 py-2">
              <span className="text-xs text-[var(--muted)]">{text.billing.colAmount}</span>
              <span className="font-semibold tabular-nums">¥{(manualDialog.order.amount_cents / 100).toFixed(2)}</span>
            </div>
            <Button
              variant="primary"
              type="button"
              className="mt-1 w-full"
              onClick={() => {
                setManualDialog(null);
                goToConsoleBilling();
              }}
            >
              {text.pricing.manualGotoBilling}
            </Button>
          </div>
        )}
      </DialogShell>
    </div>
  );
}

function MatrixGroupRows({
  title,
  keys,
  tiers,
  dimensionLabel,
  formatQuota,
  unlimitedLabel
}: {
  title: string;
  keys: readonly DimensionKey[];
  tiers: PricingTier[];
  dimensionLabel: (key: DimensionKey) => string;
  formatQuota: (value: number | undefined) => string | null;
  unlimitedLabel: string;
}) {
  return (
    <>
      <tr className="pricing-matrix-group-row">
        <th colSpan={tiers.length + 1} scope="colgroup">
          {title}
        </th>
      </tr>
      {keys.map((key) => (
        <tr key={key} className="pricing-matrix-data-row">
          <td className="pricing-matrix-dim-cell">{dimensionLabel(key)}</td>
          {tiers.map((tier) => {
            const formatted = formatQuota(tier.quota[key]);
            const unlimited = formatted === null;
            return (
              <td
                key={tier.id ?? tier.code}
                className={`pricing-matrix-val-cell ${tier.highlight ? 'is-featured' : ''}`}
              >
                {unlimited ? (
                  <span className="pricing-matrix-unlimited">
                    <InfinityIcon size={13} aria-hidden="true" />
                    <span>{unlimitedLabel}</span>
                  </span>
                ) : (
                  <span className="pricing-matrix-num">{formatted}</span>
                )}
              </td>
            );
          })}
        </tr>
      ))}
    </>
  );
}
