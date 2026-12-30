import { toast } from 'sonner';
import { navigatePublic } from './lib/publicNav';
import { currentText } from './locales';
import type zhCN from './locales/zh-CN';
import { useAppStore } from './store';

type LocaleText = typeof zhCN;

export type Int64String = `${number}`;
export type UsageValue = Int64String | 'true' | 'false' | 'unlimited';

export type ApiEnvelope<T> = {
  success: boolean;
  data: T;
  error?: unknown;
  usage?: Record<string, UsageValue>;
  code?: string;
  quota?: QuotaDimensionUsage;
  reset_at?: string | null;
  upgrade?: { url: string };
};

export type QuotaDimensionUsage = {
  name: string;
  used: number;
  limit: number;
};

export type QuotaUsageItem = {
  name: string;
  limit: number;
  used: number;
  remaining: number;
  reset_at?: string | null;
  accounting_ready?: boolean | null;
};

export type QuotaExhaustedInfo = {
  dimension: string;
  used: number;
  limit: number;
  resetAt?: string | null;
  upgradeUrl?: string;
};

type OpenString = string & {};

export type PaginatedResponse<T> = {
  items: T[];
  page: number;
  per_page: number;
  total: number;
  total_pages: number;
};

export type Domain = {
  id: number;
  domain: string;
  mode: 'public' | 'private';
  pool_membership?: 'none' | 'in' | string;
  pool_origin?: 'site' | 'user' | string;
  donated_at?: string | null;
  owner_id?: number;
  active: boolean;
  mx_verified: boolean;
  wildcard_enabled: boolean;
  wildcard_requested?: boolean;
  mx_auto_retry_enabled?: boolean;
  mx_auto_retry_started_at?: string;
  mx_auto_retry_until?: string;
  mx_auto_retry_next_at?: string;
  mx_auto_retry_last_at?: string;
  mx_auto_retry_count?: number;
  first_verified_at?: string;
  pending_delete_at?: string;
  last_mx_check_at?: string;
  last_mx_records?: string;
  last_check_message?: string;
  domain_expires_at?: string;
  mailbox_created_count?: number;
  health_failure_count?: number;
  health_recovery_count?: number;
  last_health_status?: string;
  last_health_run_id?: number;
  last_healthy_at?: string;
  last_unhealthy_at?: string;
  message_count?: number;
  created_at: string;
  updated_at: string;
};

export type PublicDomainItem = {
  id?: number;
  domain: string;
  mode: 'public' | 'private' | OpenString;
  message_count?: number;
  root_ready?: boolean;
  wildcard_ready?: boolean;
  wildcard_requested?: boolean;
  wildcard_pattern?: string;
  capabilities?: string[];
};

export type DomainAvailability = {
  domains?: string[];
  public_domains?: PublicDomainItem[];
  private_domains?: PublicDomainItem[];
  public_unavailable_reason?: string;
};

export type MessageSummary = {
  id: string;
  recipient: string;
  from_address: string;
  from_name?: string;
  subject: string;
  verification_code?: string;
  seen: boolean;
  preview: string;
  attachment_count?: number;
  created_at: string;
  expires_at: string;
};

/** SSE event pushed via /api/inbox-stream — matches backend events.MessageEvent */
export type InboxSSEEvent = {
  id: string;
  recipient: string;
  subject: string;
  from: string;
  created_at: string;
};

/** Parse an RFC 5322 "From" value (e.g. "Name <addr>" or "addr") into parts. */
export function parseFromAddress(from: string): { from_address: string; from_name?: string } {
  const match = from.match(/^\s*(.+?)\s*<([^>]+)>\s*$/);
  if (match) {
    return { from_name: match[1].trim(), from_address: match[2].trim() };
  }
  return { from_address: from.trim() };
}

export type MessageDetail = {
  id: string;
  recipient: string;
  from_address: string;
  from_name?: string;
  subject: string;
  verification_code?: string;
  seen: boolean;
  text_content?: string;
  html_content?: string;
  headers_json?: string;
  attachment_count?: number;
  attachments?: AttachmentMetadata[];
  created_at: string;
  expires_at: string;
};

export type AttachmentMetadata = {
  id: string;
  message_id?: string;
  sequence: number;
  filename?: string;
  content_type?: string;
  disposition?: string;
  content_id?: string;
  transfer_encoding?: string;
  size_bytes: number;
  sha256?: string;
  inline: boolean;
  downloadable?: boolean;
  download_url?: string;
  created_at: string;
};

export type ShareResourceType = 'mailbox' | 'remote_connection' | (string & {});

export type ShareAccessKeyMode = 'auto' | 'custom' | 'none';

export type RemoteConnectionShareSummary = {
  id?: number;
  address?: string;
  provider_kind?: string;
  display_name?: string;
};

export type ShareLinkDTO = {
  id: number;
  resource_type: ShareResourceType;
  mailbox_id?: number;
  mailbox_email?: string;
  remote_connection_id?: number;
  remote_connection_address?: string;
  remote_connection?: RemoteConnectionShareSummary;
  note?: string;
  can_copy?: boolean;
  token?: string;
  access_key?: string;
  token_prefix: string;
  share_url?: string;
  access_url?: string;
  key_set?: boolean;
  expires_at?: string;
  revoked_at?: string;
  access_count: number;
  last_accessed_at?: string;
  created_at: string;
  updated_at: string;
};

export type CreateShareLinkInput = {
  resource_type: 'mailbox' | 'remote_connection';
  mailbox_id?: number;
  remote_connection_id?: number;
  expires_at?: string;
  access_key_mode?: ShareAccessKeyMode;
  access_key?: string;
  note?: string;
};

export type BulkCreateShareLinksInput = {
  resource_type: 'mailbox' | 'remote_connection';
  mailbox_ids?: number[];
  remote_connection_ids?: number[];
  expires_at?: string;
  access_key_mode: ShareAccessKeyMode;
  access_key?: string;
  note?: string;
};

export type BulkCreateShareLinkFailure = {
  id: number;
  reason: string;
};

export type BulkCreateShareLinksResponse = {
  items: ShareLinkDTO[];
  failed: BulkCreateShareLinkFailure[];
  created_count: number;
  failed_count: number;
};

export type PatchShareLinkInput = {
  expires_at?: string;
  note?: string;
  access_key_mode?: ShareAccessKeyMode;
  access_key?: string;
};

export type RevealedShareLinkItem = {
  id: number;
  resource_type: ShareResourceType;
  mailbox_id?: number;
  mailbox_email?: string;
  remote_connection_id?: number;
  remote_connection_address?: string;
  note?: string;
  token_prefix: string;
  key_set: boolean;
  expires_at?: string;
  share_url?: string;
  access_url?: string;
  access_key?: string;
  recoverable: boolean;
};

export type RevealShareLinksResponse = {
  items: RevealedShareLinkItem[];
  unrecoverable_count: number;
};

export type ShareLinkSummaryDTO = {
  total: number;
  active: number;
  inactive: number;
  total_accesses: number;
  key_set: number;
};

export type ShareLinksListResponse = PaginatedResponse<ShareLinkDTO> & {
  summary?: ShareLinkSummaryDTO;
};

export type BulkDeleteShareLinksResponse = {
  deleted: number;
};

export type AdminShareLinkDTO = {
  id: number;
  resource_type: ShareResourceType;
  mailbox_id?: number;
  token_prefix: string;
  key_set?: boolean;
  expires_at?: string;
  revoked_at?: string;
  access_count: number;
  last_accessed_at?: string;
  created_at: string;
  updated_at: string;
  owner_id: number;
  owner_email?: string;
  owner_role?: 'user' | 'admin' | OpenString;
  mailbox_email?: string;
  mailbox_owner_id?: number;
};

export type ShareLinkAccessLogDTO = {
  id: number;
  share_link_id: number;
  resource_type: ShareResourceType;
  mailbox_id?: number;
  success: boolean;
  failure_reason?: string;
  ip: string;
  user_agent: string;
  created_at: string;
};

export type PublicSharedMailboxMetadata = {
  id: number;
  email: string;
  local_part?: string;
  host?: string;
  domain_id?: number;
  message_count?: number;
  last_message_at?: string;
  created_at?: string;
};

export type PublicSharedLocked = {
  resource_type: ShareResourceType;
  token_prefix: string;
  key_required?: boolean;
  locked?: boolean;
  expires_at?: string;
  mailbox?: PublicSharedMailboxMetadata;
};

export type PublicSharedMailbox = {
  resource_type: 'mailbox';
  token_prefix?: string;
  expires_at?: string;
  mailbox: PublicSharedMailboxMetadata;
};

export type PublicSharedMailboxMessage = {
  id: string;
  recipient: string;
  from_address: string;
  from_name?: string;
  subject: string;
  verification_code?: string;
  text_content?: string;
  html_content?: string;
  attachments: AttachmentMetadata[];
  created_at: string;
  expires_at: string;
  seen?: boolean;
  preview?: string;
  headers_json?: string;
  attachment_count?: number;
};

export type PublicSharedResponse = PublicSharedLocked | PublicSharedMailbox;

export type WebhookEndpointDTO = {
  id: number;
  name: string;
  url: string;
  secret?: string;
  secret_preview?: string;
  enabled: boolean;
  events: string[];
  scope: 'all' | 'domain' | 'mailbox' | OpenString;
  domain_id?: number;
  mailbox_id?: number;
  last_success_at?: string;
  last_failure_at?: string;
  failure_count: number;
  disabled_at?: string;
  created_at: string;
  updated_at: string;
};

export type AdminWebhookEndpointDTO = {
  id: number;
  owner_id: number;
  owner_email?: string;
  owner_role?: 'user' | 'admin' | OpenString;
  name: string;
  url: string;
  enabled: boolean;
  events: string[];
  scope: 'all' | 'domain' | 'mailbox' | OpenString;
  domain_id?: number;
  domain_name?: string;
  mailbox_id?: number;
  mailbox_email?: string;
  last_success_at?: string;
  last_failure_at?: string;
  failure_count: number;
  disabled_at?: string;
  created_at: string;
  updated_at: string;
};

export type WebhookDeliveryDTO = {
  id: string;
  endpoint_id: number;
  event_type: string;
  message_id?: string;
  status: 'pending' | 'delivering' | 'retry' | 'succeeded' | 'failed' | OpenString;
  attempt_count: number;
  max_attempts: number;
  next_attempt_at?: string;
  last_attempt_at?: string;
  succeeded_at?: string;
  response_status?: number;
  error?: string;
  created_at: string;
  updated_at: string;
};

export type APIKey = {
  id: number;
  name: string;
  key_prefix: string;
  enabled: boolean;
  daily_limit: number;
  total_limit: number;
  used_today: number;
  total_used: number;
  last_used_at?: string;
  expires_at?: string;
  created_at: string;
};

export type QuotaOverrideItem = {
  dimension: string;
  /** 0 = 无限（全库哨兵，与 plan 维度一致） */
  limit: number;
  expires_at?: string | null;
  note?: string;
};

export type User = {
  id: number;
  email: string;
  nickname: string;
  avatar_url?: string;
  email_verified?: boolean;
  role: 'user' | 'admin';
  is_root?: boolean;
  admin_permissions?: string[];
  authz_revision?: number;
  enabled: boolean;
  daily_limit: number;
  total_limit: number;
  used_today: number;
  total_used: number;
  public_mailbox_created: number;
  public_mailbox_today: number;
  public_mailbox_date?: string;
  domain_mailbox_today?: number;
  private_mailbox_created: number;
  onboarding_required?: boolean;
  onboarding_completed_at?: string;
  onboarding_skipped_at?: string;
  // 生效会员只读投影；账号资料 PATCH 严禁写入 plan_id / plan_expires_at。
  effective_plan_id?: number;
  effective_plan_name?: string;
  effective_plan_expires_at?: string;
  effective_benefit_id?: number | null;
  effective_segment_end?: string | null;
  effective_timed_queue_end?: string | null;
  has_permanent_base?: boolean;
  next_change_at?: string | null;
  plan_id?: number;
  plan_name?: string;
  plan_expires_at?: string;
  quota_overrides?: QuotaOverrideItem[];
  donate_blocked?: boolean;
  donate_exit_count?: number;
  last_used_at?: string;
  created_at: string;
};

export type PlanDTO = {
  id: number;
  code: string;
  name: string;
  tagline?: string;
  sort_order: number;
  is_active: boolean;
  featured?: boolean;
  listed?: boolean;
  price_monthly_cents: number;
  price_quarterly_cents: number;
  price_yearly_cents: number;
  quota_json: string;
  duration_days: number;
  version?: number;
  current_benefit_id?: number | null;
  current_benefit_version_no?: number;
  created_at?: string;
  updated_at?: string;
};

export type PlanQuotaValues = Record<string, number>;

export type BillingOrderDTO = {
  id: number;
  order_no: string;
  user_id: number;
  plan_id: number;
  duration: string;
  amount_cents: number;
  status: 'pending' | 'paid' | 'expired' | 'cancelled' | 'manual_review' | (string & {});
  provider: string;
  provider_trade_no: string;
  paid_at?: string | null;
  expire_at: string;
  created_at: string;
  claim_note?: string;
  user_email?: string;
  plan_name?: string;
  benefit_id?: number | null;
  confirmed_duration_days?: number;
  duration_policy?: string;
  sale_config_rev?: number;
};

export type AdminUserEntitlementGrantDTO = {
  id: number;
  plan_id: number;
  plan_code: string;
  plan_name: string;
  benefit_id: number;
  benefit_version_no: number;
  effective_tier: number;
  source_kind: 'order' | 'cdk_redemption' | 'donation_draw' | 'root_assignment' | OpenString;
  source_id: string;
  term_kind: 'finite' | 'permanent' | OpenString;
  duration_days?: number | null;
  duration_seconds?: number | null;
  duration_policy: string;
  effect: string;
  state: 'running' | 'queued' | 'active_base' | 'elapsed' | 'cancelled' | 'truncated' | 'noop' | OpenString;
  start_at?: string | null;
  end_at?: string | null;
  granted_at: string;
  revoked_at?: string | null;
  revoke_reason?: string;
  can_revoke: boolean;
};

export type AdminCandidatePlanBenefitDTO = {
  plan_id: number;
  code: string;
  name: string;
  is_active: boolean;
  benefit_id: number;
  version_no: number;
  effective_tier: number;
  quota_json: string;
  domain_free_monthly: number;
  rental_discount_bps: number;
};

export type AdminMembershipSourceSummaryDTO = {
  grant_id: number;
  plan_id: number;
  plan_code: string;
  plan_name: string;
  benefit_id: number;
  source_kind: 'order' | 'cdk_redemption' | 'donation_draw' | 'root_assignment' | OpenString;
  term_kind: 'finite' | 'permanent' | OpenString;
  effect: 'scheduled' | 'permanent_base' | 'noop_covered_by_permanent' | OpenString;
  state: 'running' | 'queued' | 'active_base' | 'elapsed' | 'cancelled' | 'truncated' | 'noop' | OpenString;
  start_at?: string | null;
  end_at?: string | null;
};

export type AdminUserEntitlementProjectionDTO = {
  as_of: string;
  plan_id?: number | null;
  plan_code?: string;
  plan_name?: string;
  benefit_id?: number | null;
  benefit_version_no?: number;
  effective_tier: number;
  grant_id?: number | null;
  source_kind?: string;
  segment_end?: string | null;
  timed_queue_end?: string | null;
  has_permanent_base: boolean;
  next_change_at?: string | null;
  source_summary?: AdminMembershipSourceSummaryDTO[];
};

export type AdminUserEntitlementsDTO = {
  user_id: number;
  email: string;
  daily_limit: number;
  entitlement_rev: number;
  projection: AdminUserEntitlementProjectionDTO;
  grants: AdminUserEntitlementGrantDTO[];
  candidate_plans: AdminCandidatePlanBenefitDTO[];
};

export type AdminManualGrantPreviewInput = {
  plan_id: number;
  expected_benefit_id: number;
  term_kind: 'finite' | 'permanent';
  duration_days?: number;
  expires_at?: string;
};

export type AdminManualGrantPreviewDTO = {
  plan_id: number;
  benefit_id: number;
  version_no: number;
  term_kind: string;
  duration_days?: number | null;
  duration_seconds?: number | null;
  duration_policy: string;
  effect: string;
  planned_start?: string | null;
  planned_end?: string | null;
  will_clear_daily_limit: boolean;
  current_daily_limit: number;
};

export type AdminManualGrantInput = AdminManualGrantPreviewInput & {
  request_id: string;
  reason?: string;
};

export type AdminManualGrantResultDTO = {
  assignment_id: number;
  grant_id: number;
  plan_id: number;
  benefit_id: number;
  effect: string;
  start_at?: string | null;
  end_at?: string | null;
  cleared_daily_limit: boolean;
  idempotent: boolean;
  entitlements: AdminUserEntitlementsDTO;
};

export type AdminRevokeAffectedSegmentDTO = {
  grant_id: number;
  action: string;
  old_start: string;
  old_end?: string | null;
  new_start?: string | null;
  new_end?: string | null;
};

export type AdminRevokePreviewDTO = {
  grant_id: number;
  plan_id: number;
  benefit_id: number;
  term_kind: string;
  action: string;
  previous_start: string;
  previous_end?: string | null;
  retained_until?: string | null;
  removed_duration_seconds: number;
  affected: AdminRevokeAffectedSegmentDTO[];
  fallback_to_permanent_base: boolean;
  fallback_benefit_id?: number | null;
};

export type AdminRevokeManualGrantInput = {
  request_id: string;
  reason: string;
};

export type AdminRevokeManualGrantResultDTO = {
  revocation_id: number;
  grant_id: number;
  idempotent: boolean;
  affected: AdminRevokeAffectedSegmentDTO[];
  entitlements: AdminUserEntitlementsDTO;
};

export type CheckoutResultDTO = {
  order: BillingOrderDTO;
  provider: 'epay' | 'manual' | (string & {});
  pay_url?: string;
  instructions?: string;
};

export type LedgerEntryDTO = {
  id: number;
  delta_cents: number;
  reason: string;
  ref_id: string;
  created_at: string;
};

export type BillingBalanceDTO = {
  balance_cents: number;
  entries: PaginatedResponse<LedgerEntryDTO>;
};

export type ManualClaimInput = {
  order_no: string;
  note: string;
};

export type CDKRedemptionSummaryDTO = {
  total: number;
  balance_count: number;
  plan_count: number;
};

export type CDKRedemptionPage = PaginatedResponse<{
  id: number;
  code_prefix: string;
  code_type: string;
  created_at: string;
}> & {
  summary?: CDKRedemptionSummaryDTO;
};

export type MailboxInfo = {
  id: number;
  owner_id: number;
  email: string;
  local_part: string;
  host: string;
  domain_id: number;
  message_count: number;
  last_message_at?: string;
  created_at: string;
};

export type MailboxStats = {
  public_mailbox_created: number;
  public_mailbox_today: number;
  domain_mailbox_today: number;
  domain_mailbox_daily_limit: number;
  domain_mailbox_remaining: number;
  domain_mailbox_reset_at?: string | null;
  private_mailbox_created: number;
  has_public_domain: boolean;
  require_public_domain: boolean;
};

export type SystemQuotaSettings = {
  id: number;
  version?: number;
  public_domain_mailbox_limit: number;
  user_daily_public_mailbox_limit: number;
  require_public_domain_for_quota: boolean;
  enable_user_onboarding: boolean;
  storage_warn_percent?: number;
  storage_warn_message?: string;
  export_retention_hours?: number;
  business_timezone?: string;
  calendar_source?: string;
  calendar_confirmed_at?: string | null;
  created_at: string;
  updated_at: string;
};

export type MailPlaneFamily = {
  family: string;
  sell_enabled: boolean;
  bind_enabled?: boolean;
  reclaim_hours: number;
};

export type MailPlanes = {
  version?: number;
  domain_enabled: boolean;
  advanced_enabled: boolean;
  families: MailPlaneFamily[];
  advanced_buy_min?: number;
  advanced_buy_max?: number;
  domain_buy_min?: number;
  domain_buy_max?: number;
  domain_ttl_min_hours?: number;
  domain_ttl_max_hours?: number;
  domain_unit_cents?: number;
};

export type AdvancedCatalogItem = {
  family: string;
  sell_enabled: boolean;
  available: number;
  unit_cents: number;
  discount_bps: number;
  /** 目录为折后单价，确认时按本次数量计算整单金额。 */
  amount_cents: number;
  lease_hours: number;
};

export type AdvancedCatalog = {
  items: AdvancedCatalogItem[];
};

export type AdvancedPurchaseItem = {
  id: number;
  address: string;
  family: string;
  provider_kind: string;
  expires_at?: string | null;
};

export type AdvancedPurchaseResult = {
  items: AdvancedPurchaseItem[];
};

export type UserOnboardingStatus = {
  enabled: boolean;
  required: boolean;
  require_public_domain_for_quota: boolean;
  has_ready_public_domain: boolean;
  has_mailbox: boolean;
  has_api_key: boolean;
  can_complete: boolean;
  next_step?: 'domain' | 'mailbox' | 'advanced' | 'api-key' | 'api-docs' | OpenString;
  completed: boolean;
  skipped: boolean;
  completed_at?: string;
  skipped_at?: string;
};

export type AppNotification = {
  id: number;
  user_id?: number;
  domain_id?: number;
  type: 'MX_FAILED' | 'MX_RECOVERED' | 'DOMAIN_EXPIRING' | 'DOMAIN_EXPIRED' | OpenString;
  message: string;
  read: boolean;
  created_at: string;
};

export type SiteCalendarStatus = 'uninstalled' | 'confirmed' | 'needs_confirmation' | 'invalid' | OpenString;

export type SiteCalendarConfirmResult = {
  calendar_status: 'confirmed' | OpenString;
  business_timezone: string;
  source: string;
  confirmed_at: string;
  rules_build: string;
};

export type InstallStatus = {
  installed: boolean;
  calendar_status?: SiteCalendarStatus;
  business_timezone?: string;
  suggested_timezone?: string;
  site_api_calls_today?: number;
  registered_users?: number;
  hosted_domains?: number;
  config?: {
    http_addr: string;
    smtp_addr: string;
    public_base_url: string;
    mail_hostname: string;
    expected_mx: string;
    database_driver: string;
    database_url: string;
    env_path?: string;
  };
  deployment?: {
    kind: string;
    container: boolean;
    config_locked: boolean;
    config_lock_reason?: string;
  };
};

export type InstallResult = {
  installed: boolean;
  calendar_status?: SiteCalendarStatus;
  business_timezone?: string;
  restart_required: boolean;
  env_written: boolean;
  env_error?: string;
  env_path: string;
  env_content?: string;
  deployment_kind: string;
  config_lock_reason?: string;
};

export type Announcement = {
  id: number;
  title: string;
  content: string;
  admin_id: number;
  read: boolean;
  created_at: string;
  updated_at: string;
};

export type AdminAnnouncement = Announcement & {
  reader_count: number;
};

export type AdminUsersSummary = {
  total: number;
  enabled: number;
  disabled: number;
  admin: number;
  user: number;
};

export type AdminAnnouncementSummary = {
  total: number;
  read_records: number;
};

export type AdminAnnouncementPage = PaginatedResponse<AdminAnnouncement> & {
  summary?: AdminAnnouncementSummary;
};

export type AdminShareLinksSummary = {
  total: number;
  active: number;
  revoked: number;
  expired: number;
};

export type AdminShareLinksPage = PaginatedResponse<AdminShareLinkDTO> & {
  summary?: AdminShareLinksSummary;
};

export type AdminWebhooksSummary = {
  total: number;
  enabled: number;
  disabled: number;
  failing: number;
};

export type AdminWebhooksPage = PaginatedResponse<AdminWebhookEndpointDTO> & {
  summary?: AdminWebhooksSummary;
};

export type InstallDNSProbe = {
  source: string;
  resolver?: string;
  authoritative: boolean;
  verified: boolean;
  mx_records?: string[];
  error?: string;
};

export type InstallDNSMXCheck = {
  domain: string;
  mx_verified: boolean;
  dns_status: string;
  mx_records?: string[];
  dns_checks?: InstallDNSProbe[];
  check_message?: string;
};

export type InstallAddressCheck = {
  host: string;
  expected_ip: string;
  verified: boolean;
  addresses?: string[];
  error?: string;
};

export type InstallDNSCheckResult = {
  verified: boolean;
  domain: string;
  mail_hostname: string;
  expected_mx: string;
  address_check?: InstallAddressCheck;
  mx_check?: InstallDNSMXCheck;
  wildcard_check?: InstallDNSMXCheck | null;
  message: string;
};

type RequestOptions = RequestInit & {
  apiKey?: string;
  timeout?: number;
  retries?: number;
  retryDelay?: number;
};

export type ApiErrorKind = 'http' | 'business' | 'parse' | 'timeout' | 'abort';

type ApiErrorOptions = {
  httpStatus?: number;
  kind?: ApiErrorKind;
  code?: string;
  error?: unknown;
  data?: unknown;
  quota?: QuotaExhaustedInfo;
};

export class ApiError extends Error {
  status: number;
  httpStatus: number;
  kind: ApiErrorKind;
  code?: string;
  error?: unknown;
  // 错误回执仅供调用方判断部分成功，不随异常对象序列化。
  readonly #data: unknown;
  get data(): unknown {
    return this.#data;
  }
  quota?: QuotaExhaustedInfo;

  constructor(message: string, status: number, options: ApiErrorOptions = {}) {
    super(message);
    this.name = 'ApiError';
    this.status = status;
    this.httpStatus = options.httpStatus ?? status;
    this.kind = options.kind ?? 'http';
    this.code = options.code;
    this.error = options.error;
    this.#data = options.data;
    this.quota = options.quota;
  }
}

export function isQuotaExhaustedError(error: unknown): error is ApiError & { quota: QuotaExhaustedInfo } {
  return error instanceof ApiError && error.quota != null;
}

export const CONSOLE_CONTRACT_HEADER = 'X-Console-Contract';
export const CONSOLE_CONTRACT_VERSION = '2026.1';
export const CLIENT_VERSION_MISMATCH_CODE = 'CLIENT_VERSION_MISMATCH';
export const SITE_CALENDAR_UNCONFIRMED_CODE = 'SITE_CALENDAR_UNCONFIRMED';
export const CONTRACT_MISMATCH_EVENT = 'jovemail:contract-mismatch';

export type ConsoleContractMismatchInfo = {
  clientVersion: string;
  serverVersion?: string | null;
  source: 'response' | 'version_probe';
};

let consoleContractMismatch: ConsoleContractMismatchInfo | null = null;

export function getConsoleContractMismatch(): ConsoleContractMismatchInfo | null {
  return consoleContractMismatch;
}

export function isConsoleContractMismatched(): boolean {
  return consoleContractMismatch !== null;
}

export function resetConsoleContractMismatch(): void {
  consoleContractMismatch = null;
}

export function isClientVersionMismatchError(error: unknown): error is ApiError {
  return error instanceof ApiError && error.code === CLIENT_VERSION_MISMATCH_CODE;
}

export function markConsoleContractMismatch(info: ConsoleContractMismatchInfo): void {
  consoleContractMismatch = info;
  if (typeof window !== 'undefined' && typeof window.dispatchEvent === 'function') {
    window.dispatchEvent(new CustomEvent(CONTRACT_MISMATCH_EVENT, { detail: info }));
  }
}

export function checkServerConsoleContract(
  versionPayload: { console_contract?: string | null } | null | undefined
): boolean {
  const serverVersion = typeof versionPayload?.console_contract === 'string'
    ? versionPayload.console_contract.trim()
    : '';
  if (!serverVersion || serverVersion !== CONSOLE_CONTRACT_VERSION) {
    markConsoleContractMismatch({
      clientVersion: CONSOLE_CONTRACT_VERSION,
      serverVersion: serverVersion || null,
      source: 'version_probe'
    });
    return false;
  }
  return true;
}

function isUnsafeHttpMethod(method: string | undefined): boolean {
  const normalized = (method || 'GET').toUpperCase();
  return normalized === 'POST' || normalized === 'PUT' || normalized === 'PATCH' || normalized === 'DELETE';
}

function stripQueryAndHash(path: string): string {
  return path.split(/[?#]/, 1)[0];
}

// 与后端 route_registry.go 中 RequireConsoleContract: false 的写路径严格对齐，
// 避免版本失配时锁死登录、注册、通行密钥、安装向导或退出登录。
const CONTRACT_MISMATCH_EXEMPT_WRITE_PATHS = new Set([
  '/api/auth/logout',
  '/api/auth/login',
  '/api/auth/register',
  '/api/auth/register/captcha',
  '/api/auth/register/verify',
  '/api/auth/passkeys/login/start',
  '/api/auth/passkeys/login/finish',
  '/api/install',
  '/api/install/dns-check'
]);

export function isContractMismatchExemptWritePath(path: string): boolean {
  const normalized = stripQueryAndHash(path).replace(/\/+$/, '');
  return CONTRACT_MISMATCH_EXEMPT_WRITE_PATHS.has(normalized);
}

export function createContractMismatchError(): ApiError {
  const isZh = useAppStore.getState().language === 'zh-CN';
  return new ApiError(
    isZh
      ? '控制台版本与服务端不匹配，已暂停写入以保护本地草稿，请手动刷新页面后再继续。'
      : 'Client version mismatch. Please refresh the page to continue.',
    409,
    {
      httpStatus: 409,
      kind: 'http',
      code: CLIENT_VERSION_MISMATCH_CODE
    }
  );
}

const DEFAULT_TIMEOUT = 30000;
const BUSINESS_ERROR_STATUS = 422;
const pendingGetRequests = new Map<string, Promise<unknown>>();
let sessionRequestEpoch = 0;

export function clearPendingGetRequests() {
  sessionRequestEpoch += 1;
  pendingGetRequests.clear();
}

export async function api<T>(path: string, options: RequestOptions = {}): Promise<T> {
  const {
    apiKey,
    timeout = DEFAULT_TIMEOUT,
    retries = 0,
    retryDelay = 1000,
    ...fetchOptions
  } = options;

  if (isDedupableDefaultGet(fetchOptions)) {
    const dedupeHeaders = buildRequestHeaders(fetchOptions.headers, fetchOptions.body, apiKey);
    const dedupeKey = getDedupeKey(path, dedupeHeaders, apiKey);
    const pending = pendingGetRequests.get(dedupeKey);
    if (pending) return pending as Promise<T>;

    const request = runApiRequest<T>(path, fetchOptions, apiKey, timeout, retries, retryDelay);
    pendingGetRequests.set(dedupeKey, request);
    try {
      return await request;
    } finally {
      if (pendingGetRequests.get(dedupeKey) === request) {
        pendingGetRequests.delete(dedupeKey);
      }
    }
  }

  return runApiRequest<T>(path, fetchOptions, apiKey, timeout, retries, retryDelay);
}

async function runApiRequest<T>(
  path: string,
  fetchOptions: RequestInit,
  apiKey: string | undefined,
  timeout: number,
  retries: number,
  retryDelay: number
): Promise<T> {
  // 客户端已处于版本失配态时，阻止后续内部写提交（保留本地草稿、不自动刷新或重放），但允许退出登录。
  if (
    consoleContractMismatch !== null &&
    !apiKey &&
    isUnsafeHttpMethod(fetchOptions.method) &&
    !isContractMismatchExemptWritePath(path)
  ) {
    throw createContractMismatchError();
  }

  let lastError = new Error('request failed');

  for (let attempt = 0; attempt <= retries; attempt += 1) {
    const headers = buildRequestHeaders(fetchOptions.headers, fetchOptions.body, apiKey);

    let timedOut = false;
    const controller = new AbortController();
    const timeoutId = timeout > 0 ? window.setTimeout(() => {
      timedOut = true;
      abortController(controller, new DOMException('Request timed out', 'TimeoutError'));
    }, timeout) : undefined;
    const abortFromCaller = () => abortController(controller, fetchOptions.signal?.reason || new DOMException('Request aborted', 'AbortError'));
    if (fetchOptions.signal?.aborted) {
      abortFromCaller();
    } else {
      fetchOptions.signal?.addEventListener('abort', abortFromCaller, { once: true });
    }

    try {
      const response = await fetch(path, {
        ...fetchOptions,
        headers,
        signal: controller.signal,
        credentials: 'same-origin'
      });
      const raw = await response.text();
      let envelope: ApiEnvelope<T>;
      try {
        envelope = parseApiEnvelope<T>(raw);
      } catch {
        const fallback = raw.replace(/<[^>]*>/g, ' ').replace(/\s+/g, ' ').trim();
        const details = fallback ? `: ${fallback.slice(0, 120)}` : '';
        const message = response.ok
          ? `API ${path} returned non-JSON content. Check the backend route or sign-in state${details}`
          : fallback
            ? `Request failed (HTTP ${response.status})${details}`
            : (response.statusText || `HTTP ${response.status}`);
        throw new ApiError(message, response.status, { httpStatus: response.status, kind: 'parse' });
      }
      if (!response.ok || !envelope.success) {
        const businessFailure = response.ok && !envelope.success;
        const quotaInfo = readQuotaExhaustedInfo(envelope);
        if (quotaInfo) notifyQuotaExhausted(quotaInfo);
        if (response.status === 409 && envelope.code === CLIENT_VERSION_MISMATCH_CODE) {
          markConsoleContractMismatch({
            clientVersion: CONSOLE_CONTRACT_VERSION,
            source: 'response'
          });
        }
        throw new ApiError(
          String(envelope.error || response.statusText || `HTTP ${response.status}`),
          businessFailure ? BUSINESS_ERROR_STATUS : response.status,
          {
            httpStatus: response.status,
            kind: businessFailure ? 'business' : 'http',
            code: envelope.code,
            error: envelope.error,
            data: envelope.data,
            quota: quotaInfo ?? undefined
          }
        );
      }
      if (stripQueryAndHash(path) === '/api/version' && !apiKey) {
        checkServerConsoleContract(envelope.data as { console_contract?: string | null } | null);
      }
      return envelope.data;
    } catch (err) {
      lastError = err instanceof Error ? err : new Error(String(err));
      const retryable = err instanceof TypeError || err instanceof SyntaxError || timedOut;
      if (attempt < retries && retryable) {
        const delay = retryDelay * Math.pow(2, attempt) * (0.5 + Math.random() * 0.5);
        await new Promise((resolve) => window.setTimeout(resolve, delay));
        continue;
      }
      if (timedOut) {
        throw new ApiError('Request timed out', 408, { httpStatus: 408, kind: 'timeout', error: lastError });
      }
      if ((err as { name?: string })?.name === 'AbortError') {
        throw new ApiError('Request aborted', 0, { httpStatus: 0, kind: 'abort', error: lastError });
      }
      throw lastError;
    } finally {
      if (timeoutId !== undefined) window.clearTimeout(timeoutId);
      fetchOptions.signal?.removeEventListener('abort', abortFromCaller);
    }
  }

  throw lastError;
}

function abortController(controller: AbortController, reason: unknown) {
  try {
    controller.abort(reason);
  } catch {
    controller.abort();
  }
}

const QUOTA_EXHAUSTED_CODE = 'QUOTA_EXHAUSTED';
const QUOTA_TOAST_ID = 'jovemail-quota-exhausted';

function readQuotaExhaustedInfo(envelope: ApiEnvelope<unknown>): QuotaExhaustedInfo | null {
  if (envelope.code !== QUOTA_EXHAUSTED_CODE || !envelope.quota) return null;
  return {
    dimension: envelope.quota.name,
    used: envelope.quota.used,
    limit: envelope.quota.limit,
    resetAt: envelope.reset_at ?? null,
    upgradeUrl: envelope.upgrade?.url
  };
}

export function resolveQuotaUpgradeHref(rawUrl?: string): string {
  const trimmed = (rawUrl ?? '').trim();
  if (!trimmed || trimmed === '#/pricing' || trimmed === '/#/pricing' || trimmed === '/app/pricing') {
    return '/app/pricing';
  }
  // 拒绝控制字符与反斜杠，避免浏览器将 `/\evil.com` 等折叠为跨站跳转。
  // eslint-disable-next-line no-control-regex
  if (/[\u0000-\u001f\u007f\\]/.test(trimmed)) {
    return '/app/pricing';
  }

  let candidate: string | null = null;
  if (trimmed.startsWith('#/') && !trimmed.startsWith('#//')) {
    candidate = `/${trimmed}`;
  } else if (trimmed.startsWith('/') && !trimmed.startsWith('//')) {
    candidate = trimmed;
  }
  if (!candidate) {
    return '/app/pricing';
  }

  try {
    const parsed = new URL(candidate, 'https://jovemail.invalid');
    if (parsed.origin !== 'https://jovemail.invalid') {
      return '/app/pricing';
    }
    return candidate;
  } catch {
    return '/app/pricing';
  }
}

function notifyQuotaExhausted(info: QuotaExhaustedInfo) {
  // 结构化 429 全局提示：用量 + 重置时间 + 升级出路；固定 id 防连击堆积。
  const text = currentText();
  const dimensionLabel = quotaDimensionLabel(info.dimension, text);
  const resetLabel = quotaResetLabel(info.resetAt, text);
  toast.error(`${dimensionLabel} ${info.used}/${info.limit}`, {
    id: QUOTA_TOAST_ID,
    description: resetLabel || text.quota.exhaustedDesc,
    action: {
      label: text.quota.upgrade,
      onClick: () => {
        navigatePublic(resolveQuotaUpgradeHref(info.upgradeUrl));
      }
    },
    duration: 8000
  });
}

export type QuotaDimensionLabelKey = keyof LocaleText['pricing']['dimension'];

export function quotaDimensionLabelKey(name: string): QuotaDimensionLabelKey | null {
  switch (name) {
    case 'mailboxes_total': return 'mailboxesTotal';
    case 'domains': return 'domains';
    case 'api_keys': return 'apiKeys';
    case 'api_call_daily': return 'apiCallDaily';
    case 'api_call_monthly': return 'apiCallMonthly';
    case 'webhooks': return 'webhooks';
    case 'share_links': return 'shareLinks';
    case 'remote_connections': return 'remoteConnections';
    case 'mailbox_retention_days': return 'mailboxRetentionDays';
    case 'message_size_mb': return 'messageSizeMb';
    case 'webhook_deliveries_daily': return 'webhookDeliveriesDaily';
    case 'storage_bytes': return 'storageBytes';
    case 'domain_mailbox_daily': return 'domainMailboxDaily';
    case 'domain_mailbox_batch': return 'domainMailboxBatch';
    case 'domain_rps': return 'domainRps';
    case 'advanced_lease_total': return 'advancedLeaseTotal';
    case 'advanced_lease_daily': return 'advancedLeaseDaily';
    case 'advanced_lease_batch': return 'advancedLeaseBatch';
    case 'advanced_rps': return 'advancedRps';
    default: return null;
  }
}

function quotaDimensionLabel(name: string, text: LocaleText) {
  const key = quotaDimensionLabelKey(name);
  return key ? text.pricing.dimension[key] : name;
}

function quotaResetLabel(resetAt: string | null | undefined, text: LocaleText) {
  if (!resetAt) return '';
  const delta = new Date(resetAt).getTime() - Date.now();
  if (!Number.isFinite(delta) || delta <= 0) return text.quota.resetTomorrow;
  const totalSeconds = Math.max(1, Math.round(delta / 1000));
  const hours = Math.floor(totalSeconds / 3600);
  const minutes = Math.floor((totalSeconds % 3600) / 60);
  const seconds = totalSeconds % 60;
  if (hours > 0) {
    return text.quota.resetIn
      .replace('{duration}', `${hours}${text.quota.unitHours}${minutes}${text.quota.unitMinutes}`);
  }
  if (minutes > 0) {
    return text.quota.resetIn
      .replace('{duration}', `${minutes}${text.quota.unitMinutes}${seconds}${text.quota.unitSeconds}`);
  }
  return text.quota.resetIn.replace('{duration}', `${seconds}${text.quota.unitSeconds}`);
}

function parseApiEnvelope<T>(raw: string): ApiEnvelope<T> {
  const value = JSON.parse(raw) as unknown;
  if (!isApiEnvelope(value)) {
    throw new SyntaxError('Invalid API response envelope');
  }
  return value as ApiEnvelope<T>;
}

function isApiEnvelope(value: unknown): value is ApiEnvelope<unknown> {
  return Boolean(
    value &&
      typeof value === 'object' &&
      'success' in value &&
      typeof (value as { success?: unknown }).success === 'boolean'
  );
}

function buildRequestHeaders(headersInit: HeadersInit | undefined, body: RequestInit['body'], apiKey?: string) {
  const headers = new Headers(headersInit);
  if (!headers.has('Content-Type') && isJSONBody(body)) {
    headers.set('Content-Type', 'application/json');
  }
  if (apiKey) {
    headers.set('X-API-Key', apiKey);
  } else if (!headers.has(CONSOLE_CONTRACT_HEADER)) {
    headers.set(CONSOLE_CONTRACT_HEADER, CONSOLE_CONTRACT_VERSION);
  }
  return headers;
}

function isJSONBody(body: RequestInit['body']) {
  return typeof body === 'string';
}

function isDedupableDefaultGet(fetchOptions: RequestInit) {
  return fetchOptions.method === undefined && fetchOptions.body == null && fetchOptions.signal === undefined;
}

function getDedupeKey(path: string, headers: Headers, apiKey?: string) {
  return JSON.stringify([
    path,
    apiKey || '',
    apiKey ? '' : sessionRequestEpoch,
    Array.from(headers.entries()).sort(([left], [right]) => left.localeCompare(right))
  ]);
}

function jsonHeaders(headersInit: HeadersInit | undefined) {
  const headers = new Headers(headersInit);
  if (!headers.has('Content-Type')) headers.set('Content-Type', 'application/json');
  return headers;
}

export function postJSON<T>(path: string, body: unknown, options?: RequestOptions) {
  return api<T>(path, { ...options, method: 'POST', headers: jsonHeaders(options?.headers), body: JSON.stringify(body) });
}

export function patchJSON<T>(path: string, body: unknown, options?: RequestOptions) {
  return api<T>(path, { ...options, method: 'PATCH', headers: jsonHeaders(options?.headers), body: JSON.stringify(body) });
}

export function putJSON<T>(path: string, body: unknown, options?: RequestOptions) {
  return api<T>(path, { ...options, method: 'PUT', headers: jsonHeaders(options?.headers), body: JSON.stringify(body) });
}
