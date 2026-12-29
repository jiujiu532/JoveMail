import type { PaginatedResponse } from '../../api';

export type CDKCodeType = 'balance' | 'plan';
export type CDKStatus = 'active' | 'void';
export type CDKEffectiveStatus = 'active' | 'void' | 'exhausted' | 'expired';
export type AdminCDKSortKey = 'created_at' | 'redeem_count' | 'max_uses' | 'expires_at' | 'id';

export type CDKRedemptionDTO = {
  id: number;
  code_prefix: string;
  code_type: CDKCodeType | string;
  created_at: string;
};

export type AdminCDKPlanOption = {
  id: number;
  code: string;
  name: string;
  current_benefit_id: number;
  current_benefit_version_no: number;
};

export type AdminCDKSummary = {
  total: number;
  active: number;
  void: number;
  exhausted: number;
  expired: number;
};

export type AdminCDKListParams = {
  page: number;
  per_page: number;
  type?: string;
  status?: string;
  created_from?: string;
  created_before?: string;
  q?: string;
  sort?: AdminCDKSortKey;
  direction?: 'asc' | 'desc';
};

export type AdminCDKDTO = {
  id: number;
  prefix: string;
  type: CDKCodeType | string;
  status: CDKStatus | string;
  effective_status?: CDKEffectiveStatus | string;
  redeem_count: number;
  max_uses: number;
  expires_at?: string | null;
  batch?: string;
  created_at: string;
  issue_spec_id?: number;
  benefit_id?: number;
  plan_id?: number;
  plan_name?: string;
  benefit_version_no?: number;
  duration_days?: number;
  term_kind?: string;
  amount_cents?: number | null;
};

export type AdminCDKListResponse = PaginatedResponse<AdminCDKDTO> & {
  summary?: AdminCDKSummary;
};

export type AdminCDKCreatedDTO = AdminCDKDTO & {
  code: string;
};

export type CreateCDKPayload = {
  type: CDKCodeType;
  payload: Record<string, unknown>;
  expected_benefit_id?: number;
  max_uses: number;
  count?: number;
  batch?: string;
  expires_at?: string;
};
