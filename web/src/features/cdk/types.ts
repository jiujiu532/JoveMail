export type CDKCodeType = 'balance' | 'plan';
export type CDKStatus = 'active' | 'void';

export type CDKRedemptionDTO = {
  id: number;
  code_prefix: string;
  code_type: CDKCodeType | string;
  created_at: string;
};

export type AdminCDKDTO = {
  id: number;
  prefix: string;
  type: CDKCodeType | string;
  status: CDKStatus | string;
  redeem_count: number;
  max_uses: number;
  expires_at?: string | null;
  batch?: string;
  created_at: string;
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
