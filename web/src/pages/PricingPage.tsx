import { useMemo, useState } from 'react';
import { Check, Minus } from 'lucide-react';
import { useText } from '../locales';
import { useAppStore } from '../store';
import { Button } from '../components/ui';
import { SegmentedTabs } from '../components/shared';
import '../styles/pricing.css';

type BillingCycle = 'monthly' | 'quarterly' | 'yearly';

type PlanTier = {
  code: 'free' | 'plus' | 'pro' | 'max';
  priceMonthlyCents: number;
  highlight?: boolean;
};

const PLAN_TIERS: PlanTier[] = [
  { code: 'free', priceMonthlyCents: 0 },
  { code: 'plus', priceMonthlyCents: 990 },
  { code: 'pro', priceMonthlyCents: 2990, highlight: true },
  { code: 'max', priceMonthlyCents: 9990 }
];

// design.md §9 档位数值（-1 = 不限）；Batch 5 起 /api/plans 上线后改为接口取数。
type QuotaDimension =
  | 'mailboxesTotal'
  | 'publicMailboxDaily'
  | 'domains'
  | 'apiKeys'
  | 'apiCallDaily'
  | 'apiCallMonthly'
  | 'webhooks'
  | 'shareLinks'
  | 'remoteConnections'
  | 'mailboxRetentionDays'
  | 'messageSizeMb'
  | 'webhookDeliveriesDaily';

const QUOTA_MATRIX: Array<{ key: QuotaDimension; values: Record<PlanTier['code'], number> }> = [
  { key: 'mailboxesTotal', values: { free: 10, plus: 100, pro: 500, max: -1 } },
  { key: 'publicMailboxDaily', values: { free: 15, plus: 100, pro: 500, max: -1 } },
  { key: 'domains', values: { free: 1, plus: 3, pro: 10, max: 50 } },
  { key: 'apiKeys', values: { free: 2, plus: 10, pro: 30, max: -1 } },
  { key: 'apiCallDaily', values: { free: 200, plus: 5000, pro: 30000, max: -1 } },
  { key: 'apiCallMonthly', values: { free: 3000, plus: 100000, pro: 800000, max: -1 } },
  { key: 'webhooks', values: { free: 1, plus: 5, pro: 20, max: -1 } },
  { key: 'shareLinks', values: { free: 3, plus: 20, pro: 100, max: -1 } },
  { key: 'remoteConnections', values: { free: 1, plus: 5, pro: 30, max: 200 } },
  { key: 'mailboxRetentionDays', values: { free: 7, plus: 30, pro: 90, max: 365 } },
  { key: 'messageSizeMb', values: { free: 5, plus: 10, pro: 25, max: 50 } },
  { key: 'webhookDeliveriesDaily', values: { free: 100, plus: 2000, pro: 10000, max: -1 } }
];

const CYCLE_DISCOUNT: Record<Exclude<BillingCycle, 'monthly'>, number> = {
  quarterly: 0.9,
  yearly: 0.7
};

const CYCLE_MONTHS: Record<Exclude<BillingCycle, 'monthly'>, number> = {
  quarterly: 3,
  yearly: 12
};

function formatQuota(value: number, language: string) {
  if (value < 0) return null;
  return new Intl.NumberFormat(language === 'en-US' ? 'en-US' : 'zh-CN').format(value);
}

export function PricingPage() {
  const text = useText();
  const language = useAppStore((state) => state.language);
  const [cycle, setCycle] = useState<BillingCycle>('monthly');

  const cycleTabs = useMemo(
    () => [
      { value: 'monthly' as const, label: text.pricing.cycleMonthly },
      { value: 'quarterly' as const, label: `${text.pricing.cycleQuarterly} ×0.9` },
      { value: 'yearly' as const, label: `${text.pricing.cycleYearly} ×0.7` }
    ],
    [text.pricing]
  );

  const priceFor = (tier: PlanTier) => {
    if (cycle === 'monthly') return tier.priceMonthlyCents;
    const perCycle = tier.priceMonthlyCents * CYCLE_MONTHS[cycle] * CYCLE_DISCOUNT[cycle];
    return Math.round(perCycle / CYCLE_MONTHS[cycle]);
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
        {PLAN_TIERS.map((tier) => {
          const cents = priceFor(tier);
          return (
            <section className={`pricing-tier ${tier.highlight ? 'pricing-tier-highlight' : ''}`} key={tier.code}>
              <div className="pricing-tier-head">
                <span className="pricing-tier-name">{text.pricing.plan[tier.code].name}</span>
                {tier.highlight ? <span className="pricing-tier-flag">{text.pricing.popular}</span> : null}
              </div>
              <p className="pricing-tier-tagline">{text.pricing.plan[tier.code].tagline}</p>
              <div className="pricing-tier-price">
                <span className="pricing-tier-amount">
                  {cents === 0 ? text.pricing.free : `¥${(cents / 100).toFixed(2)}`}
                </span>
                {cents > 0 ? <span className="pricing-tier-cycle">/ {text.pricing.perMonth}</span> : null}
              </div>
              <Button
                variant={tier.highlight ? 'primary' : 'secondary'}
                className="pricing-tier-cta"
                // TODO: Batch 5 接 POST /api/billing/checkout 后替换为真实开通流程。
                onClick={() => console.info(`checkout:${tier.code}:${cycle}`)}
              >
                {tier.code === 'free' ? text.pricing.startFree : text.pricing.subscribe}
              </Button>
              <ul className="pricing-tier-features">
                {QUOTA_MATRIX.map((row) => {
                  const formatted = formatQuota(row.values[tier.code], language);
                  return (
                    <li key={row.key}>
                      {formatted === null ? <Minus size={13} aria-label={text.pricing.unlimited} /> : <Check size={13} aria-hidden="true" />}
                      <span className="pricing-tier-feature-name">{text.pricing.dimension[row.key]}</span>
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
    </div>
  );
}
