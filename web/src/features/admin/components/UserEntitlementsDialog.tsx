import { useId, useMemo, useState } from 'react';
import { useMutation, useQuery, useQueryClient } from '@tanstack/react-query';
import { AlertTriangle, Award, RefreshCw, RotateCcw, X } from 'lucide-react';
import { toast } from 'sonner';
import {
  ApiError,
  api,
  postJSON,
  type AdminCandidatePlanBenefitDTO,
  type AdminManualGrantInput,
  type AdminManualGrantPreviewDTO,
  type AdminManualGrantPreviewInput,
  type AdminManualGrantResultDTO,
  type AdminRevokeManualGrantInput,
  type AdminRevokeManualGrantResultDTO,
  type AdminRevokePreviewDTO,
  type AdminUserEntitlementGrantDTO,
  type AdminUserEntitlementsDTO,
  type User
} from '../../../api';
import {
  DateTimePicker,
  DialogShell,
  IconButton,
  SegmentedTabs,
  SelectDropdown
} from '../../../components/shared';
import { Button, Input } from '../../../components/ui';
import { formatQuotaValue } from '../../../lib/pricingQuota';
import { queryKeys } from '../../../lib/queryKeys';
import { useText } from '../../../locales';
import { localInputToRFC3339 } from '../../../pages/userFormHelpers';
import { useAppStore } from '../../../store';
import { requestId } from '../../billing/contracts';
import { benefitLabel } from '../../billing/planBenefits';
import { isSiteRoot } from '../permissions';
import '../../../styles/users.css';

const VERSION_CONFLICT_CODE = 'VERSION_CONFLICT';

const CORE_QUOTA_SUMMARY_ORDER = [
  'api_call_daily',
  'api_call_monthly',
  'mailboxes_total',
  'domains',
  'share_links',
  'api_keys',
  'webhooks',
  'domain_mailbox_daily',
  'domain_mailbox_batch',
  'remote_connections',
  'mailbox_retention_days',
  'message_size_mb',
  'storage_bytes',
  'webhook_deliveries_daily',
  'domain_rps',
  'advanced_lease_total',
  'advanced_lease_daily',
  'advanced_lease_batch',
  'advanced_rps'
] as const;

export type UserEntitlementsDialogProps = {
  actor: User;
  target: User;
  onClose: () => void;
  onMutated?: () => void;
};

type FiniteInputMode = 'days' | 'expires_at';

function isConflictError(error: unknown): error is ApiError {
  return error instanceof ApiError && error.status === 409;
}

function isVersionConflictError(error: unknown): error is ApiError {
  return isConflictError(error) && error.code === VERSION_CONFLICT_CODE;
}

function formatDateTime(value: string | null | undefined, zh: boolean): string {
  if (!value) return '—';
  const parsed = new Date(value);
  if (Number.isNaN(parsed.getTime())) return value;
  return parsed.toLocaleString(zh ? 'zh-CN' : 'en-US');
}

function formatRemovedSeconds(seconds: number, zh: boolean): string {
  if (!Number.isFinite(seconds) || seconds <= 0) return zh ? '0 秒' : '0s';
  const days = Math.floor(seconds / 86400);
  const hours = Math.floor((seconds % 86400) / 3600);
  const minutes = Math.floor((seconds % 3600) / 60);
  const parts: string[] = [];
  if (days > 0) parts.push(zh ? `${days} 天` : `${days}d`);
  if (hours > 0) parts.push(zh ? `${hours} 小时` : `${hours}h`);
  if (minutes > 0 && days === 0) parts.push(zh ? `${minutes} 分钟` : `${minutes}m`);
  if (parts.length === 0) parts.push(zh ? `${seconds} 秒` : `${seconds}s`);
  return parts.join(' ');
}

function sourceKindLabel(kind: string, zh: boolean): string {
  switch (kind) {
    case 'order':
      return zh ? '订单购买' : 'Order';
    case 'cdk_redemption':
      return zh ? '兑换码' : 'Redeem code';
    case 'donation_draw':
      return zh ? '捐域中奖' : 'Donation draw';
    case 'root_assignment':
      return zh ? 'Root 人工' : 'Root manual';
    default:
      return kind;
  }
}

function grantStateMeta(state: string, zh: boolean): { label: string; className: string } {
  switch (state) {
    case 'running':
      return { label: zh ? '生效中' : 'Running', className: 'status-pill status-ok' };
    case 'active_base':
      return { label: zh ? '永久底座' : 'Active base', className: 'status-pill status-ok' };
    case 'queued':
      return { label: zh ? '排队中' : 'Queued', className: 'status-pill status-warn' };
    case 'elapsed':
      return { label: zh ? '已结束' : 'Elapsed', className: 'status-pill' };
    case 'cancelled':
      return { label: zh ? '已撤销' : 'Cancelled', className: 'status-pill status-bad' };
    case 'truncated':
      return { label: zh ? '已截断' : 'Truncated', className: 'status-pill status-warn' };
    case 'noop':
      return { label: zh ? '未生效' : 'No-op', className: 'status-pill' };
    default:
      return { label: state, className: 'status-pill' };
  }
}

function actionOrEffectLabel(value: string, zh: boolean): string {
  switch (value) {
    case 'scheduled':
      return zh ? '按队列排期生效' : 'Scheduled';
    case 'permanent_base':
      return zh ? '写入永久底座' : 'Permanent base';
    case 'noop_covered_by_permanent':
      return zh ? '已有同版本永久底座（不额外排期）' : 'Covered by permanent base (no-op)';
    case 'truncated':
      return zh ? '截断当前段' : 'Truncated';
    case 'cancelled':
      return zh ? '整段取消' : 'Cancelled';
    case 'shifted':
      return zh ? '后续段前移' : 'Shifted earlier';
    case 'base_removed':
      return zh ? '移除永久底座' : 'Base removed';
    default:
      return value;
  }
}

function durationPolicyLabel(value: string, zh: boolean): string {
  switch (value) {
    case 'calendar_days':
      return zh ? '自然日历天' : 'Calendar days';
    case 'absolute_seconds':
      return zh ? '指定截止时间（按秒）' : 'Absolute seconds';
    case 'permanent':
      return zh ? '永久底座' : 'Permanent';
    default:
      return value;
  }
}

type ParsedQuotaSummary = {
  valid: boolean;
  items: Array<{ key: string; label: string; value: string }>;
};

function parseCandidateQuotaSummary(
  quotaJson: string,
  text: ReturnType<typeof useText>,
  zh: boolean
): ParsedQuotaSummary {
  try {
    const parsed = JSON.parse(quotaJson) as unknown;
    if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) {
      return { valid: false, items: [] };
    }
    const record = parsed as Record<string, unknown>;
    const lang = zh ? 'zh-CN' : 'en-US';
    const seen = new Set<string>();
    const orderedKeys: string[] = [];
    for (const key of CORE_QUOTA_SUMMARY_ORDER) {
      if (Object.prototype.hasOwnProperty.call(record, key)) {
        orderedKeys.push(key);
        seen.add(key);
      }
    }
    for (const key of Object.keys(record).sort()) {
      if (!seen.has(key)) orderedKeys.push(key);
    }
    const items: Array<{ key: string; label: string; value: string }> = [];
    for (const key of orderedKeys) {
      const rawValue = record[key];
      if (typeof rawValue !== 'number' || !Number.isFinite(rawValue)) continue;
      items.push({
        key,
        label: benefitLabel(key, text, !zh),
        value: formatQuotaValue(rawValue, lang) ?? (zh ? '不限' : 'Unlimited')
      });
    }
    return { valid: true, items };
  } catch {
    return { valid: false, items: [] };
  }
}

function formatDiscountBps(bps: number, zh: boolean): string {
  if (!Number.isFinite(bps) || bps <= 0) return zh ? '无折扣 (0%)' : 'None (0%)';
  return `${(bps / 100).toFixed(bps % 100 === 0 ? 0 : 2)}%`;
}

export function UserEntitlementsDialog(props: UserEntitlementsDialogProps) {
  if (!isSiteRoot(props.actor) || props.target.is_root || props.target.id === props.actor.id) {
    return null;
  }
  return <UserEntitlementsDialogBody key={`${props.actor.id}-${props.target.id}`} {...props} />;
}

function UserEntitlementsDialogBody({
  target,
  onClose,
  onMutated
}: UserEntitlementsDialogProps) {
  const text = useText();
  const zh = useAppStore((state) => state.language) === 'zh-CN';
  const queryClient = useQueryClient();
  const titleId = useId();
  const descId = useId();

  // 人工授予表单与预览确认态
  const [selectedPlanId, setSelectedPlanId] = useState('');
  const [termKind, setTermKind] = useState<'finite' | 'permanent'>('finite');
  const [finiteMode, setFiniteMode] = useState<FiniteInputMode>('days');
  const [durationDays, setDurationDays] = useState('30');
  const [expiresAt, setExpiresAt] = useState('');
  const [grantReason, setGrantReason] = useState('');
  const [grantPreview, setGrantPreview] = useState<AdminManualGrantPreviewDTO | null>(null);
  const [grantPreviewDraft, setGrantPreviewDraft] = useState<AdminManualGrantPreviewInput | null>(null);
  const [grantRequestId, setGrantRequestId] = useState<string | null>(null);
  const [grantNotice, setGrantNotice] = useState<string | null>(null);

  // 撤销预览与确认态
  const [revokeTarget, setRevokeTarget] = useState<AdminUserEntitlementGrantDTO | null>(null);
  const [revokePreview, setRevokePreview] = useState<AdminRevokePreviewDTO | null>(null);
  const [revokeRequestId, setRevokeRequestId] = useState<string | null>(null);
  const [revokeReason, setRevokeReason] = useState('');
  const [revokeNotice, setRevokeNotice] = useState<string | null>(null);

  const entitlementsQuery = useQuery({
    queryKey: queryKeys.admin.userEntitlements(target.id),
    queryFn: () => api<AdminUserEntitlementsDTO>(`/api/admin/users/${target.id}/entitlements`),
    retry: false
  });

  const data = entitlementsQuery.data;
  const candidatePlans = useMemo(() => data?.candidate_plans ?? [], [data?.candidate_plans]);
  const selectedCandidate: AdminCandidatePlanBenefitDTO | null = useMemo(
    () => candidatePlans.find((item) => String(item.plan_id) === selectedPlanId) ?? null,
    [candidatePlans, selectedPlanId]
  );
  const candidateQuotaSummary = useMemo(
    () =>
      selectedCandidate
        ? parseCandidateQuotaSummary(selectedCandidate.quota_json, text, zh)
        : null,
    [selectedCandidate, text, zh]
  );

  const clearGrantPreview = () => {
    setGrantPreview(null);
    setGrantPreviewDraft(null);
    setGrantRequestId(null);
    setGrantNotice(null);
  };

  const clearRevokeState = () => {
    setRevokeTarget(null);
    setRevokePreview(null);
    setRevokeRequestId(null);
    setRevokeReason('');
    setRevokeNotice(null);
  };

  const previewGrantMutation = useMutation({
    mutationFn: (input: AdminManualGrantPreviewInput) =>
      postJSON<AdminManualGrantPreviewDTO>(`/api/admin/users/${target.id}/manual-grants/preview`, input),
    retry: false,
    onSuccess: (preview, variables) => {
      setGrantPreview(preview);
      setGrantPreviewDraft(variables);
      setGrantRequestId(requestId());
      setGrantNotice(null);
    },
    onError: (error) => {
      setGrantPreview(null);
      setGrantPreviewDraft(null);
      setGrantRequestId(null);
      if (isVersionConflictError(error)) {
        setGrantNotice(
          zh
            ? '候选套餐权益版本已更新（版本冲突），已重新拉取最新候选版本，请核对后重新预览。'
            : 'Candidate benefit version changed (version conflict). Latest candidate versions were reloaded; please review and preview again.'
        );
        void entitlementsQuery.refetch();
        void queryClient.invalidateQueries({ queryKey: queryKeys.admin.userEntitlements(target.id) });
        return;
      }
      setGrantNotice(
        error instanceof Error && error.message
          ? error.message
          : zh
            ? '预览人工授予失败，请检查参数后重试。'
            : 'Failed to preview manual grant. Check the inputs and retry.'
      );
    }
  });

  const confirmGrantMutation = useMutation({
    mutationFn: (input: AdminManualGrantInput) =>
      postJSON<AdminManualGrantResultDTO>(`/api/admin/users/${target.id}/manual-grants`, input),
    retry: false,
    onSuccess: (result) => {
      queryClient.setQueryData(queryKeys.admin.userEntitlements(target.id), result.entitlements);
      setGrantPreview(null);
      setGrantPreviewDraft(null);
      setGrantRequestId(null);
      setGrantReason('');
      setGrantNotice(null);
      void queryClient.invalidateQueries({ queryKey: ['users'] });
      onMutated?.();
      toast.success(zh ? '人工会员授予已生效' : 'Manual membership grant applied');
    },
    onError: (error) => {
      if (isVersionConflictError(error)) {
        setGrantPreview(null);
        setGrantPreviewDraft(null);
        setGrantRequestId(null);
        setGrantNotice(
          zh
            ? '候选套餐权益版本已更新（版本冲突），已刷新最新候选权益版本，请重新确认并预览后再提交。'
            : 'Candidate benefit version changed (version conflict). Latest versions reloaded; please re-confirm and preview before submitting.'
        );
        void entitlementsQuery.refetch();
        void queryClient.invalidateQueries({ queryKey: queryKeys.admin.userEntitlements(target.id) });
        return;
      }
      if (isConflictError(error)) {
        setGrantPreview(null);
        setGrantPreviewDraft(null);
        setGrantRequestId(null);
        setGrantNotice(
          zh
            ? `授予请求发生状态或幂等冲突（${error.message}），已刷新最新会员权益记录，请核对后重新预览。`
            : `Grant conflicted (${error.message}). Latest entitlements were reloaded; please review and preview again.`
        );
        void entitlementsQuery.refetch();
        return;
      }
      // 网络或 5xx 等不确定失败保留当前预览与 grantRequestId，允许未改参数时幂等重放。
      setGrantNotice(
        error instanceof Error && error.message
          ? error.message
          : zh
            ? '人工授予失败，请核对最新状态后重试。'
            : 'Manual grant failed. Review the latest state and retry.'
      );
    }
  });

  const previewRevokeMutation = useMutation({
    mutationFn: (grant: AdminUserEntitlementGrantDTO) =>
      postJSON<AdminRevokePreviewDTO>(`/api/admin/users/${target.id}/manual-grants/${grant.id}/revoke-preview`, {}),
    retry: false,
    onSuccess: (preview) => {
      setRevokePreview(preview);
      setRevokeRequestId((current) => current ?? requestId());
      setRevokeNotice(null);
    },
    onError: (error) => {
      setRevokePreview(null);
      if (isConflictError(error)) {
        setRevokeRequestId(requestId());
        setRevokeNotice(
          error.code === VERSION_CONFLICT_CODE
            ? zh
              ? '账号会员权益已变更（版本冲突），已刷新最新记录，请重新核对。'
              : 'Entitlements changed (version conflict). Latest grants reloaded; please review again.'
            : zh
              ? `该授予状态已变更或存在冲突（${error.message}），已刷新最新记录，请核对后再操作。`
              : `Grant state changed or conflicted (${error.message}). Latest grants were reloaded; please review again.`
        );
        void entitlementsQuery.refetch();
        return;
      }
      setRevokeNotice(
        error instanceof Error && error.message
          ? error.message
          : zh
            ? '撤销预览失败，请稍后重试。'
            : 'Failed to preview revocation. Please retry.'
      );
    }
  });

  const confirmRevokeMutation = useMutation({
    mutationFn: ({ grantId, body }: { grantId: number; body: AdminRevokeManualGrantInput }) =>
      postJSON<AdminRevokeManualGrantResultDTO>(`/api/admin/users/${target.id}/manual-grants/${grantId}/revoke`, body),
    retry: false,
    onSuccess: (result) => {
      queryClient.setQueryData(queryKeys.admin.userEntitlements(target.id), result.entitlements);
      clearRevokeState();
      void queryClient.invalidateQueries({ queryKey: ['users'] });
      onMutated?.();
      toast.success(zh ? '已撤销人工会员授予' : 'Manual membership grant revoked');
    },
    onError: (error) => {
      if (isConflictError(error)) {
        setRevokePreview(null);
        setRevokeRequestId(requestId());
        setRevokeNotice(
          error.code === VERSION_CONFLICT_CODE
            ? zh
              ? '账号会员权益已变更（版本冲突），已刷新最新记录，请重新预览撤销影响。'
              : 'Entitlements changed (version conflict). Latest grants reloaded; please preview again.'
            : zh
              ? `撤销请求发生状态或幂等冲突（${error.message}），已清理过期预览并刷新最新记录，请核对后再操作。`
              : `Revocation conflicted (${error.message}). Stale preview cleared and latest grants reloaded; please review before retrying.`
        );
        void entitlementsQuery.refetch();
        return;
      }
      // 网络或 5xx 等不确定失败保留当前撤销预览与 revokeRequestId，未修改原因时直接重试可幂等重放。
      setRevokeNotice(
        error instanceof Error && error.message
          ? error.message
          : zh
            ? '撤销失败，请核对后重试。'
            : 'Revocation failed. Review and retry.'
      );
    }
  });

  const writeBusy = confirmGrantMutation.isPending || confirmRevokeMutation.isPending;
  const anyBusy = writeBusy || previewGrantMutation.isPending || previewRevokeMutation.isPending;

  const grantValidationError = useMemo(() => {
    if (!selectedCandidate) return zh ? '请先选择套餐' : 'Select a plan first';
    if (termKind === 'finite') {
      if (finiteMode === 'days') {
        const parsed = Number(durationDays);
        if (!Number.isInteger(parsed) || parsed < 1) {
          return zh ? '自然日历天须为大于 0 的整数' : 'Calendar days must be a positive whole number';
        }
      } else {
        const trimmed = expiresAt.trim();
        if (!trimmed || Number.isNaN(new Date(trimmed).getTime())) {
          return zh ? '请选择有效的截止时间' : 'Select a valid end time';
        }
      }
    }
    return '';
  }, [durationDays, expiresAt, finiteMode, selectedCandidate, termKind, zh]);

  const handlePreviewGrant = () => {
    if (anyBusy || !selectedCandidate || grantValidationError) return;
    const payload: AdminManualGrantPreviewInput = {
      plan_id: selectedCandidate.plan_id,
      expected_benefit_id: selectedCandidate.benefit_id,
      term_kind: termKind,
      ...(termKind === 'finite'
        ? finiteMode === 'days'
          ? { duration_days: Number(durationDays) }
          : { expires_at: localInputToRFC3339(expiresAt) }
        : {})
    };
    setGrantNotice(null);
    previewGrantMutation.mutate(payload);
  };

  const handleConfirmGrant = () => {
    if (anyBusy || !grantPreview || !grantPreviewDraft || !grantRequestId) return;
    // 防止候选版本已刷新变化后仍用过期预览提交
    if (selectedCandidate && selectedCandidate.benefit_id !== grantPreview.benefit_id) {
      clearGrantPreview();
      setGrantNotice(
        zh
          ? '候选权益版本已更新，请重新预览确认。'
          : 'Candidate benefit version changed; please preview again.'
      );
      return;
    }
    const body: AdminManualGrantInput = {
      ...grantPreviewDraft,
      request_id: grantRequestId,
      ...(grantReason.trim() ? { reason: grantReason.trim() } : {})
    };
    confirmGrantMutation.mutate(body);
  };

  const handleStartRevoke = (grant: AdminUserEntitlementGrantDTO) => {
    if (anyBusy || !grant.can_revoke || grant.source_kind !== 'root_assignment') return;
    setRevokeTarget(grant);
    setRevokePreview(null);
    setRevokeRequestId(requestId());
    setRevokeReason('');
    setRevokeNotice(null);
    previewRevokeMutation.mutate(grant);
  };

  const handleConfirmRevoke = () => {
    if (anyBusy || !revokeTarget || !revokePreview || !revokeRequestId) return;
    const trimmedReason = revokeReason.trim();
    if (!trimmedReason) return;
    confirmRevokeMutation.mutate({
      grantId: revokeTarget.id,
      body: {
        request_id: revokeRequestId,
        reason: trimmedReason
      }
    });
  };

  const projection = data?.projection;
  const activePlanHeading = projection?.plan_id
    ? `${projection.plan_name || projection.plan_code || `#${projection.plan_id}`}${projection.benefit_version_no ? ` · V${projection.benefit_version_no}` : ''}`
    : text.users.planFreeBadge;

  return (
    <DialogShell
      className="modal-panel user-entitlements-modal"
      titleId={titleId}
      descriptionId={descId}
      closeOnBackdrop={!writeBusy}
      closeOnEscape={!writeBusy}
      onClose={() => { if (!writeBusy) onClose(); }}
    >
      <div className="modal-header">
        <div>
          <h2 id={titleId} className="inline-flex items-center gap-1.5">
            <Award size={16} aria-hidden="true" />
            {zh ? '会员权益管理' : 'Membership entitlements'}
          </h2>
          <p id={descId} className="break-all font-mono text-xs">{target.email}</p>
        </div>
        <div className="flex items-center gap-1">
          <IconButton
            title={text.common.refresh}
            ariaLabel={text.common.refresh}
            disabled={anyBusy || entitlementsQuery.isFetching}
            onClick={() => { void entitlementsQuery.refetch(); }}
          >
            <RefreshCw size={14} />
          </IconButton>
          <IconButton
            className="modal-close-btn"
            title={text.common.close}
            disabled={writeBusy}
            onClick={onClose}
          >
            <X size={16} />
          </IconButton>
        </div>
      </div>

      <div className="user-entitlements-body">
        {entitlementsQuery.isLoading ? (
          <p role="status" className="user-form-note m-0">{text.common.loading}</p>
        ) : entitlementsQuery.isError || !data ? (
          <div role="alert" className="field-error flex flex-wrap items-center justify-between gap-2">
            <span>
              {entitlementsQuery.error instanceof Error && entitlementsQuery.error.message
                ? entitlementsQuery.error.message
                : zh
                  ? '无法读取该账号的会员权益投影。'
                  : 'Could not load membership entitlements for this user.'}
            </span>
            <Button
              type="button"
              size="sm"
              variant="secondary"
              disabled={entitlementsQuery.isFetching}
              onClick={() => { void entitlementsQuery.refetch(); }}
            >
              {text.common.retry}
            </Button>
          </div>
        ) : (
          <>
            {/* 顶部当前有效权益投影 */}
            <section className="user-entitlements-projection" aria-label={zh ? '当前有效权益投影' : 'Current effective projection'}>
              <div className="user-entitlements-projection-head">
                <div className="flex flex-wrap items-center gap-2">
                  <strong>{activePlanHeading}</strong>
                  {projection?.benefit_id != null && (
                    <span className="badge">#{projection.benefit_id}</span>
                  )}
                  {projection && projection.effective_tier > 0 && (
                    <span className="status-pill status-ok">Tier {projection.effective_tier}</span>
                  )}
                  <span className={`status-pill ${projection?.has_permanent_base ? 'status-ok' : ''}`}>
                    {projection?.has_permanent_base
                      ? (zh ? '有永久底座' : 'Permanent base')
                      : (zh ? '无永久底座' : 'No permanent base')}
                  </span>
                </div>
                <span className="text-xs text-[var(--muted)] tabular-nums">
                  Rev {data.entitlement_rev}
                </span>
              </div>
              <div className="user-entitlements-meta-grid">
                <div className="user-entitlements-meta-item">
                  <span>{zh ? '当前段截止' : 'Current segment end'}</span>
                  <strong>{formatDateTime(projection?.segment_end, zh)}</strong>
                </div>
                <div className="user-entitlements-meta-item">
                  <span>{zh ? '队列总截止' : 'Timed queue end'}</span>
                  <strong>{formatDateTime(projection?.timed_queue_end, zh)}</strong>
                </div>
                <div className="user-entitlements-meta-item">
                  <span>{zh ? '下次变动时间' : 'Next change'}</span>
                  <strong>{formatDateTime(projection?.next_change_at, zh)}</strong>
                </div>
                <div className="user-entitlements-meta-item">
                  <span>{zh ? '旧每日上限 (daily_limit)' : 'Legacy daily_limit'}</span>
                  <strong>{data.daily_limit}</strong>
                </div>
              </div>
            </section>

            {/* 独立来源授予记录列表 */}
            <section className="user-entitlements-section" aria-label={zh ? '独立授予记录' : 'Entitlement grants'}>
              <div className="user-entitlements-section-head">
                <h3>{zh ? '独立来源授予记录' : 'Grants by source'}</h3>
                <span className="text-xs text-[var(--muted)] tabular-nums">
                  {data.grants.length} {zh ? '条' : 'records'}
                </span>
              </div>

              {data.grants.length === 0 ? (
                <p className="user-form-note m-0">
                  {zh ? '该账号暂无独立来源的会员授予记录。' : 'No membership grant records yet.'}
                </p>
              ) : (
                <div className="user-entitlements-grants">
                  {data.grants.map((grant) => {
                    const stateMeta = grantStateMeta(grant.state, zh);
                    const canRevoke = grant.can_revoke === true && grant.source_kind === 'root_assignment';
                    const isRevokingThis = revokeTarget?.id === grant.id;
                    return (
                      <div
                        key={grant.id}
                        className="user-entitlements-grant-row"
                        data-grant-id={grant.id}
                        data-source-kind={grant.source_kind}
                      >
                        <div className="user-entitlements-grant-main">
                          <div className="user-entitlements-grant-top">
                            <strong>{grant.plan_name || grant.plan_code} · V{grant.benefit_version_no}</strong>
                            <span className="badge">{sourceKindLabel(grant.source_kind, zh)}</span>
                            <span className={stateMeta.className}>{stateMeta.label}</span>
                            <span className="text-xs text-[var(--muted)] tabular-nums">
                              #{grant.id} · {zh ? '权益' : 'Benefit'} #{grant.benefit_id}
                            </span>
                          </div>
                          <div className="user-entitlements-grant-meta">
                            <span>
                              {grant.term_kind === 'permanent'
                                ? (zh ? '永久底座' : 'Permanent base')
                                : `${formatDateTime(grant.start_at, zh)} ~ ${formatDateTime(grant.end_at, zh)}`}
                            </span>
                            <span>{durationPolicyLabel(grant.duration_policy, zh)}</span>
                            <span>{actionOrEffectLabel(grant.effect, zh)}</span>
                            {grant.source_id && (
                              <span>{zh ? '来源单号' : 'Source'} {grant.source_id}</span>
                            )}
                            {grant.revoked_at && (
                              <span>
                                {zh ? '已于 ' : 'Revoked '}
                                {formatDateTime(grant.revoked_at, zh)}
                                {grant.revoke_reason ? `（${grant.revoke_reason}）` : ''}
                              </span>
                            )}
                          </div>
                        </div>
                        {canRevoke && (
                          <Button
                            type="button"
                            size="sm"
                            variant="ghost"
                            disabled={anyBusy || isRevokingThis}
                            onClick={() => handleStartRevoke(grant)}
                          >
                            <RotateCcw size={13} aria-hidden="true" />
                            {zh ? '撤销' : 'Revoke'}
                          </Button>
                        )}
                      </div>
                    );
                  })}
                </div>
              )}

              {/* 撤销预览与二次确认区 */}
              {revokeTarget && (
                <div
                  className="user-entitlements-revoke-box"
                  role="region"
                  aria-label={zh ? '撤销人工授予确认' : 'Confirm manual grant revocation'}
                >
                  <div className="flex flex-wrap items-center justify-between gap-2">
                    <strong className="inline-flex items-center gap-1.5 text-sm">
                      <AlertTriangle size={14} aria-hidden="true" />
                      {zh
                        ? `撤销人工授予 #${revokeTarget.id}（${revokeTarget.plan_name || revokeTarget.plan_code} · V${revokeTarget.benefit_version_no}）`
                        : `Revoke manual grant #${revokeTarget.id} (${revokeTarget.plan_name || revokeTarget.plan_code} · V${revokeTarget.benefit_version_no})`}
                    </strong>
                  </div>

                  {previewRevokeMutation.isPending ? (
                    <p role="status" className="user-form-note m-0">
                      {zh ? '正在计算撤销影响...' : 'Calculating revocation impact...'}
                    </p>
                  ) : revokePreview ? (
                    <>
                      <div className="user-entitlements-meta-grid">
                        <div className="user-entitlements-meta-item">
                          <span>{zh ? '撤销动作' : 'Action'}</span>
                          <strong>{actionOrEffectLabel(revokePreview.action, zh)}</strong>
                        </div>
                        <div className="user-entitlements-meta-item">
                          <span>{zh ? '原起止时间' : 'Previous window'}</span>
                          <strong>
                            {formatDateTime(revokePreview.previous_start, zh)} ~ {revokePreview.previous_end ? formatDateTime(revokePreview.previous_end, zh) : (zh ? '永久' : 'Permanent')}
                          </strong>
                        </div>
                        {revokePreview.retained_until && (
                          <div className="user-entitlements-meta-item">
                            <span>{zh ? '截断保留至' : 'Retained until'}</span>
                            <strong>{formatDateTime(revokePreview.retained_until, zh)}</strong>
                          </div>
                        )}
                        <div className="user-entitlements-meta-item">
                          <span>{zh ? '移除时长' : 'Removed duration'}</span>
                          <strong>{formatRemovedSeconds(revokePreview.removed_duration_seconds, zh)}</strong>
                        </div>
                      </div>

                      <p className="user-form-note m-0">
                        {revokePreview.fallback_to_permanent_base
                          ? (zh
                              ? `撤销后将回落至永久底座${revokePreview.fallback_benefit_id != null ? `（权益 #${revokePreview.fallback_benefit_id}）` : ''}。`
                              : `Will fall back to permanent base${revokePreview.fallback_benefit_id != null ? ` (benefit #${revokePreview.fallback_benefit_id})` : ''}.`)
                          : (zh ? '撤销后无永久底座回落。' : 'No permanent base fallback after revocation.')}
                      </p>

                      {revokePreview.affected.length > 0 && (
                        <div className="user-entitlements-affected">
                          <span className="text-xs font-semibold text-[var(--muted)]">
                            {zh ? '受影响的关联权益段' : 'Affected segments'}
                          </span>
                          <ul>
                            {revokePreview.affected.map((seg) => (
                              <li key={`${seg.grant_id}-${seg.action}`}>
                                <span>
                                  #{seg.grant_id} · {actionOrEffectLabel(seg.action, zh)}
                                </span>
                                <span className="tabular-nums">
                                  {formatDateTime(seg.old_start, zh)} ~ {formatDateTime(seg.old_end, zh)}
                                  {' → '}
                                  {seg.new_start || seg.new_end
                                    ? `${formatDateTime(seg.new_start, zh)} ~ ${formatDateTime(seg.new_end, zh)}`
                                    : (zh ? '已移除' : 'Removed')}
                                </span>
                              </li>
                            ))}
                          </ul>
                        </div>
                      )}

                      <label className="user-form-field">
                        <span>{zh ? '撤销原因（必填）' : 'Revoke reason (required)'}</span>
                        <Input
                          value={revokeReason}
                          aria-label={zh ? '撤销原因' : 'Revoke reason'}
                          placeholder={zh ? '请填写撤销人工授予的原因' : 'Enter reason for revoking this manual grant'}
                          disabled={confirmRevokeMutation.isPending}
                          onChange={(event) => {
                            setRevokeReason(event.target.value);
                            // 修改原因会改变服务端指纹，必须立即轮换 request_id 防止重放冲突。
                            setRevokeRequestId(requestId());
                          }}
                        />
                      </label>
                    </>
                  ) : null}

                  {revokeNotice && (
                    <div role="alert" className="field-error">{revokeNotice}</div>
                  )}

                  <div className="modal-actions">
                    <Button
                      type="button"
                      size="sm"
                      variant="secondary"
                      disabled={confirmRevokeMutation.isPending}
                      onClick={clearRevokeState}
                    >
                      {zh ? '取消撤销' : 'Cancel revoke'}
                    </Button>
                    {revokePreview && (
                      <Button
                        type="button"
                        size="sm"
                        variant="danger"
                        loading={confirmRevokeMutation.isPending}
                        disabled={anyBusy || !revokeReason.trim()}
                        onClick={handleConfirmRevoke}
                      >
                        {zh ? '确认撤销' : 'Confirm revoke'}
                      </Button>
                    )}
                  </div>
                </div>
              )}
            </section>

            {/* 人工授予区块 */}
            <section className="user-entitlements-section" aria-label={zh ? '人工授予会员权益' : 'Manual membership grant'}>
              <div className="user-entitlements-section-head">
                <h3>{zh ? '人工授予' : 'Manual grant'}</h3>
              </div>

              <div className="user-form">
                <label className="user-form-field">
                  <span>{zh ? '目标套餐' : 'Target plan'}</span>
                  <SelectDropdown
                    className="form-select-dropdown"
                    value={selectedPlanId}
                    ariaLabel={zh ? '目标套餐' : 'Target plan'}
                    placeholder={zh ? '选择要授予的套餐' : 'Select a plan to grant'}
                    disabled={anyBusy}
                    onChange={(value) => {
                      setSelectedPlanId(value);
                      clearGrantPreview();
                    }}
                    options={candidatePlans.map((plan) => ({
                      value: String(plan.plan_id),
                      label: `${plan.name || plan.code} · V${plan.version_no}${plan.is_active ? '' : zh ? '（停售）' : ' (inactive)'}`
                    }))}
                  />
                </label>

                {selectedCandidate && (
                  <div className="user-entitlements-candidate-meta" data-candidate-benefit-id={selectedCandidate.benefit_id}>
                    <div className="user-entitlements-meta-grid">
                      <div className="user-entitlements-meta-item">
                        <span>{zh ? '候选权益版本' : 'Candidate benefit'}</span>
                        <strong>V{selectedCandidate.version_no} (#{selectedCandidate.benefit_id})</strong>
                      </div>
                      <div className="user-entitlements-meta-item">
                        <span>{zh ? '生效档位' : 'Effective tier'}</span>
                        <strong>Tier {selectedCandidate.effective_tier}</strong>
                      </div>
                      <div className="user-entitlements-meta-item">
                        <span>{zh ? '月免费建箱抵扣' : 'Monthly free credits'}</span>
                        <strong>{selectedCandidate.domain_free_monthly}</strong>
                      </div>
                      <div className="user-entitlements-meta-item">
                        <span>{zh ? '高级邮箱租金折扣' : 'Rental discount'}</span>
                        <strong>{formatDiscountBps(selectedCandidate.rental_discount_bps, zh)}</strong>
                      </div>
                    </div>
                    {candidateQuotaSummary && (
                      <div
                        className="mt-2.5 border-t border-[var(--border)] pt-2"
                        data-candidate-quota-summary
                      >
                        <span className="mb-1.5 block text-xs font-semibold text-[var(--muted)]">
                          {zh ? '核心配额摘要' : 'Core quota summary'}
                        </span>
                        {!candidateQuotaSummary.valid ? (
                          <p className="user-form-note m-0">
                            {zh ? '配额配置解析失败，无法预览配额明细。' : 'Unable to parse quota_json details.'}
                          </p>
                        ) : candidateQuotaSummary.items.length === 0 ? (
                          <p className="user-form-note m-0">
                            {zh ? '未配置单独配额限制（按默认/不限生效）。' : 'No specific quota limits configured.'}
                          </p>
                        ) : (
                          <div className="user-entitlements-meta-grid">
                            {candidateQuotaSummary.items.map((item) => (
                              <div key={item.key} className="user-entitlements-meta-item">
                                <span>{item.label}</span>
                                <strong>{item.value}</strong>
                              </div>
                            ))}
                          </div>
                        )}
                      </div>
                    )}
                  </div>
                )}

                <div className="user-form-field">
                  <span>{zh ? '授予期限类型' : 'Term type'}</span>
                  <SegmentedTabs
                    variant="solid"
                    size="sm"
                    fullWidth
                    value={termKind}
                    ariaLabel={zh ? '授予期限类型' : 'Term type'}
                    items={[
                      { value: 'finite', label: zh ? '有限时长' : 'Finite term' },
                      { value: 'permanent', label: zh ? '永久底座' : 'Permanent base' }
                    ]}
                    onValueChange={(value) => {
                      setTermKind(value as 'finite' | 'permanent');
                      clearGrantPreview();
                    }}
                  />
                </div>

                {termKind === 'finite' && (
                  <div className="user-limit-grid">
                    <div className="user-form-field">
                      <span>{zh ? '时长指定方式' : 'Duration mode'}</span>
                      <SegmentedTabs
                        variant="solid"
                        size="sm"
                        fullWidth
                        value={finiteMode}
                        ariaLabel={zh ? '时长指定方式' : 'Duration mode'}
                        items={[
                          { value: 'days', label: zh ? '自然日历天' : 'Calendar days' },
                          { value: 'expires_at', label: zh ? '指定截止时间' : 'Fixed end time' }
                        ]}
                        onValueChange={(value) => {
                          setFiniteMode(value as FiniteInputMode);
                          clearGrantPreview();
                        }}
                      />
                    </div>
                    {finiteMode === 'days' ? (
                      <label className="user-form-field">
                        <span>{zh ? '授予天数' : 'Duration days'}</span>
                        <Input
                          type="number"
                          min="1"
                          step="1"
                          aria-label={zh ? '授予天数' : 'Duration days'}
                          value={durationDays}
                          disabled={anyBusy}
                          onChange={(event) => {
                            setDurationDays(event.target.value);
                            clearGrantPreview();
                          }}
                        />
                      </label>
                    ) : (
                      <label className="user-form-field">
                        <span>{zh ? '截止时间' : 'End time'}</span>
                        <DateTimePicker
                          value={expiresAt}
                          ariaLabel={zh ? '截止时间' : 'End time'}
                          disabled={anyBusy}
                          onChange={(value) => {
                            setExpiresAt(value);
                            clearGrantPreview();
                          }}
                        />
                      </label>
                    )}
                  </div>
                )}

                <label className="user-form-field">
                  <span>{zh ? '授予备注（可选）' : 'Grant reason (optional)'}</span>
                  <Input
                    value={grantReason}
                    aria-label={zh ? '授予备注' : 'Grant reason'}
                    placeholder={zh ? '记录本次人工授予说明（可选）' : 'Optional note for audit trail'}
                    disabled={anyBusy}
                    onChange={(event) => {
                      setGrantReason(event.target.value);
                      // 备注进入服务端幂等指纹：预览后修改备注必须立即轮换 request_id，避免重放冲突。
                      if (grantPreview) {
                        setGrantRequestId(requestId());
                      }
                    }}
                  />
                </label>

                {grantNotice && (
                  <div role="alert" className="field-error">{grantNotice}</div>
                )}

                {grantPreview ? (
                  <div
                    className="user-entitlements-preview-box"
                    role="region"
                    aria-label={zh ? '人工授予预览结果' : 'Manual grant preview'}
                  >
                    <div className="user-entitlements-meta-grid">
                      <div className="user-entitlements-meta-item">
                        <span>{zh ? '锁定权益版本' : 'Locked benefit'}</span>
                        <strong>V{grantPreview.version_no} (#{grantPreview.benefit_id})</strong>
                      </div>
                      <div className="user-entitlements-meta-item">
                        <span>{zh ? '生效方式' : 'Effect'}</span>
                        <strong>{actionOrEffectLabel(grantPreview.effect, zh)}</strong>
                      </div>
                      <div className="user-entitlements-meta-item">
                        <span>{zh ? '期限策略' : 'Duration policy'}</span>
                        <strong>{durationPolicyLabel(grantPreview.duration_policy, zh)}</strong>
                      </div>
                      <div className="user-entitlements-meta-item">
                        <span>{zh ? '预计起止' : 'Planned window'}</span>
                        <strong>
                          {grantPreview.term_kind === 'permanent'
                            ? (zh ? '永久底座' : 'Permanent base')
                            : `${formatDateTime(grantPreview.planned_start, zh)} ~ ${formatDateTime(grantPreview.planned_end, zh)}`}
                        </strong>
                      </div>
                      <div className="user-entitlements-meta-item">
                        <span>{zh ? '旧每日上限变更' : 'Legacy daily_limit'}</span>
                        <strong>
                          {grantPreview.will_clear_daily_limit
                            ? (zh ? `将清零（当前 ${grantPreview.current_daily_limit}）` : `Will clear (current ${grantPreview.current_daily_limit})`)
                            : (zh ? `保持不变（${grantPreview.current_daily_limit}）` : `Unchanged (${grantPreview.current_daily_limit})`)}
                        </strong>
                      </div>
                    </div>

                    {grantPreview.will_clear_daily_limit && (
                      <p role="note" className="user-entitlements-warning-note m-0">
                        <AlertTriangle size={14} aria-hidden="true" />
                        <span>
                          {zh
                            ? `确认授予后将清零该账号当前正数旧每日上限（${grantPreview.current_daily_limit}），改由会员配额基线生效。`
                            : `Confirming will clear this user's positive legacy daily_limit (${grantPreview.current_daily_limit}) so plan quotas govern.`}
                        </span>
                      </p>
                    )}

                    <div className="modal-actions">
                      <Button
                        type="button"
                        size="sm"
                        variant="secondary"
                        disabled={confirmGrantMutation.isPending}
                        onClick={clearGrantPreview}
                      >
                        {zh ? '取消授予' : 'Cancel grant'}
                      </Button>
                      <Button
                        type="button"
                        size="sm"
                        variant="primary"
                        loading={confirmGrantMutation.isPending}
                        disabled={anyBusy}
                        onClick={handleConfirmGrant}
                      >
                        {zh ? '确认授予' : 'Confirm grant'}
                      </Button>
                    </div>
                  </div>
                ) : (
                  <div className="modal-actions">
                    <Button
                      type="button"
                      variant="secondary"
                      disabled={anyBusy}
                      onClick={onClose}
                    >
                      {text.common.close}
                    </Button>
                    <Button
                      type="button"
                      variant="primary"
                      loading={previewGrantMutation.isPending}
                      disabled={anyBusy || Boolean(grantValidationError)}
                      onClick={handlePreviewGrant}
                    >
                      {zh ? '预览授予' : 'Preview grant'}
                    </Button>
                  </div>
                )}
              </div>
            </section>
          </>
        )}
      </div>
    </DialogShell>
  );
}
