export type { MailboxStats, User } from '../../api';

import type { APIKey as KeyBase } from '../../api';
import type { KeyPolicy, KeyUsage } from '../billing/contracts';

export type ResourceKind = 'mailbox' | 'domain' | 'connection' | 'assignment';
export type KeyResource = { id: number; label: string };
export type KeyScope = {
  operations: string[];
  all_resources: boolean;
} & Partial<Record<`${ResourceKind}_ids`, number[]>>;

export type APIKey = KeyBase & Partial<KeyPolicy> & KeyUsage & { scope?: KeyScope };

export type CreateApiKeyPayload = KeyPolicy & {
  scope: KeyScope;
  name: string;
  daily_limit: number;
  total_limit: number;
  expires_at?: string;
};

export type CreateApiKeyResponse = {
  api_key: APIKey;
  plain_key: string;
};
