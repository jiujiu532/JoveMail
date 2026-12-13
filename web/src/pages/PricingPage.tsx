import { useMemo, useState, type CSSProperties } from 'react';
import { useMutation, useQuery } from '@tanstack/react-query';
import { Check, Copy, X } from 'lucide-react';
import { toast } from 'sonner';
import type { PlanDTO, PlanQuotaValues } from '../api';
import { api, postJSON, quotaDimensionLabelKey } from '../api';
import type { CheckoutResultDTO } from '../api';
import { checkoutErrorMessage } from '../lib/billingErrors';
import { QUOTA_DIMENSION_KEYS } from '../lib/quotaDimensions';
import { useText } from '../locales';
import { useAppStore } from '../store';
import { queryKeys } from '../lib/queryKeys';
import { formatQuotaValue } from '../lib/pricingQuota';
import { Button } from '../components/ui';
import { DialogShell, IconButton, SegmentedTabs } from '../components/shared';
import '../styles/pricing.css';

type BillingCycle = 'monthly' | 'quarterly' | 'yearly';

const CYCLE_MONTHS: Record<Exclude<BillingCycle, 'monthly'>, number> = {
  quarterly: 3,
  yearly: 12
};

const DIMENSION_KEYS = QUOTA_DIMENSION_KEYS;

const DIMENSION_LOCALE_KEYS = DIMENSION_KEYS.map((key) => quotaDimensionLabelKey(key));

type DimensionKey = (typeof DIMENSION_KEYS)[number];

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

type PricingPageProps = {
  variant?: 'console' | 'public';
  signedIn?: boolean;
};

export function PricingPage({ variant = 'console', signedIn = false }: PricingPageProps) {
  const text = useText();
  const language = useAppStore((state) => state.language);
  const setPage = useAppStore((state) => state.setPage);
  const isPublic = variant === 'public';
  const [cycle, setCycle] = useState<BillingCycle>('monthly');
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
    const tabs: Array<{ value: BillingCycle; label: string }> = [
      { value: 'monthly', label: text.pricing.cycleMonthly }
    ];
    // 兜底/显式价场景下折扣标签才有意义：目录加载失败（无显式季年价）时保留通用折扣；
    // 目录可用且全部档位都显式配置了季/年价时，折扣推导不成立，隐藏标签。
    const plans = plansQuery.data?.plans;
    const catalogLoaded = Boolean(plans && plans.length > 0);
    const allExplicit = catalogLoaded && plans!.every((plan) =>
      cycle === 'quarterly' ? plan.price_quarterly_cents > 0 : plan.price_yearly_cents > 0
    );
    const quarterlyLabel = allExplicit
      ? text.pricing.cycleQuarterly
      : `${text.pricing.cycleQuarterly} ×0.9`;
    const yearlyLabel = allExplicit
      ? text.pricing.cycleYearly
      : `${text.pricing.cycleYearly} ×0.7`;
    tabs.push({ value: 'quarterly', label: quarterlyLabel });
    tabs.push({ value: 'yearly', label: yearlyLabel });
    return tabs;
  }, [plansQuery.data, text.pricing]);

  // 折算到每月展示：API 价为周期总价（季=月×2.7、年=月×8.4）；兜底表用月价×折扣。
  const perMonthCentsFor = (tier: PricingTier) => {
    if (cycle === 'monthly') return tier.monthlyCents;
    const cycleTotal = cycle === 'quarterly'
      ? (tier.quarterlyCents || Math.round(tier.monthlyCents * CYCLE_MONTHS[cycle] * CYCLE_DISCOUNT[cycle]))
      : (tier.yearlyCents || Math.round(tier.monthlyCents * CYCLE_MONTHS[cycle] * CYCLE_DISCOUNT[cycle]));
    return Math.round(cycleTotal / CYCLE_MONTHS[cycle]);
  };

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
          <p>{text.pricing.subtitle}</p>
        </div>
        <SegmentedTabs
          value={cycle}
          items={cycleTabs}
          onValueChange={(value) => setCycle(value)}
          ariaLabel={text.pricing.cycleAria}
        />
      </header>

      {plansQuery.isPending ? (
        <div className="pricing-grid" style={{ '--pricing-cols': FALLBACK_TIERS.length } as CSSProperties} aria-busy="true" aria-label={text.common.loading}>
          {FALLBACK_TIERS.map((tier) => (
            <section className="pricing-tier" key={`skeleton-${tier.code}`}>
              <div className="pricing-tier-head">
                <span className="pricing-tier-name">{text.pricing.plan[tier.code].name}</span>
              </div>
              <p className="pricing-tier-tagline">{text.pricing.plan[tier.code].tagline}</p>
              <div className="pricing-tier-price pricing-skeleton-line pricing-skeleton-amount" />
              <div className="pricing-tier-cta pricing-skeleton-line pricing-skeleton-cta" aria-hidden="true" />
              <ul className="pricing-tier-features" aria-hidden="true">
                {DIMENSION_KEYS.map((key) => (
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
            const cents = perMonthCentsFor(tier);
            return (
              <section className={`pricing-tier ${tier.highlight ? 'pricing-tier-highlight' : ''}`} key={tier.id ?? tier.code}>
                <div className="pricing-tier-head">
                  <span className="pricing-tier-name">{tier.name}</span>
                  {tier.highlight ? <span className="pricing-tier-flag">{text.pricing.popular}</span> : null}
                </div>
                <p className="pricing-tier-tagline">{tier.tagline}</p>
                <div className="pricing-tier-price">
                  <span className="pricing-tier-amount">
                    {cents === 0 ? '¥0' : `¥${(cents / 100).toFixed(2)}`}
                  </span>
                  <span className="pricing-tier-cycle">/ {text.pricing.perMonth}</span>
                </div>
                <Button
                  variant={tier.highlight ? 'primary' : 'secondary'}
                  className="pricing-tier-cta"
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
                <ul className="pricing-tier-features">
                  {DIMENSION_KEYS.map((key, index) => {
                    const formatted = formatQuota(tier.quota[key]);
                    const label = (DIMENSION_LOCALE_KEYS[index] && text.pricing.dimension[DIMENSION_LOCALE_KEYS[index] as keyof typeof text.pricing.dimension]) || key;
                    return (
                      <li key={key}>
                        <Check size={13} aria-hidden="true" />
                        <span className="pricing-tier-feature-name">{label}</span>
                        <span className="pricing-tier-feature-value">{formatted ?? text.pricing.unlimited}</span>
                      </li>
                    );
                  })}
                </ul>
              </section>
            );
          })}
        </div>
      )}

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
