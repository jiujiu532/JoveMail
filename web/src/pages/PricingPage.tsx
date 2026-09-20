import { useMemo, useState } from 'react';
import { useMutation, useQuery } from '@tanstack/react-query';
import { Check, Copy, Minus, X } from 'lucide-react';
import { toast } from 'sonner';
import type { PlanDTO, PlanQuotaValues } from '../api';
import { api, postJSON, quotaDimensionLabelKey } from '../api';
import type { CheckoutResultDTO } from '../api';
import { useText } from '../locales';
import { useAppStore } from '../store';
import { queryKeys } from '../lib/queryKeys';
import { Button } from '../components/ui';
import { DialogShell, IconButton, SegmentedTabs } from '../components/shared';
import '../styles/pricing.css';

type BillingCycle = 'monthly' | 'quarterly' | 'yearly';

const CYCLE_MONTHS: Record<Exclude<BillingCycle, 'monthly'>, number> = {
  quarterly: 3,
  yearly: 12
};

const DIMENSION_KEYS = [
  'mailboxes_total',
  'public_mailbox_daily',
  'domains',
  'api_keys',
  'api_call_daily',
  'api_call_monthly',
  'webhooks',
  'share_links',
  'remote_connections',
  'mailbox_retention_days',
  'message_size_mb',
  'webhook_deliveries_daily'
] as const;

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

// design.md §9 档位数值（-1 = 不限），仅在 /api/plans 加载失败时兜底展示。
const FALLBACK_QUOTA_MATRIX: Array<{ key: DimensionKey; values: Record<FallbackTier['code'], number> }> = [  { key: 'mailboxes_total', values: { free: 10, plus: 100, pro: 500, max: -1 } },
  { key: 'public_mailbox_daily', values: { free: 15, plus: 100, pro: 500, max: -1 } },
  { key: 'domains', values: { free: 1, plus: 3, pro: 10, max: 50 } },
  { key: 'api_keys', values: { free: 2, plus: 10, pro: 30, max: -1 } },
  { key: 'api_call_daily', values: { free: 200, plus: 5000, pro: 30000, max: -1 } },
  { key: 'api_call_monthly', values: { free: 3000, plus: 100000, pro: 800000, max: -1 } },
  { key: 'webhooks', values: { free: 1, plus: 5, pro: 20, max: -1 } },
  { key: 'share_links', values: { free: 3, plus: 20, pro: 100, max: -1 } },
  { key: 'remote_connections', values: { free: 1, plus: 5, pro: 30, max: 200 } },
  { key: 'mailbox_retention_days', values: { free: 7, plus: 30, pro: 90, max: 365 } },
  { key: 'message_size_mb', values: { free: 5, plus: 10, pro: 25, max: 50 } },
  { key: 'webhook_deliveries_daily', values: { free: 100, plus: 2000, pro: 10000, max: -1 } }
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

function planTagline(code: string, name: string, text: ReturnType<typeof useText>) {
  const localized = text.pricing.plan[code as keyof typeof text.pricing.plan];
  return localized ? localized.tagline : name;
}

export function PricingPage() {
  const text = useText();
  const language = useAppStore((state) => state.language);
  const setPage = useAppStore((state) => state.setPage);
  const [cycle, setCycle] = useState<BillingCycle>('monthly');
  const [manualDialog, setManualDialog] = useState<CheckoutResultDTO | null>(null);
  const [copiedOrderNo, setCopiedOrderNo] = useState(false);

  const plansQuery = useQuery({
    queryKey: queryKeys.plans,
    queryFn: () => api<{ plans: PlanDTO[] }>('/api/plans'),
    staleTime: 60_000
  });

  const tiers: PricingTier[] = useMemo(() => {
    const plans = plansQuery.data?.plans;
    if (plans && plans.length > 0) {
      return plans.map((plan) => ({
        id: plan.id,
        code: plan.code,
        name: plan.name || plan.code,
        tagline: planTagline(plan.code, plan.name, text),
        highlight: plan.code === 'pro',
        monthlyCents: plan.price_monthly_cents,
        quarterlyCents: plan.price_quarterly_cents,
        yearlyCents: plan.price_yearly_cents,
        quota: parsePlanQuota(plan)
      }));
    }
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
  }, [plansQuery.data, text]);

  const cycleTabs = useMemo(
    () => [
      { value: 'monthly' as const, label: text.pricing.cycleMonthly },
      { value: 'quarterly' as const, label: `${text.pricing.cycleQuarterly} ×0.9` },
      { value: 'yearly' as const, label: `${text.pricing.cycleYearly} ×0.7` }
    ],
    [text.pricing]
  );

  // 折算到每月展示：API 价为周期总价（季=月×2.7、年=月×8.4）；兜底表用月价×折扣。
  const perMonthCentsFor = (tier: PricingTier) => {
    if (cycle === 'monthly') return tier.monthlyCents;
    const cycleTotal = cycle === 'quarterly'
      ? (tier.quarterlyCents || Math.round(tier.monthlyCents * CYCLE_MONTHS[cycle] * CYCLE_DISCOUNT[cycle]))
      : (tier.yearlyCents || Math.round(tier.monthlyCents * CYCLE_MONTHS[cycle] * CYCLE_DISCOUNT[cycle]));
    return Math.round(cycleTotal / CYCLE_MONTHS[cycle]);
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
        window.location.hash = '#/login';
        return;
      }
      toast.error(error instanceof Error ? error.message : text.pricing.checkoutFailed);
    }
  });

  const handleSubscribe = (tier: PricingTier) => {
    if (tier.monthlyCents <= 0) {
      toast.info(text.pricing.freeNoCheckout);
      return;
    }
    if (tier.id == null) {
      toast.error(text.pricing.checkoutFailed);
      return;
    }
    checkout.mutate(tier);
  };

  const formatQuota = (value: number | undefined) => {
    if (value === undefined || value < 0) return null;
    return new Intl.NumberFormat(language === 'en-US' ? 'en-US' : 'zh-CN').format(value);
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

  return (
    <div className="pricing-page">
      <header className="pricing-header">
        <div className="pricing-header-copy">
          <h1>{text.pricing.title}</h1>
          <p>{text.pricing.subtitle}</p>
        </div>
        <SegmentedTabs
          value={cycle}
          items={cycleTabs}
          onValueChange={(value) => setCycle(value)}
          ariaLabel={text.pricing.cycleAria}
        />
      </header>

      <div className="pricing-grid">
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
                  {cents === 0 ? text.pricing.free : `¥${(cents / 100).toFixed(2)}`}
                </span>
                {cents > 0 ? <span className="pricing-tier-cycle">/ {text.pricing.perMonth}</span> : null}
              </div>
              <Button
                variant={tier.highlight ? 'primary' : 'secondary'}
                className="pricing-tier-cta"
                disabled={checkout.isPending && checkout.variables?.id === tier.id}
                onClick={() => handleSubscribe(tier)}
              >
                {tier.monthlyCents <= 0 ? text.pricing.startFree : text.pricing.subscribe}
              </Button>
              <ul className="pricing-tier-features">
                {DIMENSION_KEYS.map((key, index) => {
                  const formatted = formatQuota(tier.quota[key]);
                  const label = (DIMENSION_LOCALE_KEYS[index] && text.pricing.dimension[DIMENSION_LOCALE_KEYS[index] as keyof typeof text.pricing.dimension]) || key;
                  return (
                    <li key={key}>
                      {formatted === null ? <Minus size={13} aria-label={text.pricing.unlimited} /> : <Check size={13} aria-hidden="true" />}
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

      <p className="pricing-footnote">{text.pricing.footnote}</p>
      {plansQuery.isError && <p className="pricing-footnote">{text.pricing.loadFailedHint}</p>}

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
          <div className="grid gap-2 text-sm">
            <div className="flex items-center gap-2">
              <span className="text-[var(--muted)]">{text.pricing.manualOrderNo}</span>
              <code>{manualDialog.order.order_no}</code>
              <IconButton title={text.common.copy} onClick={() => void copyOrderNo()}>
                <Copy size={14} />
              </IconButton>
              {copiedOrderNo && <span className="text-xs text-[var(--muted)]">{text.common.copied}</span>}
            </div>
            <div className="flex items-center gap-2">
              <span className="text-[var(--muted)]">{text.billing.colAmount}</span>
              <span className="font-medium">¥{(manualDialog.order.amount_cents / 100).toFixed(2)}</span>
            </div>
            <Button
              variant="primary"
              type="button"
              onClick={() => {
                setManualDialog(null);
                setPage('billing');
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
