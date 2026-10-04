// 与 internal/quota.AllDimensions 同源的 QuotaJSON 白名单。
// 展示标签走 quotaDimensionLabelKey，本清单只保证键集合一致。
export const QUOTA_DIMENSION_KEYS = [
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
  'webhook_deliveries_daily',
  'storage_bytes',
  'domain_mailbox_daily',
  'domain_rps',
  'advanced_lease_total',
  'advanced_lease_daily',
  'advanced_rps',
  'public_box_total',
  'public_box_daily',
  'public_rps'
] as const;

export type QuotaDimensionKey = (typeof QUOTA_DIMENSION_KEYS)[number];

export function isQuotaDimensionKey(key: string): key is QuotaDimensionKey {
  return (QUOTA_DIMENSION_KEYS as readonly string[]).includes(key);
}
