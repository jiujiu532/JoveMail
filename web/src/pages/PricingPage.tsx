import { useMemo, useState, type CSSProperties } from 'react';
import { useMutation, useQuery } from '@tanstack/react-query';
import { AnimatePresence, motion, useReducedMotion } from 'framer-motion';
import {
  ArrowUpRight,
  Check,
  Copy,
  Crown,
  Infinity as InfinityIcon,
  Layers,
  Mail,
  SlidersHorizontal,
  Sparkles,
  Webhook,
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
import { DialogShell, IconButton } from '../components/shared';
import '../styles/pricing.css';

type BillingCycle = 'monthly' | 'quarterly' | 'yearly';
type MatrixGroupId = 'mail' | 'api' | 'planes';
type MatrixFilter = 'all' | MatrixGroupId;

const CYCLE_MONTHS: Record<Exclude<BillingCycle, 'monthly'>, number> = {
  quarterly: 3,
  yearly: 12
};

const DIMENSION_KEYS = QUOTA_DIMENSION_KEYS;

type DimensionKey = (typeof DIMENSION_KEYS)[number];

// 卡片内 2×2 关键容量磁贴（3 秒扫完 4 档核心量级差异）。
const CARD_CAP_KEYS: readonly DimensionKey[] = [
  'mailboxes_total',
  'api_call_daily',
  'domains',
  'mailbox_retention_days'
];

// 卡片底部 3 项精炼规格行（与 2×2 磁贴互补，避免 28 行重复清单）。
const CARD_PERK_KEYS: readonly DimensionKey[] = [
  'remote_connections',
  'api_keys',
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

type TierVisualRole = 'free' | 'standard' | 'featured' | 'flagship';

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

// 拆分整数与小数部分，支持刊物级阶梯排印（¥29 + .90）。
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
  const allUnlimited = rawValues.every((v) => v === 0);
  const uniqueCount = new Set(rawValues).size;
  const hasVariation = uniqueCount > 1;
  const finiteValues = rawValues.filter((v) => v > 0);
  const maxFinite = finiteValues.length > 0 ? Math.max(...finiteValues) : 0;
  const hasUnlimited = rawValues.some((v) => v === 0);

  // 对数映射确保跨度大的指标（如 10 → 100 → 500 → ∞）每一档都有清晰肉眼可读的梯度条。
  const barPercentFor = (raw: number): number => {
    if (!hasVariation) return 0;
    if (raw === 0) return 100;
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

  // 为每档分配建筑材质角色：Free 雾面纸 / Plus 暖纸白 / Pro 焦陶焦点 / 最高价非推荐档 深焙黑咖旗舰。
  const tierRoles = useMemo(() => {
    const map = new Map<string, TierVisualRole>();
    const paidTiers = tiers.filter((t) => t.monthlyCents > 0);
    const highestPaid = paidTiers.reduce<PricingTier | null>(
      (best, current) => (!best || current.monthlyCents > best.monthlyCents ? current : best),
      null
    );
    tiers.forEach((tier) => {
      if (tier.highlight) {
        map.set(tier.code, 'featured');
      } else if (tier.monthlyCents <= 0) {
        map.set(tier.code, 'free');
      } else if (highestPaid && tier.code === highestPaid.code && paidTiers.length >= 3) {
        map.set(tier.code, 'flagship');
      } else {
        map.set(tier.code, 'standard');
      }
    });
    return map;
  }, [tiers]);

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

    return [
      { value: 'monthly' as BillingCycle, label: text.pricing.cycleMonthly, badge: undefined },
      {
        value: 'quarterly' as BillingCycle,
        label: text.pricing.cycleQuarterly,
        badge: hasQuarterlyDiscount ? (isEn ? '-10%' : '9 折') : undefined
      },
      {
        value: 'yearly' as BillingCycle,
        label: text.pricing.cycleYearly,
        badge: hasYearlyDiscount ? (isEn ? '-30%' : '7 折') : undefined
      }
    ];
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

  const capUnitSuffix = (key: DimensionKey) => {
    if (key === 'mailbox_retention_days') return isEn ? 'd' : '天';
    if (key === 'message_size_mb') return 'MB';
    return '';
  };

  const copyOrderNo = async () => {
    if (!manualDialog) return;
    try {
      await navigator.clipboard.writeText(manualDialog.order.order_no);
      setCopiedOrderNo(true);
    } catch {
      setCopiedOrderNo(false);
    }
  };

  const cycleHintText = useMemo(() => {
    if (cycle === 'yearly') {
      return isEn ? 'Yearly billing active · Save up to 30%' : '已切换年付计费 · 享 7 折最高立省 30%';
    }
    if (cycle === 'quarterly') {
      return isEn ? 'Quarterly billing active · Save 10%' : '已切换季付计费 · 享 9 折优惠';
    }
    return isEn ? 'Switch cycles anytime · Save up to 30% on yearly' : '随时升级或切换周期 · 年付直降 30%';
  }, [cycle, isEn]);

  const specGridStyle = {
    '--spec-tiers': Math.max(tiers.length, 1)
  } as CSSProperties;

  return (
    <div className="pricing-page">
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
                  {item.badge ? (
                    <span className={`pricing-cycle-chip ${active ? 'is-active' : ''}`}>{item.badge}</span>
                  ) : null}
                </span>
              </button>
            );
          })}
        </div>
      </header>

      {plansQuery.isPending ? (
        <div
          className="pricing-deck"
          style={{ '--pricing-cols': FALLBACK_TIERS.length } as CSSProperties}
          aria-busy="true"
          aria-label={text.common.loading}
        >
          {FALLBACK_TIERS.map((tier) => (
            <section
              className={`pricing-card ${
                tier.highlight
                  ? 'is-featured'
                  : tier.code === 'max'
                    ? 'is-flagship'
                    : tier.code === 'free'
                      ? 'is-free'
                      : 'is-standard'
              }`}
              key={`skeleton-${tier.code}`}
            >
              <div className="pricing-card-top">
                <span className="pricing-card-name">{text.pricing.plan[tier.code].name}</span>
              </div>
              <p className="pricing-card-tagline">{text.pricing.plan[tier.code].tagline}</p>
              <div className="pricing-price-stage">
                <div className="pricing-skeleton-line pricing-skeleton-amount" />
                <div className="pricing-price-meta" aria-hidden="true" />
              </div>
              <div className="pricing-card-cta pricing-skeleton-line pricing-skeleton-cta" aria-hidden="true" />
              <div className="pricing-cap-grid" aria-hidden="true">
                {CARD_CAP_KEYS.map((key) => (
                  <div className="pricing-cap-tile" key={key}>
                    <span className="pricing-skeleton-line pricing-skeleton-cap-val" />
                    <span className="pricing-skeleton-line pricing-skeleton-cap-lbl" />
                  </div>
                ))}
              </div>
            </section>
          ))}
        </div>
      ) : (
        <div
          className="pricing-deck"
          style={{ '--pricing-cols': Math.max(tiers.length, 1) } as CSSProperties}
        >
          {tiers.map((tier) => {
            const role = tierRoles.get(tier.code) ?? 'standard';
            const perMonthCents = perMonthCentsFor(tier);
            const totalCents = cycleTotalCentsFor(tier, cycle);
            const savingsPct = savingsPercentFor(tier);
            const isPaidDiscounted = cycle !== 'monthly' && tier.monthlyCents > 0;
            const parts = splitPriceParts(perMonthCents);
            const cycleUnitLabel = cycle === 'quarterly'
              ? (isEn ? 'quarter' : '季')
              : (isEn ? 'year' : '年');
            const isCheckoutBusy = checkout.isPending && checkout.variables?.id === tier.id;

            return (
              <section
                className={`pricing-card is-${role}`}
                key={tier.id ?? tier.code}
                onMouseEnter={() => setHoveredTierCode(tier.code)}
                onMouseLeave={() => setHoveredTierCode(null)}
              >
                <div className="pricing-card-top">
                  <div className="pricing-card-identity">
                    <h2 className="pricing-card-name">{tier.name}</h2>
                    {role === 'featured' ? (
                      <span className="pricing-role-pill is-featured">
                        <Sparkles size={11} aria-hidden="true" />
                        <span>{text.pricing.popular}</span>
                      </span>
                    ) : role === 'flagship' ? (
                      <span className="pricing-role-pill is-flagship">
                        <Crown size={11} aria-hidden="true" />
                        <span>{isEn ? 'Flagship' : '旗舰满配'}</span>
                      </span>
                    ) : null}
                  </div>
                  <p className="pricing-card-tagline">{tier.tagline}</p>
                </div>

                <div className="pricing-price-stage">
                  <div className="pricing-price-figure">
                    <span className="pricing-price-currency" aria-hidden="true">¥</span>
                    <div className="pricing-price-roller">
                      <AnimatePresence mode="popLayout" initial={false}>
                        <motion.span
                          key={`${tier.code}-${cycle}-${perMonthCents}`}
                          className="pricing-price-digits"
                          initial={reduceMotion ? false : { opacity: 0, y: 8 }}
                          animate={{ opacity: 1, y: 0 }}
                          exit={reduceMotion ? undefined : { opacity: 0, y: -8 }}
                          transition={{ duration: reduceMotion ? 0 : 0.2, ease: [0.22, 1, 0.36, 1] }}
                        >
                          <span className="pricing-price-whole">{parts.whole}</span>
                          {parts.frac ? <span className="pricing-price-frac">{parts.frac}</span> : null}
                        </motion.span>
                      </AnimatePresence>
                    </div>
                    <span className="pricing-price-unit">/ {text.pricing.perMonth}</span>
                  </div>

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
                    ) : tier.monthlyCents <= 0 ? (
                      <span className="pricing-price-billed">
                        {isEn ? 'Forever free · No card needed' : '永久免费 · 开箱即用'}
                      </span>
                    ) : (
                      <span className="pricing-price-billed">
                        {isEn ? 'Monthly flexible · Upgrade anytime' : '按月灵活计费 · 随时升降档'}
                      </span>
                    )}
                  </div>
                </div>

                <Button
                  variant={role === 'featured' ? 'primary' : 'secondary'}
                  className={`pricing-card-cta is-${role}`}
                  disabled={isCheckoutBusy || (tier.monthlyCents > 0 && tier.id == null)}
                  onClick={() => handleSubscribe(tier)}
                >
                  <span>
                    {tier.monthlyCents <= 0
                      ? text.pricing.startFree
                      : (tier.id == null ? text.pricing.checkoutUnavailable : text.pricing.subscribe)}
                  </span>
                  {tier.monthlyCents > 0 && tier.id != null ? (
                    <ArrowUpRight size={14} className="pricing-cta-arrow" aria-hidden="true" />
                  ) : null}
                </Button>

                <div className="pricing-cap-grid" aria-label={isEn ? 'Key capacities' : '核心容量'}>
                  {CARD_CAP_KEYS.map((key) => {
                    const formatted = formatQuota(tier.quota[key]);
                    const unlimited = formatted === null;
                    const suffix = unlimited ? '' : capUnitSuffix(key);
                    return (
                      <div className={`pricing-cap-tile ${unlimited ? 'is-unlimited' : ''}`} key={key}>
                        <span className="pricing-cap-label">{dimensionLabel(key)}</span>
                        <span className={`pricing-cap-value ${unlimited ? 'is-unlimited' : ''}`}>
                          {unlimited ? (
                            <>
                              <InfinityIcon size={14} strokeWidth={2.2} aria-hidden="true" />
                              <span>{text.pricing.unlimited}</span>
                            </>
                          ) : (
                            <>
                              <span>{formatted}</span>
                              {suffix ? <small className="pricing-cap-suffix">{suffix}</small> : null}
                            </>
                          )}
                        </span>
                      </div>
                    );
                  })}
                </div>

                <ul className="pricing-perk-list">
                  {CARD_PERK_KEYS.map((key) => {
                    const formatted = formatQuota(tier.quota[key]);
                    const unlimited = formatted === null;
                    return (
                      <li key={key}>
                        <span className={`pricing-perk-mark ${unlimited ? 'is-unlimited' : ''}`} aria-hidden="true">
                          {unlimited ? <InfinityIcon size={12} strokeWidth={2.2} /> : <Check size={12} strokeWidth={2.5} />}
                        </span>
                        <span className="pricing-perk-name">{dimensionLabel(key)}</span>
                        <span className={`pricing-perk-val ${unlimited ? 'is-unlimited' : ''}`}>
                          {unlimited ? text.pricing.unlimited : formatted}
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
                {/* 顶部粘性档位头栏：滚动核对 21 项配额时可随时直达开通 */}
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
                    const role = tierRoles.get(tier.code) ?? 'standard';
                    const isHovered = hoveredTierCode === tier.code;
                    const isBusy = checkout.isPending && checkout.variables?.id === tier.id;
                    return (
                      <div
                        key={tier.id ?? tier.code}
                        role="columnheader"
                        className={`pricing-spec-th-tier is-${role} ${isHovered ? 'is-col-hover' : ''}`}
                        onMouseEnter={() => setHoveredTierCode(tier.code)}
                        onMouseLeave={() => setHoveredTierCode(null)}
                      >
                        <div className="pricing-spec-tier-top">
                          <span className="pricing-spec-tier-name">{tier.name}</span>
                          {role === 'featured' ? (
                            <span className="pricing-spec-tier-tag is-featured">{text.pricing.popular}</span>
                          ) : role === 'flagship' ? (
                            <span className="pricing-spec-tier-tag is-flagship">
                              <Crown size={10} aria-hidden="true" />
                              <span>{isEn ? 'Top' : '旗舰'}</span>
                            </span>
                          ) : null}
                        </div>
                        <div className="pricing-spec-tier-foot">
                          <div className="pricing-spec-tier-price">
                            ¥{formatPriceNumber(perMonthCentsFor(tier))}
                            <span>/{text.pricing.perMonth}</span>
                          </div>
                          <button
                            type="button"
                            className={`pricing-spec-mini-cta is-${role}`}
                            disabled={isBusy || (tier.monthlyCents > 0 && tier.id == null)}
                            onClick={() => handleSubscribe(tier)}
                          >
                            {tier.monthlyCents <= 0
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
                            const role = tierRoles.get(tier.code) ?? 'standard';
                            const raw = analysis.rawValues[idx] ?? 0;
                            const formatted = formatQuota(tier.quota[key]);
                            const unlimited = formatted === null;
                            const barPct = analysis.barPercentFor(raw);
                            const isHovered = hoveredTierCode === tier.code;

                            return (
                              <div
                                key={tier.id ?? tier.code}
                                role="cell"
                                className={`pricing-spec-cell is-${role} ${isHovered ? 'is-col-hover' : ''}`}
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
                                      <span className={`pricing-spec-val-inf is-${role}`}>
                                        <InfinityIcon size={12} strokeWidth={2.3} aria-hidden="true" />
                                        <span>{text.pricing.unlimited}</span>
                                      </span>
                                    )
                                  ) : (
                                    <span className={`pricing-spec-val-num is-${role}`}>
                                      {formatted}
                                    </span>
                                  )}
                                </div>

                                {analysis.hasVariation ? (
                                  <div className="pricing-spec-meter" aria-hidden="true">
                                    <span
                                      className={`pricing-spec-meter-fill is-${role} ${unlimited ? 'is-unlimited' : ''}`}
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
