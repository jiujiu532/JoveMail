export type DonateStage = string;
export type Terms = {
  min_stay_days: number;
  commitment_days: number;
  repair_days: number;
  violation_days: number;
  exit_limit: number;
};
export type DonateRewardSafeSnapshot = Terms & { machine_json: string };
export type DonateRewardSettings = DonateRewardSafeSnapshot & {
  version: number;
  revision?: string;
  updated_at?: string;
};
export type DonateRewardSettingsUpdateInput = DonateRewardSafeSnapshot & {
  expected_version: number;
  restored_from_version?: number | null;
};
export type DonateRewardHistoryDiff = {
  field: string;
  before?: unknown;
  after?: unknown;
};
export type DonateRewardHistorySummary = {
  version: number;
  schema_version: number;
  actor_id: number;
  actor_email: string;
  restored_from_version?: number | null;
  saved_at: string;
  change_count: number;
  changes: DonateRewardHistoryDiff[];
};
export type DonateRewardHistoryDetail = {
  version: number;
  schema_version: number;
  actor_id: number;
  actor_email: string;
  restored_from_version?: number | null;
  saved_at: string;
  previous_version?: number | null;
  snapshot: DonateRewardSafeSnapshot;
  changes: DonateRewardHistoryDiff[];
};
export type DonationOffer = Terms & {
  stage: string;
  factor_bps: number;
  reward_eligible: boolean;
  reward_cents: number;
  reward_api_calls: number;
  reward_draws: number;
};
export type DonateLedger = Omit<DonationOffer, 'exit_limit'> & {
  id: number;
  user_id?: number;
  user_email?: string;
  active_violation_count?: number;
  user_blocked?: boolean;
  exit_limit?: number;
  domain: string;
  domain_id?: number | null;
  eligible_from: string;
  commit_until?: string | null;
  paused_at?: string | null;
  repair_until?: string | null;
  suspended_at?: string | null;
  qualified_at?: string | null;
  granted_at?: string | null;
  status: string;
  exited_at?: string | null;
  created_at: string;
  violation?: {
    reason: string;
    expires_at: string;
    released_at?: string | null;
    released_by?: number | null;
  };
};

export type AdminDonateLedgersSummary = {
  total: number;
  distinct_users: number;
  eligible_unblock_users: number;
  in_pool: number;
  exited: number;
  cooling: number;
  granted: number;
  active_violations: number;
};

export type AdminDonateLedgersResponse = {
  items: DonateLedger[];
  page: number;
  per_page: number;
  total: number;
  total_pages: number;
  summary?: AdminDonateLedgersSummary;
  eligible_counts?: {
    unblock_users?: number;
  };
  exit_limit?: number;
};

export type AppDonationsSummary = {
  total: number;
  active: number;
  cooling: number;
  qualified: number;
  granted: number;
  paused: number;
  exited: number;
  total_reward_cents: number;
  total_reward_api_calls: number;
  total_reward_draws: number;
};

export type AppDonationsPageResponse = {
  items: DonateLedger[];
  page: number;
  per_page: number;
  total: number;
  total_pages: number;
  summary?: AppDonationsSummary;
};

export type DonateLedgerFilterPayload = {
  status?: string;
  violation?: string;
  event?: string;
  q?: string;
  created_from?: string;
  created_before?: string;
};

export type DonateUnblockPreviewRequest =
  | { scope_mode: 'selected'; ledger_ids: number[] }
  | { scope_mode: 'matching'; filters: DonateLedgerFilterPayload };

export type DonateUnblockPreviewResponse = {
  scope_mode: 'selected' | 'matching';
  matched_ledger_count: number;
  distinct_user_count: number;
  eligible_user_count: number;
  ineligible_user_count: number;
  exit_limit: number;
  preview_token: string;
  expires_at: string;
};

export type DonateUnblockExecuteResponse = {
  succeeded_users: number;
  skipped_users: number;
  failed_users: number;
  released_violations: number;
  exit_limit: number;
};

export type AdminSiteDomainsSummary = {
  total: number;
  in_pool: number;
  suspended: number;
  paused: number;
  site_origin: number;
  user_origin: number;
  mx_verified: number;
  unhealthy: number;
};

export type AdminSiteDomainsResponse = {
  items: AdminSiteDomainItem[];
  page: number;
  per_page: number;
  total: number;
  total_pages: number;
  summary?: AdminSiteDomainsSummary;
};
export type PrizeKind = 'balance' | 'api_calls' | 'plan' | 'growth_boost' | 'redraw' | 'empty';
export type Prize = {
  id: string;
  kind: PrizeKind;
  weight: number;
  disabled?: boolean;
  cents?: number;
  api_calls?: number;
  days?: number;
  plan_id?: number;
  plan_days?: number;
};
export type Machine = {
  base_cents: number;
  base_api_calls: number;
  base_draws: number;
  levels: { name: string; days: number; factor_bps: number }[];
  prizes: Prize[];
};
export type DonateMe = Omit<DonateRewardSettings, 'version'> & {
  version?: number;
  donate_blocked: boolean;
  donate_exit_count: number;
  ledgers: DonateLedger[];
  history: DonateLedger[];
  violations: { id: number; ledger_id: number; reason: string; expires_at: string }[];
  account: {
    stage: string;
    factor_bps: number;
    growth_days: number;
    bonus_days: number;
    growing: boolean;
    draws_available: number;
  };
  dns: { mx: { value: string; priority: number } };
  last_draw?: { draw_id: number; payload_json: string; created_at: string };
};
export type DonateDrawResult = {
  prize_id: string;
  prize_kind: string;
  prize: Prize;
  label?: string;
  granted: boolean;
  draws_available: number;
  stage: DonateStage;
  growth_days: number;
  draw_id: number;
};
export type AdminSiteDomainItem = {
  id: number;
  domain: string;
  origin: string;
  pool_membership?: string;
  owner_id?: number;
  owner_email?: string;
  donated_at?: string | null;
  created_at?: string;
  mx_verified: boolean;
  wildcard_enabled: boolean;
  health?: string;
  last_check_at?: string | null;
  mailbox_count: number;
  message_count: number;
  domain_expires_at?: string | null;
  stage?: string;
  mode: string;
};
export function parseMachineJSON(raw: string): Machine | null {
  try {
    // 与后端一致，只有省略的基础奖励默认为零，显式 null 和字符串仍须拒绝。
    const value: Machine = { base_cents: 0, base_api_calls: 0, base_draws: 0, ...JSON.parse(raw) };
    if (
      !Array.isArray(value?.levels) ||
      !Array.isArray(value?.prizes) ||
      !value.levels.length ||
      !value.levels.every(
        (l) =>
          typeof l?.name === 'string' &&
          Number.isSafeInteger(l.days) &&
          Number.isSafeInteger(l.factor_bps)
      ) ||
      !value.prizes.every(
        (p) =>
          typeof p?.id === 'string' && typeof p.kind === 'string' && Number.isSafeInteger(p.weight)
      ) ||
      ![value.base_cents, value.base_api_calls, value.base_draws].every(
        (v) => Number.isSafeInteger(v) && v >= 0
      )
    )
      return null;
    return value;
  } catch {
    return null;
  }
}
export function prizeName(p: Prize, zh: boolean) {
  switch (p.kind) {
    case 'balance':
      return `${zh ? '余额' : 'Balance'} ¥${((p.cents ?? 0) / 100).toFixed(2)}`;
    case 'api_calls':
      return `API +${p.api_calls} ${zh ? '次' : 'calls'}`;
    case 'plan':
      return `${zh ? '会员' : 'Plan'} #${p.plan_id} · ${p.plan_days} ${zh ? '天' : 'days'}`;
    case 'growth_boost':
      return `${zh ? '成长' : 'Growth'} +${p.days} ${zh ? '天' : 'days'}`;
    case 'redraw':
      return zh ? '再抽一次' : 'Draw again';
    case 'empty':
      return zh ? '谢谢参与' : 'No prize';
  }
}
export function prizeOdds(prizes: Prize[], zh: boolean) {
  const enabled = prizes.filter((p) => !p.disabled && p.weight > 0);
  const sum = enabled.reduce((n, p) => n + p.weight, 0);
  return enabled.map((p) => ({
    ...p,
    label: prizeName(p, zh),
    odds: `${Number(((100 * p.weight) / sum).toPrecision(6))}%`,
  }));
}
export function awardText(
  l: Pick<DonationOffer, 'reward_cents' | 'reward_api_calls' | 'reward_draws'>,
  zh: boolean
) {
  return `¥${(l.reward_cents / 100).toFixed(2)} · API ${l.reward_api_calls} ${zh ? '次' : 'calls'} · ${l.reward_draws} ${zh ? '抽' : 'draws'}`;
}

export function offerDescription(offer: DonationOffer, name: string, zh: boolean) {
  const reward = offer.reward_eligible
    ? awardText(offer, zh)
    : zh
      ? '本域名不重复获奖，免最低承诺期'
      : 'No repeat reward or minimum commitment';
  return zh
    ? `${name} 将开放主域和动态子域建箱，原邮件服务可能受影响，已有独立解析仍有效。满 ${offer.min_stay_days} 个有效日后开始贡献成长。本次 ${reward}。${offer.reward_eligible ? `最低承诺 ${offer.commitment_days} 天，取得资格后未满承诺期撤回记一次违规。` : ''}MX 持续异常会暂停计时，${offer.repair_days} 天宽限期满仍异常时退池并按域记一次。违规有效 ${offer.violation_days} 天，累计 ${offer.exit_limit} 次暂停新增捐赠。`
    : `${name} will accept new mailboxes on the root and dynamic subdomains. Changing MX may affect existing mail delivery. Independent DNS records still apply. Growth starts after ${offer.min_stay_days} active days. ${reward}. ${offer.reward_eligible ? `Withdrawing after qualification and before ${offer.commitment_days} active days adds one violation. ` : ''}Persistent MX failure pauses the clock. After ${offer.repair_days} days of grace, confirmed failure removes the domain and adds one violation. ${offer.exit_limit} violations within ${offer.violation_days} days block new donations.`;
}

export function withdrawalDescription(l: DonateLedger | undefined, name: string, zh: boolean) {
  const terms = l?.commit_until ? new Date(l.commit_until).toLocaleString() : null;
  return zh
    ? `${name} 将停止公共建箱。已有邮箱、邮件、已取得的奖励和剩余抽数保留。未满冷静期的奖励取消。${terms ? `已取得奖励资格且未满 ${l?.commitment_days} 个有效日时撤回将记一次违规。${l?.paused_at ? '承诺期正在暂停。' : `当前承诺截止 ${terms}。`}` : l ? '本次免最低承诺期。' : '取得奖励资格后未满承诺期撤回会记一次违规。'}`
    : `Stop public supply for ${name}. Existing mailboxes, mail, earned rewards and draws stay. Unqualified rewards are cancelled. ${terms ? `Withdrawal after qualification but before ${l?.commitment_days} active days adds a violation. ${l?.paused_at ? 'The clock is paused.' : `Current deadline ${terms}.`}` : l ? 'No minimum commitment.' : 'Early withdrawal after qualification adds a violation.'}`;
}
