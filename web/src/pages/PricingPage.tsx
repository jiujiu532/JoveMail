import { useMemo, useState, type CSSProperties } from 'react';
import { useIsMutating, useQuery } from '@tanstack/react-query';
import { AnimatePresence, motion, useReducedMotion } from 'framer-motion';
import {
  ArrowUpRight,
  Check,
  Infinity as InfinityIcon,
  Layers,
  Mail,
  SlidersHorizontal,
  Webhook
} from 'lucide-react';
import { toast } from 'sonner';
import type { PlanQuotaValues } from '../api';
import { api } from '../api';
import { benefitLabel } from '../features/billing/planBenefits';
import type { BillingPlan, Payment } from '../features/billing/contracts';
import { PaymentDialog } from '../features/billing/PaymentDialog';
import { QUOTA_DIMENSION_KEYS } from '../lib/quotaDimensions';
import { useText } from '../locales';
import { navigatePublic } from '../lib/publicNav';
import { useAppStore } from '../store';
import { queryKeys } from '../lib/queryKeys';
import { formatQuotaValue } from '../lib/pricingQuota';
import { Button, PageHeader } from '../components/ui';
import '../styles/pricing.css';

type BillingCycle = 'monthly' | 'quarterly' | 'yearly';
type MatrixGroupId = 'mail' | 'api' | 'planes';
type MatrixFilter = 'all' | MatrixGroupId;

const CYCLE_MONTHS: Record<Exclude<BillingCycle, 'monthly'>, number> = {
  quarterly: 3,
  yearly: 12
};

const DIMENSION_KEYS = [
  ...QUOTA_DIMENSION_KEYS,
  'domain_free_monthly', 'rental_discount_bps'
] as const;

// 免费建箱与租金减免为独立权益，零值表示没有赠送或减免。
const isBenefit = (key: DimensionKey) => key === 'domain_free_monthly' || key === 'rental_discount_bps';

type DimensionKey = (typeof DIMENSION_KEYS)[number];

// 卡片优先列出建箱、收信和自动化权益。
const CARD_QUOTA_KEYS: readonly DimensionKey[] = [
  'domains',
  'mailboxes_total',
  'domain_mailbox_daily',
  'domain_mailbox_batch',
  'domain_free_monthly',
  'api_keys',
  'api_call_daily',
  'api_call_monthly',
  'webhooks',
  'remote_connections',
  'share_links',
  'mailbox_retention_days',
  'message_size_mb'
];

// 完整配额对比矩阵分组定义（按业务域分组，未命中维度自动归入末尾兜底组）。
const MATRIX_GROUP_DEFS: ReadonlyArray<{
  id: MatrixGroupId;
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
      'domain_mailbox_batch',
      'domain_free_monthly',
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
    titleZh: '高级邮箱',
    titleEn: 'Advanced Mail',
    keys: [
      'rental_discount_bps',
      'advanced_lease_total',
      'advanced_lease_daily',
      'advanced_lease_batch',
      'advanced_rps'
    ]
  }
];

type PricingTier = {
  id: number;
  code: string;
  name: string;
  tagline: string;
  highlight: boolean;
  monthlyCents: number;
  quarterlyCents: number;
  yearlyCents: number;
  benefitId?: number;
  quota: PlanQuotaValues;
};

function parsePlanQuota(plan: BillingPlan): PlanQuotaValues {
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

// 拆分整数与小数部分，保持价格数字清晰对齐（¥29 + .90）。
function splitPriceParts(cents: number): { whole: string; frac: string } {
  const formatted = formatPriceNumber(cents);
  const dotIdx = formatted.indexOf('.');
  if (dotIdx < 0) return { whole: formatted, frac: '' };
  return {
    whole: formatted.slice(0, dotIdx),
    frac: formatted.slice(dotIdx)
  };
}

// 判定单行指标的跨档位特征：是否全不限、是否存在差异、以及对数比例量级条宽度。
function analyzeRowMetrics(tiers: PricingTier[], key: DimensionKey) {
  const rawValues = tiers.map((tier) => {
    const val = tier.quota[key];
    return val === undefined || val <= 0 ? 0 : val;
  });
  const allUnlimited = !isBenefit(key) && rawValues.every((v) => v === 0);
  const uniqueCount = new Set(rawValues).size;
  const hasVariation = uniqueCount > 1;
  const finiteValues = rawValues.filter((v) => v > 0);
  const maxFinite = finiteValues.length > 0 ? Math.max(...finiteValues) : 0;
  const hasUnlimited = !isBenefit(key) && rawValues.some((v) => v === 0);

  // 对数映射确保跨度大的指标（如 10 → 100 → 500 → ∞）每一档都有清晰肉眼可读的梯度条。
  const barPercentFor = (raw: number): number => {
    if (!hasVariation) return 0;
    if (raw === 0) return isBenefit(key) ? 0 : 100;
    if (maxFinite <= 0) return 100;
    const upper = hasUnlimited ? Math.log10(maxFinite * 3.2 + 1) : Math.log10(maxFinite + 1);
    if (upper <= 0) return 100;
    const ratio = Math.log10(raw + 1) / upper;
    return Math.round(Math.max(14, Math.min(hasUnlimited ? 84 : 100, ratio * 100)));
  };

  return { allUnlimited, hasVariation, rawValues, barPercentFor };
}

function renderGroupIcon(id: MatrixGroupId) {
  if (id === 'mail') return <Mail size={14} aria-hidden="true" />;
  if (id === 'api') return <Webhook size={14} aria-hidden="true" />;
  return <Layers size={14} aria-hidden="true" />;
}

type PricingPageProps = {
  variant?: 'console' | 'public';
  signedIn?: boolean;
};

export function PricingPage({ variant = 'console', signedIn = false }: PricingPageProps) {
  const text = useText();
  const language = useAppStore((state) => state.language);
  const setPage = useAppStore((state) => state.setPage);
  const reduceMotion = useReducedMotion();
  const isPublic = variant === 'public';
  const isEn = language === 'en-US';
  const [cycle, setCycle] = useState<BillingCycle>('monthly');
  const [matrixFilter, setMatrixFilter] = useState<MatrixFilter>('all');
  const [onlyDifferences, setOnlyDifferences] = useState(false);
  const [hoveredTierCode, setHoveredTierCode] = useState<string | null>(null);
  const [payment, setPayment] = useState<Payment | null>(null);
  const busy = useIsMutating({ mutationKey: ['billing-payment'] }) > 0 || payment !== null;

  const plansQuery = useQuery({
    queryKey: queryKeys.plans,
    queryFn: ({ signal }) => api<{ plans: BillingPlan[] }>('/api/plans', { signal }),
    staleTime: 60_000
  });

  const tiers: PricingTier[] = useMemo(() => {
    if (plansQuery.isError) return [];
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
        benefitId: plan.current_benefit_id ?? undefined,
        quota: {
          ...parsePlanQuota(plan),
          domain_free_monthly: plan.domain_free_monthly,
          rental_discount_bps: plan.rental_discount_bps
        }
      }));
    }
    return [];
  }, [plansQuery.data, plansQuery.isError, text]);

  const cycleTabs = [
    { value: 'monthly', label: text.pricing.cycleMonthly },
    { value: 'quarterly', label: text.pricing.cycleQuarterly },
    { value: 'yearly', label: text.pricing.cycleYearly }
  ] as const;

  // 明确设置的周期价优先，未设置时与服务端 Quote 按十分位整数舍入。
  const cycleTotalCentsFor = (tier: PricingTier, targetCycle: BillingCycle) => {
    if (tier.monthlyCents <= 0) return 0;
    if (targetCycle === 'monthly') return tier.monthlyCents;
    const quarterly = targetCycle === 'quarterly';
    const explicit = quarterly ? tier.quarterlyCents : tier.yearlyCents;
    return explicit || Math.floor((tier.monthlyCents * (quarterly ? 27 : 84) + 5) / 10);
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

  const dimensionLabel = (key: DimensionKey) => benefitLabel(key, text, isEn);

  // 构建完整配额矩阵分组，覆盖 QUOTA_DIMENSION_KEYS 中的全部配额。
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

  // 按交互筛选（分组 + 仅看差异）计算当前展示分组与可见维度总数。
  const filteredMatrix = useMemo(() => {
    const groups = matrixGroups
      .filter((group) => matrixFilter === 'all' || group.id === matrixFilter)
      .map((group) => {
        const rows = group.keys
          .map((key) => ({ key, analysis: analyzeRowMetrics(tiers, key) }))
          .filter((row) => !onlyDifferences || row.analysis.hasVariation);
        return { ...group, rows };
      })
      .filter((group) => group.rows.length > 0);

    const visibleCount = groups.reduce((acc, g) => acc + g.rows.length, 0);
    return { groups, visibleCount };
  }, [matrixGroups, matrixFilter, onlyDifferences, tiers]);

  const diffCountTotal = useMemo(
    () => DIMENSION_KEYS.filter((key) => analyzeRowMetrics(tiers, key).hasVariation).length,
    [tiers]
  );

  const goToLoginForConsolePricing = () => {
    navigatePublic('/login?redirect=%2Fapp%2Fpricing');
  };

  const goToConsoleBilling = () => {
    if (isPublic) {
      navigatePublic('/app/billing');
      return;
    }
    setPage('billing');
  };

  const handleSubscribe = (tier: PricingTier) => {
    if (busy) return;
    if (tier.monthlyCents <= 0) {
      toast.info(text.pricing.freeNoCheckout);
      return;
    }
    if (isPublic && !signedIn) {
      goToLoginForConsolePricing();
      return;
    }
    const cents = cycleTotalCentsFor(tier, cycle);
    if (!tier.id || !Number.isSafeInteger(cents) || cents <= 0) {
      toast.error(text.pricing.checkoutUnavailable);
      return;
    }
    setPayment({
      kind: 'plan',
      id: tier.id,
      name: tier.name,
      duration: cycle,
      cents,
      ...(tier.benefitId ? { benefitId: tier.benefitId } : {})
    });
  };

  const formatQuota = (key: DimensionKey, value: number | undefined) => {
    if (!isBenefit(key)) return formatQuotaValue(value, language);
    if (value == null || !Number.isSafeInteger(value)) return '—';
    return key === 'rental_discount_bps' ? `${value / 100}%` : value.toLocaleString(language);
  };

  const cycleHintText = isEn
    ? 'Same-plan renewals add time. The highest active tier applies while all terms keep running.'
    : '同档续费累加时长，最高有效档整档生效，其他档位继续计时。';

  const specGridStyle = {
    '--spec-tiers': Math.max(tiers.length, 1)
  } as CSSProperties;

  return (
    <div className="pricing-page">
      {!isPublic ? <PageHeader title={text.page.pricing} /> : null}
      <header className={`pricing-stage-bar ${isPublic ? 'is-public' : 'is-console'}`}>
        <div className="pricing-stage-lead">
          {isPublic ? (
            <>
              <h1 className="pricing-public-title">{text.pricing.title}</h1>
              <p className="pricing-public-sub">{text.pricing.subtitle}</p>
            </>
          ) : (
            <div className="pricing-console-lead">
              <span className={`pricing-cycle-pulse ${cycle !== 'monthly' ? 'is-saving' : ''}`} aria-hidden="true" />
              <span className="pricing-cycle-note">{cycleHintText}</span>
            </div>
          )}
        </div>

        <div className="pricing-cycle-dock" role="tablist" aria-label={text.pricing.cycleAria}>
          {cycleTabs.map((item) => {
            const active = cycle === item.value;
            return (
              <button
                key={item.value}
                type="button"
                role="tab"
                aria-selected={active}
                className={`pricing-cycle-btn ${active ? 'is-active' : ''}`}
                disabled={busy}
                onClick={() => setCycle(item.value)}
              >
                {active ? (
                  <motion.span
                    layoutId="pricing-cycle-pill"
                    className="pricing-cycle-pill"
                    transition={
                      reduceMotion
                        ? { duration: 0 }
                        : { type: 'spring', stiffness: 460, damping: 34 }
                    }
                  />
                ) : null}
                <span className="pricing-cycle-btn-inner">
                  <span>{item.label}</span>
                </span>
              </button>
            );
          })}
        </div>
      </header>

      {plansQuery.isPending ? (
        <div
          className={`pricing-deck ${isPublic ? 'is-public' : ''}`}
          style={{ '--pricing-cols': 4 } as CSSProperties}
          aria-busy="true"
          aria-label={text.common.loading}
        >
          {[0, 1, 2, 3].map((index) => (
            <section className="pricing-card" key={index} aria-hidden="true">
              <div className="pricing-skeleton-line pricing-skeleton-row-lbl" />
              <div className="pricing-price-stage">
                <div className="pricing-skeleton-line pricing-skeleton-amount" />
                <div className="pricing-price-meta" aria-hidden="true" />
              </div>
              <ul className="pricing-quota-list" aria-hidden="true">
                {CARD_QUOTA_KEYS.map((key) => (
                  <li className="pricing-quota-item" key={key}>
                    <span className="pricing-skeleton-line pricing-skeleton-row-lbl" />
                    <span className="pricing-skeleton-line pricing-skeleton-row-val" />
                  </li>
                ))}
              </ul>
              <div className="pricing-card-cta pricing-skeleton-line pricing-skeleton-cta" aria-hidden="true" />
            </section>
          ))}
        </div>
      ) : plansQuery.isError ? (
        <div className="flex flex-wrap items-center justify-center gap-3 py-6" role="alert">
          {isEn ? 'Could not load current plans or prices.' : '暂时无法读取本站套餐与价格。'}
          <Button variant="secondary" onClick={() => void plansQuery.refetch()} disabled={plansQuery.isFetching}>{text.common.retry}</Button>
        </div>
      ) : tiers.length === 0 ? (
        <p className="pricing-footnote">{isEn ? 'No plans are currently listed.' : '当前没有在售套餐。'}</p>
      ) : (
        <div
          className={`pricing-deck ${isPublic ? 'is-public' : ''}`}
          style={{ '--pricing-cols': Math.max(tiers.length, 1) } as CSSProperties}
        >
          {tiers.map((tier) => {
            const isFeatured = tier.highlight;
            const isFree = tier.monthlyCents <= 0;
            const perMonthCents = perMonthCentsFor(tier);
            const totalCents = cycleTotalCentsFor(tier, cycle);
            const savingsPct = savingsPercentFor(tier);
            const isPaidDiscounted = cycle !== 'monthly' && !isFree;
            const parts = splitPriceParts(perMonthCents);
            const cycleUnitLabel = cycle === 'quarterly'
              ? (isEn ? 'quarter' : '季')
              : (isEn ? 'year' : '年');

            return (
              <section
                className={`pricing-card ${isFeatured ? 'is-featured' : ''}`}
                key={tier.id ?? tier.code}
                onMouseEnter={() => setHoveredTierCode(tier.code)}
                onMouseLeave={() => setHoveredTierCode(null)}
              >
                {isFeatured ? (
                  <span className="pricing-popular-badge">{text.pricing.popular}</span>
                ) : null}

                <h2 className="pricing-card-name">{tier.name}</h2>

                <div className="pricing-price-stage">
                  {isFree ? (
                    <div className="pricing-price-figure">
                      <span className="pricing-price-free">{text.pricing.free}</span>
                    </div>
                  ) : (
                    <div className="pricing-price-figure">
                      <span className="pricing-price-currency" aria-hidden="true">¥</span>
                      <div className="pricing-price-roller">
                        <AnimatePresence mode="popLayout" initial={false}>
                          <motion.span
                            key={`${tier.code}-${cycle}-${perMonthCents}`}
                            className="pricing-price-digits"
                            initial={reduceMotion ? false : { opacity: 0, y: 7 }}
                            animate={{ opacity: 1, y: 0 }}
                            exit={reduceMotion ? undefined : { opacity: 0, y: -7 }}
                            transition={{ duration: reduceMotion ? 0 : 0.2, ease: [0.22, 1, 0.36, 1] }}
                          >
                            <span className="pricing-price-whole">{parts.whole}</span>
                            {parts.frac ? <span className="pricing-price-frac">{parts.frac}</span> : null}
                          </motion.span>
                        </AnimatePresence>
                      </div>
                      <span className="pricing-price-unit">/{text.pricing.perMonth}</span>
                    </div>
                  )}

                  <div className="pricing-price-meta">
                    {isPaidDiscounted ? (
                      <>
                        <span className="pricing-price-billed">
                          {isEn
                            ? `¥${formatPriceNumber(totalCents)} / ${cycleUnitLabel}`
                            : `${cycle === 'quarterly' ? text.pricing.cycleQuarterly : text.pricing.cycleYearly} ¥${formatPriceNumber(totalCents)}`}
                        </span>
                        {savingsPct > 0 ? (
                          <span className="pricing-save-tag">
                            {isEn ? `Save ${savingsPct}%` : `立省 ${savingsPct}%`}
                          </span>
                        ) : null}
                      </>
                    ) : isFree ? (
                      <span className="pricing-price-billed">
                        {isEn ? 'Forever free · No card needed' : '永久免费 · 开箱即用'}
                      </span>
                    ) : (
                      <span className="pricing-price-billed">
                        {isEn ? 'One payment · 30 days' : '单次支付 · 30 天'}
                      </span>
                    )}
                  </div>
                </div>

                <p className="pricing-card-tagline">{tier.tagline}</p>

                <ul className="pricing-quota-list" aria-label={isEn ? 'Included quotas' : '核心配额'}>
                  {CARD_QUOTA_KEYS.map((key) => {
                    const formatted = formatQuota(key, tier.quota[key]);
                    const unlimited = formatted === null;
                    return (
                      <li className="pricing-quota-item" key={key}>
                        <span className={`pricing-quota-check ${unlimited ? 'is-unlimited' : ''}`} aria-hidden="true">
                          <Check size={14} strokeWidth={2.3} />
                        </span>
                        <span className="pricing-quota-label">{dimensionLabel(key)}</span>
                        <span className={`pricing-quota-val ${unlimited ? 'is-unlimited' : ''}`}>
                          {unlimited ? text.pricing.unlimited : formatted}
                        </span>
                      </li>
                    );
                  })}
                </ul>

                <Button
                  variant={isFeatured ? 'primary' : 'secondary'}
                  className={`pricing-card-cta ${isFeatured ? 'is-featured' : 'is-standard'}`}
                  disabled={busy}
                  onClick={() => handleSubscribe(tier)}
                >
                  <span>
                    {isFree
                      ? text.pricing.startFree
                      : text.pricing.subscribe}
                  </span>
                  {!isFree ? (
                    <ArrowUpRight size={14} className="pricing-cta-arrow" aria-hidden="true" />
                  ) : null}
                </Button>
              </section>
            );
          })}
        </div>
      )}

      {tiers.length > 0 ? (
        <section className="pricing-spec-section" aria-label={isEn ? 'Full quota comparison' : '完整权益对比'}>
          <div className="pricing-spec-toolbar">
            <div className="pricing-spec-heading">
              <h2 className="pricing-spec-title">
                {isEn ? 'Full Quota Matrix' : '完整权益对比'}
              </h2>
              <span className="pricing-spec-badge">
                {onlyDifferences
                  ? (isEn ? `${filteredMatrix.visibleCount} diffs` : `${filteredMatrix.visibleCount} 项差异`)
                  : (isEn ? `${DIMENSION_KEYS.length} metrics` : `${DIMENSION_KEYS.length} 项全维度`)}
              </span>
            </div>

            <div className="pricing-spec-controls">
              <div className="pricing-spec-filters" role="group" aria-label={isEn ? 'Filter category' : '按业务域筛选'}>
                <button
                  type="button"
                  className={`pricing-filter-chip ${matrixFilter === 'all' ? 'is-active' : ''}`}
                  onClick={() => setMatrixFilter('all')}
                >
                  {isEn ? 'All' : '全部'}
                  <span className="pricing-filter-count">{DIMENSION_KEYS.length}</span>
                </button>
                {matrixGroups.map((group) => (
                  <button
                    key={group.id}
                    type="button"
                    className={`pricing-filter-chip ${matrixFilter === group.id ? 'is-active' : ''}`}
                    onClick={() => setMatrixFilter(group.id)}
                  >
                    {group.title}
                    <span className="pricing-filter-count">{group.keys.length}</span>
                  </button>
                ))}
              </div>

              <button
                type="button"
                role="switch"
                aria-checked={onlyDifferences}
                className={`pricing-diff-toggle ${onlyDifferences ? 'is-active' : ''}`}
                onClick={() => setOnlyDifferences((prev) => !prev)}
              >
                <SlidersHorizontal size={13} aria-hidden="true" />
                <span>{isEn ? 'Differences only' : '仅看差异项'}</span>
                <span className="pricing-diff-count">{diffCountTotal}</span>
              </button>
            </div>
          </div>

          <div className="pricing-spec-board" style={specGridStyle}>
            <div className="pricing-spec-scroll">
              <div className="pricing-spec-inner">
                {/* 顶部粘性档位头栏：滚动核对配额时可随时直达开通 */}
                <div className="pricing-spec-thead" role="row">
                  <div className="pricing-spec-th-metric" role="columnheader">
                    <span className="pricing-spec-th-label">
                      {isEn ? 'Metric / Plane' : '配额维度'}
                    </span>
                    <span className="pricing-spec-th-hint">
                      {isEn ? 'Log-scale capacity bars' : '量级条直观呈现档位跨度'}
                    </span>
                  </div>
                  {tiers.map((tier) => {
                    const isFeatured = tier.highlight;
                    const isFree = tier.monthlyCents <= 0;
                    const isHovered = hoveredTierCode === tier.code;
                    return (
                      <div
                        key={tier.id ?? tier.code}
                        role="columnheader"
                        className={`pricing-spec-th-tier ${isFeatured ? 'is-featured' : ''} ${isHovered ? 'is-col-hover' : ''}`}
                        onMouseEnter={() => setHoveredTierCode(tier.code)}
                        onMouseLeave={() => setHoveredTierCode(null)}
                      >
                        <div className="pricing-spec-tier-top">
                          <span className="pricing-spec-tier-name">{tier.name}</span>
                          {isFeatured ? (
                            <span className="pricing-spec-tier-tag is-featured">{text.pricing.popular}</span>
                          ) : null}
                        </div>
                        <div className="pricing-spec-tier-foot">
                          <div className="pricing-spec-tier-price">
                            {isFree ? (
                              text.pricing.free
                            ) : (
                              <>
                                ¥{formatPriceNumber(perMonthCentsFor(tier))}
                                <span>/{text.pricing.perMonth}</span>
                              </>
                            )}
                          </div>
                          <button
                            type="button"
                            className={`pricing-spec-mini-cta ${isFeatured ? 'is-featured' : ''}`}
                            disabled={busy}
                            onClick={() => handleSubscribe(tier)}
                          >
                            {isFree
                              ? (isEn ? 'Free' : '免费')
                              : (isEn ? 'Select' : '开通')}
                          </button>
                        </div>
                      </div>
                    );
                  })}
                </div>

                {/* 分组配额区块：默认全部展开、零折叠 */}
                <div className="pricing-spec-body">
                  {filteredMatrix.groups.map((group) => (
                    <div className="pricing-spec-group" key={group.id}>
                      <div className="pricing-spec-group-head">
                        <span className="pricing-spec-group-icon">{renderGroupIcon(group.id)}</span>
                        <span className="pricing-spec-group-title">{group.title}</span>
                        <span className="pricing-spec-group-num">{group.rows.length}</span>
                      </div>

                      {group.rows.map(({ key, analysis }) => (
                        <div
                          key={key}
                          className={`pricing-spec-row ${analysis.allUnlimited ? 'is-all-unlimited' : ''}`}
                          role="row"
                        >
                          <div className="pricing-spec-dim" role="rowheader">
                            <span className="pricing-spec-dim-name">{dimensionLabel(key)}</span>
                            {analysis.allUnlimited ? (
                              <span className="pricing-spec-same-pill">
                                {isEn ? 'All unlimited' : '全档不限'}
                              </span>
                            ) : !analysis.hasVariation ? (
                              <span className="pricing-spec-same-pill">
                                {isEn ? 'Same' : '全档一致'}
                              </span>
                            ) : null}
                          </div>

                          {tiers.map((tier, idx) => {
                            const isFeatured = tier.highlight;
                            const isFree = tier.monthlyCents <= 0;
                            const raw = analysis.rawValues[idx] ?? 0;
                            const formatted = formatQuota(key, tier.quota[key]);
                            const unlimited = formatted === null;
                            const barPct = analysis.barPercentFor(raw);
                            const isHovered = hoveredTierCode === tier.code;

                            return (
                              <div
                                key={tier.id ?? tier.code}
                                role="cell"
                                className={`pricing-spec-cell ${isFeatured ? 'is-featured' : ''} ${isHovered ? 'is-col-hover' : ''}`}
                                onMouseEnter={() => setHoveredTierCode(tier.code)}
                                onMouseLeave={() => setHoveredTierCode(null)}
                              >
                                <div className="pricing-spec-cell-main">
                                  {unlimited ? (
                                    analysis.allUnlimited ? (
                                      <span className="pricing-spec-val-quiet">
                                        {text.pricing.unlimited}
                                      </span>
                                    ) : (
                                      <span className={`pricing-spec-val-inf ${isFeatured ? 'is-featured' : ''}`}>
                                        <InfinityIcon size={12} strokeWidth={2.3} aria-hidden="true" />
                                        <span>{text.pricing.unlimited}</span>
                                      </span>
                                    )
                                  ) : (
                                    <span
                                      className={`pricing-spec-val-num ${isFeatured ? 'is-featured' : isFree ? 'is-free' : ''}`}
                                    >
                                      {formatted}
                                    </span>
                                  )}
                                </div>

                                {analysis.hasVariation ? (
                                  <div className="pricing-spec-meter" aria-hidden="true">
                                    <span
                                      className={`pricing-spec-meter-fill ${isFeatured ? 'is-featured' : ''} ${unlimited ? 'is-unlimited' : ''}`}
                                      style={{ width: `${barPct}%` }}
                                    />
                                  </div>
                                ) : null}
                              </div>
                            );
                          })}
                        </div>
                      ))}
                    </div>
                  ))}
                </div>
              </div>
            </div>
          </div>
        </section>
      ) : null}

      {tiers.length > 0 && (
        <p className="pricing-footnote">
          {isEn
            ? 'Public and private domains share holding, daily and batch limits. Private addresses are free. For public addresses, use plan credits, wallet funds, or credits first and funds for the rest. Credits reset each calendar month without rollover. Plan changes keep the amount already used. Existing mailboxes keep their expiry. Site limits apply to batch sizes, message sizes and retention. Advanced leases also depend on stock.'
            : '公共与私有域名共用持有、每日新建和单批上限。私有域名免费，公共域名可选套餐抵扣、余额支付或先抵扣再用余额补差。每月 1 日重置抵扣量，不结转，换档沿用当月已用量。降档保留原箱期限，满额暂停新增。单批数量、单封大小和保留期还受站点上限约束，高级邮箱租用受实际库存限制。'}
        </p>
      )}
      {payment && <PaymentDialog item={payment} onClose={() => setPayment(null)} onOrders={() => {
        setPayment(null);
        goToConsoleBilling();
      }} />}
    </div>
  );
}
