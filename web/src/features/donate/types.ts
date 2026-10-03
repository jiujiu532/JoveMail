export type DonateStage = 'junior' | 'middle' | 'senior';

export type DonateLedger = {
  id: number;
  user_id: number;
  domain: string;
  domain_id?: number | null;
  stage: DonateStage;
  growth_days: number;
  last_accounted_day?: string;
  eligible_from: string;
  draws_available: number;
  status: string;
  exited_at?: string | null;
  created_at: string;
};

export type DonateMe = {
  donate_blocked: boolean;
  donate_exit_count: number;
  exit_limit: number;
  min_stay_days: number;
  ledgers: DonateLedger[];
  history: DonateLedger[];
  machine_json: string;
};

export type DonateDrawResult = {
  prize_id: string;
  prize_kind: string;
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
  origin: 'site' | 'user' | string;
  owner_id?: number;
  owner_email?: string;
  donated_at?: string | null;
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

export type DonateRewardSettings = {
  min_stay_days: number;
  exit_limit: number;
  machine_json: string;
};

export function parseMachineJSON(raw: string): Record<string, { style?: { theme?: string; label?: string }; promote_after_days?: number; draw_every_days?: number; prizes?: Array<{ id: string; kind: string; weight: number; label?: string }> }> {
  try {
    return JSON.parse(raw) as Record<string, { style?: { theme?: string; label?: string }; promote_after_days?: number; draw_every_days?: number; prizes?: Array<{ id: string; kind: string; weight: number; label?: string }> }>;
  } catch {
    return {};
  }
}
