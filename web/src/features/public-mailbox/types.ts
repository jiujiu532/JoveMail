export const PUBLIC_SOURCE_IDS = ['gptmail', 'yyds', 'mailtm', 'guerrilla', 'tempmaillol'] as const;

export type PublicSourceId = (typeof PUBLIC_SOURCE_IDS)[number];

export type PublicCredentialMode = 'none' | 'site_or_user' | 'user_only';

export type PublicCredentialOrigin = 'none' | 'site' | 'user';

export type PublicSource = {
  source_id: PublicSourceId;
  enabled: boolean;
  credential_mode: PublicCredentialMode;
  user_configured: boolean;
  site_configured: boolean;
};

export type PublicSourcesResponse = {
  items: PublicSource[];
  buy_min: number;
  buy_max: number;
  ttl_min_hours: number;
  ttl_max_hours: number;
};

export type PublicCredentialStatus = {
  configured: boolean;
};

export type PublicMailbox = {
  id: number;
  source_id: PublicSourceId;
  address: string;
  credential_origin: PublicCredentialOrigin;
  expires_at?: string | null;
  last_error?: string;
  created_at?: string;
};

export type PublicPurchaseRequest = {
  source_id: PublicSourceId;
  count: number;
  ttl_hours: number;
  credential: PublicCredentialOrigin;
};

export type PublicPurchaseResult = {
  items: PublicMailbox[];
};

export type AdminPublicSourcePatch = {
  enabled?: boolean;
  credential_mode?: PublicCredentialMode;
  site_secret?: string;
  base_url?: string;
};

export function isPublicSourceId(value: string): value is PublicSourceId {
  return (PUBLIC_SOURCE_IDS as readonly string[]).includes(value);
}

export function asItemList<T>(data: T[] | { items?: T[] } | undefined | null): T[] {
  if (!data) return [];
  if (Array.isArray(data)) return data;
  return data.items ?? [];
}
