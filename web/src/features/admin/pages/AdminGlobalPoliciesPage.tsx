import { useCallback, useId, useMemo, useRef } from 'react';
import { useQuery, useQueryClient } from '@tanstack/react-query';
import { AlertTriangle, RefreshCw } from 'lucide-react';
import { toast } from 'sonner';
import { ApiError, api, patchJSON } from '../../../api';
import { InfoTip, SettingsSaveBar } from '../../../components/shared';
import { Button, Input, Switch } from '../../../components/ui';
import { useSettingsDraft, type SettingsConflictDiff } from '../../../hooks';
import {
  isVersionConflictError,
  VERSION_CONFLICT_CODE,
  type InternalApiSchema,
} from '../../../lib/openapiClient';
import { queryKeys } from '../../../lib/queryKeys';
import { useText } from '../../../locales';
import { useAppStore } from '../../../store';
import { AdminPageFrame } from '../components/AdminPageFrame';
import { SiteTimezoneReadonlyCard } from '../components/SiteTimezoneReadonlyCard';
import '../../../styles/automation.css';
import '../../../styles/admin.css';
import '../../../styles/admin-rewards.css';

export type AdminQuotaSettings = InternalApiSchema<'AdminQuotaSettings'>;
type AdminQuotaSettingsPatchRequest = InternalApiSchema<'AdminQuotaSettingsPatchRequest'>;

type GlobalPoliciesDraft = {
  version: number;
  public_domain_mailbox_limit: string;
  require_public_domain_for_quota: boolean;
  enable_user_onboarding: boolean;
  storage_warn_percent: string;
  storage_warn_message: string;
  export_retention_hours: string;
  updated_at?: string;
};

type PolicyFieldKey =
  | 'public_domain_mailbox_limit'
  | 'require_public_domain_for_quota'
  | 'enable_user_onboarding'
  | 'storage_warn_percent'
  | 'storage_warn_message'
  | 'export_retention_hours';

function isNonNegativeIntString(raw: string): boolean {
  const trimmed = raw.trim();
  return /^\d+$/.test(trimmed) && Number.isSafeInteger(Number(trimmed));
}

function toGlobalPoliciesDraft(data: AdminQuotaSettings): GlobalPoliciesDraft {
  const retention =
    typeof data.export_retention_hours === 'number' &&
    data.export_retention_hours >= 1 &&
    data.export_retention_hours <= 168
      ? data.export_retention_hours
      : 24;
  return {
    version: typeof data.version === 'number' && data.version > 0 ? data.version : 1,
    public_domain_mailbox_limit: String(data.public_domain_mailbox_limit ?? 0),
    require_public_domain_for_quota: Boolean(data.require_public_domain_for_quota),
    enable_user_onboarding: Boolean(data.enable_user_onboarding),
    storage_warn_percent: String(data.storage_warn_percent ?? 0),
    storage_warn_message: data.storage_warn_message ?? '',
    export_retention_hours: String(retention),
    updated_at: data.updated_at,
  };
}

function normalizePoliciesDraft(draft: GlobalPoliciesDraft) {
  const normInt = (raw: string) =>
    isNonNegativeIntString(raw) ? Number(raw.trim()) : `invalid:${raw.trim()}`;
  return {
    public_domain_mailbox_limit: normInt(draft.public_domain_mailbox_limit),
    require_public_domain_for_quota: Boolean(draft.require_public_domain_for_quota),
    enable_user_onboarding: Boolean(draft.enable_user_onboarding),
    storage_warn_percent: normInt(draft.storage_warn_percent),
    storage_warn_message: draft.storage_warn_message.trim(),
    export_retention_hours: normInt(draft.export_retention_hours),
  };
}

function validatePoliciesDraft(
  draft: GlobalPoliciesDraft,
  isZh: boolean,
  invalidQuotaMsg: string
): Record<string, string> {
  const errors: Record<string, string> = {};
  if (!isNonNegativeIntString(draft.public_domain_mailbox_limit)) {
    errors.public_domain_mailbox_limit = invalidQuotaMsg;
  }
  if (
    !isNonNegativeIntString(draft.storage_warn_percent) ||
    Number(draft.storage_warn_percent.trim()) > 100
  ) {
    errors.storage_warn_percent = isZh
      ? '存储告警阈值须为 0 到 100 的整数。'
      : 'Enter a whole number from 0 to 100 for the storage alert.';
  }
  const retentionRaw = draft.export_retention_hours.trim();
  const retentionNum = isNonNegativeIntString(retentionRaw) ? Number(retentionRaw) : Number.NaN;
  if (!Number.isInteger(retentionNum) || retentionNum < 1 || retentionNum > 168) {
    errors.export_retention_hours = isZh
      ? '后台导出成品保留时间须为 1 到 168 之间的整数小时。'
      : 'Export retention hours must be a whole number between 1 and 168.';
  }
  return errors;
}

function formatPolicyFieldLabel(field: string, isZh: boolean): string {
  const labels: Record<PolicyFieldKey, [string, string]> = {
    public_domain_mailbox_limit: ['公开域名邮箱上限', 'Public domain mailbox cap'],
    require_public_domain_for_quota: ['上传公开域名后才有额度', 'Require public domain for quota'],
    enable_user_onboarding: ['开启用户新手引导', 'Enable user onboarding'],
    storage_warn_percent: ['存储告警阈值（%）', 'Storage alert (%)'],
    storage_warn_message: ['存储告警文案', 'Storage alert message'],
    export_retention_hours: ['后台导出成品保留时间（小时）', 'Export artifact retention (hours)'],
  };
  const found = labels[field as PolicyFieldKey];
  return found ? (isZh ? found[0] : found[1]) : field;
}

function formatPolicyFieldValue(field: string, value: unknown, isZh: boolean): string {
  if (typeof value === 'boolean') {
    return value ? (isZh ? '开启' : 'Enabled') : (isZh ? '关闭' : 'Disabled');
  }
  if (field === 'export_retention_hours' && value !== undefined && value !== '') {
    return isZh ? `${String(value)} 小时` : `${String(value)} h`;
  }
  if (field === 'storage_warn_percent' && value !== undefined && value !== '') {
    return `${String(value)}%`;
  }
  if (value === undefined || value === null || value === '') return '—';
  return String(value);
}

function computePoliciesConflictDiffs(
  latest: GlobalPoliciesDraft,
  draft: GlobalPoliciesDraft
): SettingsConflictDiff[] {
  const normLatest = normalizePoliciesDraft(latest);
  const normDraft = normalizePoliciesDraft(draft);
  const fields: PolicyFieldKey[] = [
    'public_domain_mailbox_limit',
    'require_public_domain_for_quota',
    'enable_user_onboarding',
    'storage_warn_percent',
    'storage_warn_message',
    'export_retention_hours',
  ];
  const diffs: SettingsConflictDiff[] = [];
  for (const field of fields) {
    if (normLatest[field] !== normDraft[field]) {
      diffs.push({
        field,
        latestValue: latest[field],
        draftValue: draft[field],
      });
    }
  }
  return diffs;
}

export function AdminGlobalPoliciesPage() {
  const text = useText();
  const isZh = useAppStore((state) => state.language) === 'zh-CN';
  const queryClient = useQueryClient();
  const conflictPanelRef = useRef<HTMLDivElement | null>(null);
  const publicDomainLimitId = useId();
  const requirePublicDomainId = useId();
  const enableOnboardingId = useId();
  const storageWarnPercentId = useId();
  const storageWarnMessageId = useId();
  const exportRetentionId = useId();

  const quotaQuery = useQuery({
    queryKey: queryKeys.admin.quotaSettings,
    queryFn: ({ signal }) => api<AdminQuotaSettings>('/api/admin/quota-settings', { signal }),
    retry: false,
    refetchOnMount: 'always',
  });

  const baseline = useMemo<GlobalPoliciesDraft | null>(
    () => (quotaQuery.data ? toGlobalPoliciesDraft(quotaQuery.data) : null),
    [quotaQuery.data]
  );

  const validateDraft = useCallback(
    (draft: GlobalPoliciesDraft) =>
      validatePoliciesDraft(draft, isZh, text.admin.quotaSettings.invalid),
    [isZh, text.admin.quotaSettings.invalid]
  );

  const activeBaselineRef = useRef<GlobalPoliciesDraft | null>(null);
  const latestServerRef = useRef<AdminQuotaSettings | null>(null);
  latestServerRef.current = quotaQuery.data ?? null;

  const settingsDraft = useSettingsDraft<GlobalPoliciesDraft>({
    baseline,
    normalize: normalizePoliciesDraft,
    validate: validateDraft,
    computeConflictDiffs: computePoliciesConflictDiffs,
    unsavedMessage: isZh
      ? '全局策略有未保存更改，确定离开吗？'
      : 'Discard unsaved global policy changes?',
    onSave: async ({ draft, expectedVersion }) => {
      const currentBase = activeBaselineRef.current;
      // 严禁夹带 business_timezone / calendar_* 只读字段。
      const payload: AdminQuotaSettingsPatchRequest = {
        expected_version: expectedVersion,
      };
      const nextPublicLimit = Number(draft.public_domain_mailbox_limit.trim());
      const nextWarnPercent = Number(draft.storage_warn_percent.trim());
      const nextWarnMessage = draft.storage_warn_message.trim();
      const nextRetentionHours = Number(draft.export_retention_hours.trim());

      if (!currentBase || String(nextPublicLimit) !== currentBase.public_domain_mailbox_limit) {
        payload.public_domain_mailbox_limit = nextPublicLimit;
      }
      if (
        !currentBase ||
        draft.require_public_domain_for_quota !== currentBase.require_public_domain_for_quota
      ) {
        payload.require_public_domain_for_quota = draft.require_public_domain_for_quota;
      }
      if (!currentBase || draft.enable_user_onboarding !== currentBase.enable_user_onboarding) {
        payload.enable_user_onboarding = draft.enable_user_onboarding;
      }
      if (!currentBase || String(nextWarnPercent) !== currentBase.storage_warn_percent) {
        payload.storage_warn_percent = nextWarnPercent;
      }
      if (!currentBase || nextWarnMessage !== currentBase.storage_warn_message.trim()) {
        payload.storage_warn_message = nextWarnMessage;
      }
      if (!currentBase || String(nextRetentionHours) !== currentBase.export_retention_hours) {
        payload.export_retention_hours = nextRetentionHours;
      }

      try {
        const saved = await patchJSON<AdminQuotaSettings>('/api/admin/quota-settings', payload);
        queryClient.setQueryData(queryKeys.admin.quotaSettings, saved);
        return toGlobalPoliciesDraft(saved);
      } catch (error) {
        if (isVersionConflictError<AdminQuotaSettings>(error)) {
          queryClient.setQueryData(queryKeys.admin.quotaSettings, error.data.latest);
          throw new ApiError(error.message, 409, {
            httpStatus: 409,
            kind: 'http',
            code: VERSION_CONFLICT_CODE,
            error: error.error,
            data: {
              current_version: error.data.current_version,
              latest: toGlobalPoliciesDraft(error.data.latest),
            },
          });
        }
        throw error;
      }
    },
    onSaved: () => {
      toast.success(text.admin.quotaSettings.saved);
    },
    onBaselineSynced: () => {
      // 409 时已在 onSave 同步最新服务器快照到 queryClient。
    },
    onError: (error) => {
      toast.error(
        error instanceof Error
          ? error.message
          : isZh
            ? '保存全局策略失败'
            : 'Failed to save global policies'
      );
    },
  });

  activeBaselineRef.current = settingsDraft.baseline;

  const handleFieldChange = <K extends PolicyFieldKey>(
    field: K,
    value: GlobalPoliciesDraft[K]
  ) => {
    settingsDraft.clearFieldError(field);
    settingsDraft.setDraft((current) => ({ ...current, [field]: value }));
  };

  const scrollToConflictPanel = () => {
    conflictPanelRef.current?.scrollIntoView?.({ block: 'center', behavior: 'smooth' });
  };

  const draft = settingsDraft.draft;
  const currentBaseline = settingsDraft.baseline;
  const serverData = quotaQuery.data;

  return (
    <AdminPageFrame
      title={isZh ? '全局策略' : 'Global Policies'}
      description={
        isZh
          ? '统一管理公开域名邮箱限制、用户新手引导、存储预警与后台导出成品保留时长；站点业务时区单独只读展示。'
          : 'Manage public-domain mailbox caps, user onboarding, storage alerts, and export artifact retention; site business timezone is displayed read-only.'
      }
      isLoading={quotaQuery.isPending && !draft}
      error={
        quotaQuery.isError && !draft
          ? quotaQuery.error instanceof Error
            ? quotaQuery.error
            : new Error(isZh ? '无法读取全局策略。' : 'Cannot read global policies.')
          : null
      }
      onRetry={() => void quotaQuery.refetch()}
    >
      <div className="rewards-page grid gap-4" id="admin-global-policies">
        {draft && currentBaseline ? (
          <>
            <form
              noValidate
              className="panel rewards-config-panel rewards-v43-form"
              onSubmit={(event) => {
                event.preventDefault();
                if (!settingsDraft.isSaving && !settingsDraft.conflict) {
                  void settingsDraft.save();
                }
              }}
            >
              <div className="rewards-card-header">
                <div className="rewards-card-header-left">
                  <h2 className="rewards-card-title">
                    {isZh ? '站点全局策略' : 'Site global policies'}
                  </h2>
                  <InfoTip wide text={text.admin.quotaSettings.desc} />
                  <span
                    className="rewards-version-badge"
                    data-testid="global-policies-version"
                  >
                    v{currentBaseline.version}
                  </span>
                </div>
                <div className="rewards-card-header-right">
                  {currentBaseline.updated_at ? (
                    <span className="text-xs text-[var(--muted)] tabular-nums">
                      {isZh ? '上次更新：' : 'Updated: '}
                      {new Date(currentBaseline.updated_at).toLocaleString()}
                    </span>
                  ) : null}
                </div>
              </div>

              {settingsDraft.conflict ? (
                <div
                  ref={conflictPanelRef}
                  className="rewards-conflict-wrap"
                  role="alert"
                  data-settings-conflict="true"
                >
                  <div className="settings-conflict-panel">
                    <div className="settings-conflict-head">
                      <div>
                        <h3 className="settings-conflict-title">
                          <AlertTriangle size={15} aria-hidden="true" />
                          <span>
                            {isZh
                              ? `保存冲突：全局策略已被其他会话更新至 v${settingsDraft.conflict.currentVersion}`
                              : `Save conflict: global policies updated to v${settingsDraft.conflict.currentVersion} elsewhere`}
                          </span>
                        </h3>
                        <p className="settings-conflict-desc">
                          {isZh
                            ? '您的本地草稿已保留。请核对以下差异后选择重新加载最新配置，或基于最新基线继续编辑。'
                            : 'Your draft is preserved. Review differences and reload live values or rebase onto the latest version.'}
                        </p>
                      </div>
                      <div className="settings-conflict-actions">
                        <Button
                          type="button"
                          variant="secondary"
                          size="sm"
                          leadingIcon={<RefreshCw size={13} aria-hidden="true" />}
                          onClick={settingsDraft.adoptLatestAndReload}
                        >
                          {isZh ? '重新加载最新配置' : 'Reload latest'}
                        </Button>
                        <Button
                          type="button"
                          variant="primary"
                          size="sm"
                          onClick={settingsDraft.rebaseOntoLatest}
                        >
                          {isZh
                            ? `基于 v${settingsDraft.conflict.currentVersion} 继续编辑`
                            : `Rebase onto v${settingsDraft.conflict.currentVersion}`}
                        </Button>
                      </div>
                    </div>
                    {settingsDraft.conflict.diffs.length > 0 ? (
                      <div className="settings-conflict-diffs">
                        {settingsDraft.conflict.diffs.map((diff) => (
                          <div key={diff.field} className="settings-conflict-diff-row">
                            <span className="settings-conflict-diff-field">
                              {formatPolicyFieldLabel(diff.field, isZh)}
                            </span>
                            <span className="settings-conflict-diff-col">
                              <small>
                                {isZh
                                  ? `线上最新 (v${settingsDraft.conflict?.currentVersion})`
                                  : `Live (v${settingsDraft.conflict?.currentVersion})`}
                              </small>
                              <code>
                                {formatPolicyFieldValue(diff.field, diff.latestValue, isZh)}
                              </code>
                            </span>
                            <span className="settings-conflict-diff-col">
                              <small>{isZh ? '当前本地草稿' : 'Local draft'}</small>
                              <code>
                                {formatPolicyFieldValue(diff.field, diff.draftValue, isZh)}
                              </code>
                            </span>
                          </div>
                        ))}
                      </div>
                    ) : null}
                  </div>
                </div>
              ) : null}

              {settingsDraft.saveError && !settingsDraft.conflict ? (
                <div className="rewards-conflict-wrap">
                  <div className="batch-alert-banner" role="alert">
                    <span>{settingsDraft.saveError}</span>
                  </div>
                </div>
              ) : null}

              <fieldset className="rewards-config-body" disabled={settingsDraft.isSaving}>
                {/* 区块 1：公开域名与邮箱策略 */}
                <section className="rewards-section">
                  <div className="rewards-section-head">
                    <div className="rewards-section-title-group">
                      <h3 className="rewards-section-title">
                        {isZh ? '公开域名与邮箱策略' : 'Public domains & mailboxes'}
                      </h3>
                    </div>
                  </div>
                  <div className="grid gap-4 sm:grid-cols-2">
                    <label className="grid min-w-0 gap-1.5" htmlFor={publicDomainLimitId}>
                      <span className="inline-flex items-center gap-1 text-xs font-medium text-[var(--muted)]">
                        <span>{text.admin.quotaSettings.publicDomainMailboxLimit}</span>
                        <InfoTip text={text.admin.quotaSettings.publicDomainMailboxLimitHint} />
                      </span>
                      <Input
                        id={publicDomainLimitId}
                        data-settings-field="public_domain_mailbox_limit"
                        type="number"
                        min={0}
                        value={draft.public_domain_mailbox_limit}
                        aria-invalid={
                          Boolean(settingsDraft.fieldErrors.public_domain_mailbox_limit) ||
                          undefined
                        }
                        onChange={(event) =>
                          handleFieldChange('public_domain_mailbox_limit', event.target.value)
                        }
                      />
                      {settingsDraft.fieldErrors.public_domain_mailbox_limit ? (
                        <span role="alert" className="settings-field-error">
                          {settingsDraft.fieldErrors.public_domain_mailbox_limit}
                        </span>
                      ) : null}
                    </label>

                    <div className="toggle-row self-end">
                      <span className="admin-registration-toggle-copy">
                        <label
                          htmlFor={requirePublicDomainId}
                          className="toggle-row-label inline-flex items-center gap-1"
                        >
                          <span>{text.admin.quotaSettings.requirePublicDomainForQuota}</span>
                          <InfoTip
                            text={text.admin.quotaSettings.requirePublicDomainForQuotaHint}
                          />
                        </label>
                      </span>
                      <Switch
                        id={requirePublicDomainId}
                        size="sm"
                        checked={draft.require_public_domain_for_quota}
                        aria-label={text.admin.quotaSettings.requirePublicDomainForQuota}
                        onCheckedChange={(checked) =>
                          handleFieldChange('require_public_domain_for_quota', checked)
                        }
                      />
                    </div>
                  </div>
                </section>

                {/* 区块 2：用户引导与存储预警 */}
                <section className="rewards-section">
                  <div className="rewards-section-head">
                    <div className="rewards-section-title-group">
                      <h3 className="rewards-section-title">
                        {isZh ? '用户引导与存储预警' : 'User onboarding & storage alerts'}
                      </h3>
                    </div>
                  </div>

                  <div className="grid gap-4">
                    <div className="toggle-row">
                      <span className="admin-registration-toggle-copy">
                        <label
                          htmlFor={enableOnboardingId}
                          className="toggle-row-label inline-flex items-center gap-1"
                        >
                          <span>{text.admin.quotaSettings.enableUserOnboarding}</span>
                          <InfoTip text={text.admin.quotaSettings.enableUserOnboardingHint} />
                        </label>
                      </span>
                      <Switch
                        id={enableOnboardingId}
                        size="sm"
                        checked={draft.enable_user_onboarding}
                        aria-label={text.admin.quotaSettings.enableUserOnboarding}
                        onCheckedChange={(checked) =>
                          handleFieldChange('enable_user_onboarding', checked)
                        }
                      />
                    </div>

                    <div className="grid gap-4 sm:grid-cols-2">
                      <label className="grid min-w-0 gap-1.5" htmlFor={storageWarnPercentId}>
                        <span className="inline-flex items-center gap-1 text-xs font-medium text-[var(--muted)]">
                          <span>{isZh ? '存储告警阈值（%）' : 'Storage alert (%)'}</span>
                          <InfoTip
                            text={
                              isZh
                                ? '使用量达到阈值时通知用户，每 24 小时最多一次。填 0 关闭。'
                                : 'Notify users at this level, at most once every 24 hours. Set to 0 to turn off.'
                            }
                          />
                        </span>
                        <Input
                          id={storageWarnPercentId}
                          data-settings-field="storage_warn_percent"
                          type="number"
                          min={0}
                          max={100}
                          value={draft.storage_warn_percent}
                          aria-invalid={
                            Boolean(settingsDraft.fieldErrors.storage_warn_percent) || undefined
                          }
                          onChange={(event) =>
                            handleFieldChange('storage_warn_percent', event.target.value)
                          }
                        />
                        {settingsDraft.fieldErrors.storage_warn_percent ? (
                          <span role="alert" className="settings-field-error">
                            {settingsDraft.fieldErrors.storage_warn_percent}
                          </span>
                        ) : null}
                      </label>

                      <label className="grid min-w-0 gap-1.5" htmlFor={storageWarnMessageId}>
                        <span className="inline-flex items-center gap-1 text-xs font-medium text-[var(--muted)]">
                          <span>{isZh ? '存储告警文案' : 'Storage alert message'}</span>
                          <InfoTip
                            text={
                              isZh
                                ? '用 {percent} 插入阈值，留空使用默认文案。'
                                : 'Use {percent} for the threshold. Leave blank for the default message.'
                            }
                          />
                        </span>
                        <Input
                          id={storageWarnMessageId}
                          data-settings-field="storage_warn_message"
                          placeholder={
                            isZh ? '存储已超过 {percent}%' : 'Storage usage reached {percent}%'
                          }
                          value={draft.storage_warn_message}
                          onChange={(event) =>
                            handleFieldChange('storage_warn_message', event.target.value)
                          }
                        />
                      </label>
                    </div>
                  </div>
                </section>

                {/* 区块 3：Q64 后台导出成品保留时间 */}
                <section className="rewards-section">
                  <div className="rewards-section-head">
                    <div className="rewards-section-title-group">
                      <h3 className="rewards-section-title">
                        {isZh ? '后台导出成品保留策略' : 'Export artifact retention'}
                      </h3>
                      <span className="rewards-section-hint">
                        {isZh
                          ? '系统自动清理固定启用，不支持关闭；导出文件超过保留时间后自动失效清理。'
                          : 'Automatic cleanup is always enabled; export artifacts expire and are purged after the retention window.'}
                      </span>
                    </div>
                  </div>
                  <div className="grid gap-4 sm:grid-cols-2">
                    <label className="grid min-w-0 gap-1.5" htmlFor={exportRetentionId}>
                      <span className="text-xs font-medium text-[var(--muted)]">
                        {isZh ? '后台导出成品保留时间（小时）' : 'Export retention window (hours)'}
                      </span>
                      <Input
                        id={exportRetentionId}
                        data-settings-field="export_retention_hours"
                        type="number"
                        min={1}
                        max={168}
                        value={draft.export_retention_hours}
                        aria-invalid={
                          Boolean(settingsDraft.fieldErrors.export_retention_hours) || undefined
                        }
                        onChange={(event) =>
                          handleFieldChange('export_retention_hours', event.target.value)
                        }
                      />
                      <span className="text-xs text-[var(--muted)]">
                        {isZh
                          ? '默认 24 小时，允许范围 1–168 小时（最多 7 天），自动清理固定启用。'
                          : 'Defaults to 24 hours. Allowed range: 1–168 hours (up to 7 days). Auto-cleanup is always on.'}
                      </span>
                      {settingsDraft.fieldErrors.export_retention_hours ? (
                        <span role="alert" className="settings-field-error">
                          {settingsDraft.fieldErrors.export_retention_hours}
                        </span>
                      ) : null}
                    </label>
                  </div>
                </section>
              </fieldset>
            </form>

            {/* 独立只读站点业务时区展示卡：与可编辑表单物理隔离，永不进入草稿或 PATCH 提交体 */}
            {serverData ? (
              <SiteTimezoneReadonlyCard
                businessTimezone={serverData.business_timezone}
                calendarSource={serverData.calendar_source}
                confirmedAt={serverData.calendar_confirmed_at}
              />
            ) : null}

            <SettingsSaveBar
              isDirty={settingsDraft.isDirty}
              isSaving={settingsDraft.isSaving}
              conflictVersion={settingsDraft.conflict?.currentVersion ?? null}
              saveError={settingsDraft.saveError}
              saveLabel={isZh ? '保存全局策略' : 'Save global policies'}
              discardLabel={isZh ? '放弃更改' : 'Discard changes'}
              onDiscard={settingsDraft.resetDraft}
              onSave={() => void settingsDraft.save()}
              onReloadLatest={settingsDraft.adoptLatestAndReload}
              onRebaseLatest={settingsDraft.rebaseOntoLatest}
              onReviewConflict={scrollToConflictPanel}
            />
          </>
        ) : (
          <div className="panel rewards-config-fallback">
            <Button
              type="button"
              variant="secondary"
              size="sm"
              loading={quotaQuery.isFetching}
              onClick={() => void quotaQuery.refetch()}
              disabled={quotaQuery.isFetching}
            >
              {quotaQuery.isError ? text.common.retry : text.common.loading}
            </Button>
          </div>
        )}
      </div>
    </AdminPageFrame>
  );
}
