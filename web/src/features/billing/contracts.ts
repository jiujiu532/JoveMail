import type { BillingOrderDTO, LedgerEntryDTO, PaginatedResponse, PlanDTO } from '../../api';

// 与服务端 purchase_consent.go 的类别和版本成对发布。旧页面不自动接受新条款。
export const termsVersions = { domain: 'domain-v1', inventory: 'inventory-v1' } as const;

export type BillingPlan = PlanDTO & {
  tier: number;
  domain_free_monthly: number;
  rental_discount_bps: number;
};

export type Order = BillingOrderDTO & { kind: 'plan' | 'topup'; rejection_reason?: string };
export type WalletEntry = LedgerEntryDTO & {
  delta_calls: number;
  api_key_id?: number;
  operation_id?: number;
  order_id?: number;
  note?: string;
};

export type Prices = {
  api_pack_cents: number;
  api_pack_calls: number;
  topup_cents: number;
  domain_unit_cents: number;
  outlook_unit_cents: number;
};

export type BillingSettings = Prices & {
  pricing_version?: number;
  payment_version?: number;
  epay_gateway_url: string;
  epay_pid: string;
  epay_key_set: boolean;
  epay_channel: string;
  manual_claim_note: string;
  updated_at: string;
};

export type Wallet = Prices & {
  balance_cents: number;
  api_calls: number;
  exchange_available: boolean;
  domain_free_remaining: number;
  domain_free_reset_at: string;
  effective_plan: BillingPlan | null;
  plan_expires_at: string | null;
  entries: PaginatedResponse<WalletEntry>;
};

export type BillingTimelineCategory = 'all' | 'orders' | 'wallet' | 'api_calls';
export type BillingTimelineStatus = 'all' | 'pending' | 'manual_review' | 'completed' | 'cancelled';

export type BillingTimelineItem = {
  id: string;
  record_type: 'order' | 'ledger' | 'api_call_summary';
  category: 'orders' | 'wallet' | 'api_calls';
  reason: string;
  status: string;
  amount_cents: number;
  delta_cents: number;
  delta_calls: number;
  call_count: number;
  order_id?: number;
  order_no?: string;
  order_kind?: 'topup' | 'plan' | string;
  plan_id?: number;
  plan_name?: string;
  duration?: string;
  provider?: string;
  expire_at?: string;
  rejection_reason?: string;
  api_key_id?: number;
  api_key_name?: string;
  operation_id?: number;
  ref_id?: string;
  note?: string;
  created_at: string;
};

export type BillingTimelineSummary = {
  total: number;
  pending_action: number;
  credit_count: number;
  debit_count: number;
  api_calls_total: number;
};

export type BillingTimelinePage = PaginatedResponse<BillingTimelineItem> & {
  summary: BillingTimelineSummary;
};

export type KeyPolicy = {
  allow_api_wallet: boolean;
  auto_exchange: boolean;
  exchange_daily_cents: number;
  exchange_monthly_cents: number;
  allow_mailbox_spend: boolean;
};

export type KeyUsage = {
  batch_task_id?: number;
  exchange_used_today_cents?: number;
  exchange_used_month_cents?: number;
  exchange_budget_low?: boolean;
};

export type Payment =
  | { kind: 'plan'; id: number; name: string; duration: 'monthly' | 'quarterly' | 'yearly'; cents: number; benefitId?: number }
  | { kind: 'topup'; cents: number }
  | { kind: 'exchange'; cents: number; calls: number };

export function wholeNumber(input: string) {
  const value = input.trim();
  return /^\d+$/.test(value) && Number.isSafeInteger(Number(value)) ? Number(value) : null;
}

// 字符串拼接到分，拒绝隐式四舍五入、科学计数法和超出安全范围的整数。
export function parseCents(input: string) {
  const match = /^(\d+)(?:\.(\d{1,2}))?$/.exec(input.trim());
  return match ? wholeNumber(match[1] + (match[2] || '').padEnd(2, '0')) : null;
}

export function yuan(cents: number) {
  if (!Number.isSafeInteger(cents)) return '';
  const digits = String(Math.abs(cents)).padStart(3, '0');
  return `${cents < 0 ? '-' : ''}${digits.slice(0, -2)}.${digits.slice(-2)}`;
}

export function money(cents: number) {
  return Number.isSafeInteger(cents) ? `¥${yuan(cents)}` : '—';
}

export function byteLength(value: string) {
  return new TextEncoder().encode(value.trim()).byteLength;
}

export function requestId() {
  return Array.from(crypto.getRandomValues(new Uint8Array(16)), (n) => n.toString(16).padStart(2, '0')).join('');
}

export function rejected(error: unknown) {
  const status = (error as { httpStatus?: number } | null)?.httpStatus;
  return status != null && status >= 400 && status < 500 && status !== 408;
}

const reasons: Record<string, [string, string]> = {
  topup: ['余额充值', 'Top-up'],
  plan_order: ['套餐购买', 'Plan order'],
  plan_purchase: ['余额购套餐', 'Plan purchase'],
  api_call: ['调用扣次', 'API call'],
  exchange: ['手动兑换', 'Manual exchange'],
  auto_exchange: ['自动兑换', 'Auto-exchange'],
  rental: ['高级邮箱租金', 'Mailbox rental'],
  domain_purchase: ['公共域名建箱', 'Public domain purchase'],
  delivery: ['交付扣款', 'Delivery charge'],
  refund: ['退回余额', 'Wallet refund'],
  compensation: ['服务补偿', 'Service credit'],
  donate_reward: ['捐域奖励', 'Domain reward'],
  cdk_redeem: ['兑换码入账', 'Code redemption'],
  manual_adjust: ['人工调账', 'Manual adjustment']
};

export function reasonLabel(reason: string, en: boolean) {
  return reasons[reason]?.[en ? 1 : 0] ?? reason;
}

export function providerLabel(provider: string, en: boolean) {
  if (provider === 'wallet') return en ? 'Wallet' : '余额支付';
  if (provider === 'manual') return en ? 'Manual' : '人工核销';
  if (provider === 'epay') return en ? 'EPay' : '易支付';
  return provider;
}
