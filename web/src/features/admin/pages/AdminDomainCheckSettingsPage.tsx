import { useCallback, useMemo, useRef } from 'react';
import { useQueryClient } from '@tanstack/react-query';
import { AlertTriangle, Check, RefreshCw, Server, ShieldAlert } from 'lucide-react';
import { toast } from 'sonner';
import { ApiError } from '../../../api';
import { SettingsSaveBar } from '../../../components/shared';
import { Button, Switch } from '../../../components/ui';
import { useSettingsDraft, type SettingsConflictDiff } from '../../../hooks';
import { getAuthzGeneration, guardedSetAdminQueryData } from '../../../lib/authzGeneration';
import { isVersionConflictError, VERSION_CONFLICT_CODE } from '../../../lib/openapiClient';
import { queryKeys } from '../../../lib/queryKeys';
import { useText } from '../../../locales';
import { useAppStore } from '../../../store';
import type { DomainCheckSettings } from '../../../types';
import { AdminPageFrame } from '../components/AdminPageFrame';
import { useDomainCheckSettingsQuery } from '../hooks/useAdminQueries';
import { saveDomainCheckSettings } from '../services/adminService';
import { queryErrorMessage, splitResolvers } from '../utils/adminFormatting';
import '../../../styles/automation.css';
import '../../../styles/admin.css';
import '../../../styles/admin-rewards.css';

type DomainCheckSettingsDraft = {
  version: number;
  enabled: boolean;
  check_inactive: boolean;
  interval_minutes: string;
  timeout_ms: string;
  max_concurrency: string;
  resolvers: string;
  failure_threshold: string;
  recovery_threshold: string;
};

type PresetKey = 'balanced' | 'strict';

const DNS_PRESETS: Array<{
  key: PresetKey;
  labelZh: string;
  labelEn: string;
  values: Partial<DomainCheckSettingsDraft>;
}> = [
  {
    key: 'balanced',
    labelZh: '推荐均衡',
    labelEn: 'Balanced',
    values: {
      enabled: true,
      interval_minutes: '30',
      timeout_ms: '3500',
      failure_threshold: '2',
      recovery_threshold: '1',
      max_concurrency: '5',
    },
  },
  {
    key: 'strict',
    labelZh: '高频严检',
    labelEn: 'Frequent',
    values: {
      enabled: true,
      interval_minutes: '10',
      timeout_ms: '3000',
      failure_threshold: '2',
      recovery_threshold: '2',
      max_concurrency: '10',
    },
  },
];

const PUBLIC_DNS_NODES = [
  { label: 'Cloudflare', addr: '1.1.1.1:53' },
  { label: 'Google', addr: '8.8.8.8:53' },
  { label: '阿里 DNS', addr: '223.5.5.5:53' },
  { label: '腾讯 DNS', addr: '119.29.29.29:53' },
] as const;

function toDraft(settings: DomainCheckSettings): DomainCheckSettingsDraft {
  return {
    version: typeof settings.version === 'number' && settings.version > 0 ? settings.version : 1,
    enabled: settings.enabled,
    check_inactive: settings.check_inactive,
    interval_minutes: String(settings.interval_minutes),
    timeout_ms: String(settings.timeout_ms),
    max_concurrency: String(settings.max_concurrency),
    resolvers: (settings.resolvers || []).join('\n'),
    failure_threshold: String(settings.failure_threshold),
    recovery_threshold: String(settings.recovery_threshold),
  };
}

function parseIntStrict(raw: string): number | null {
  const trimmed = raw.trim();
  if (!/^\d+$/.test(trimmed)) return null;
  const n = Number.parseInt(trimmed, 10);
  return Number.isSafeInteger(n) ? n : null;
}

function normalizeDraft(draft: DomainCheckSettingsDraft) {
  return {
    enabled: draft.enabled,
    check_inactive: draft.check_inactive,
    interval_minutes: parseIntStrict(draft.interval_minutes) ?? `invalid:${draft.interval_minutes.trim()}`,
    timeout_ms: parseIntStrict(draft.timeout_ms) ?? `invalid:${draft.timeout_ms.trim()}`,
    max_concurrency: parseIntStrict(draft.max_concurrency) ?? `invalid:${draft.max_concurrency.trim()}`,
    resolvers: splitResolvers(draft.resolvers),
    failure_threshold: parseIntStrict(draft.failure_threshold) ?? `invalid:${draft.failure_threshold.trim()}`,
    recovery_threshold: parseIntStrict(draft.recovery_threshold) ?? `invalid:${draft.recovery_threshold.trim()}`,
  };
}

function validateDraft(draft: DomainCheckSettingsDraft, isZh: boolean): Record<string, string> {
  const errors: Record<string, string> = {};
  const interval = parseIntStrict(draft.interval_minutes);
  if (interval === null || interval < 1 || interval > 1440) {
    errors.interval_minutes = isZh ? '巡检间隔需为 1–1440 之间的整数分钟。' : 'Interval must be an integer between 1 and 1440 minutes.';
  }
  const timeout = parseIntStrict(draft.timeout_ms);
  if (timeout === null || timeout < 500 || timeout > 30000) {
    errors.timeout_ms = isZh ? '单次超时需为 500–30000 之间的整数毫秒。' : 'Timeout must be between 500 and 30000 ms.';
  }
  const concurrency = parseIntStrict(draft.max_concurrency);
  if (concurrency === null || concurrency < 1 || concurrency > 50) {
    errors.max_concurrency = isZh ? '并发检测数需为 1–50 之间的整数。' : 'Concurrency must be between 1 and 50.';
  }
  const failureThreshold = parseIntStrict(draft.failure_threshold);
  if (failureThreshold === null || failureThreshold < 1 || failureThreshold > 20) {
    errors.failure_threshold = isZh ? '连续失败阈值需为 1–20 之间的整数。' : 'Failure threshold must be between 1 and 20.';
  }
  const recoveryThreshold = parseIntStrict(draft.recovery_threshold);
  if (recoveryThreshold === null || recoveryThreshold < 1 || recoveryThreshold > 20) {
    errors.recovery_threshold = isZh ? '连续恢复阈值需为 1–20 之间的整数。' : 'Recovery threshold must be between 1 and 20.';
  }
  return errors;
}

const NUMERIC_SETTINGS_FIELDS = new Set<keyof Omit<DomainCheckSettingsDraft, 'version'>>([
  'interval_minutes',
  'timeout_ms',
  'max_concurrency',
  'failure_threshold',
  'recovery_threshold',
]);

function normalizeConflictFieldValue(
  source: DomainCheckSettingsDraft,
  field: keyof Omit<DomainCheckSettingsDraft, 'version'>
): string | boolean {
  if (field === 'resolvers') {
    return splitResolvers(source.resolvers).join(', ');
  }
  if (NUMERIC_SETTINGS_FIELDS.has(field)) {
    const raw = String(source[field]);
    const parsed = parseIntStrict(raw);
    return parsed !== null ? String(parsed) : raw.trim();
  }
  return source[field];
}

function computeDiffs(
  latest: DomainCheckSettingsDraft,
  draft: DomainCheckSettingsDraft
): SettingsConflictDiff[] {
  const fields: Array<keyof Omit<DomainCheckSettingsDraft, 'version'>> = [
    'enabled',
    'check_inactive',
    'interval_minutes',
    'timeout_ms',
    'max_concurrency',
    'resolvers',
    'failure_threshold',
    'recovery_threshold',
  ];
  const diffs: SettingsConflictDiff[] = [];
  for (const field of fields) {
    const a = normalizeConflictFieldValue(latest, field);
    const b = normalizeConflictFieldValue(draft, field);
    if (a !== b) {
      diffs.push({ field, latestValue: a, draftValue: b });
    }
  }
  return diffs;
}

function fieldLabel(field: string, isZh: boolean): string {
  const map: Record<string, [string, string]> = {
    enabled: ['开启定时自动巡检', 'Scheduled checks'],
    check_inactive: ['一并检测停用域名', 'Check inactive domains'],
    interval_minutes: ['巡检间隔（分钟）', 'Interval (min)'],
    timeout_ms: ['单次超时（毫秒）', 'Timeout (ms)'],
    max_concurrency: ['并发检测数', 'Max concurrency'],
    resolvers: ['DNS 解析服务器', 'DNS resolvers'],
    failure_threshold: ['连续失败阈值', 'Failure threshold'],
    recovery_threshold: ['连续恢复阈值', 'Recovery threshold'],
  };
  const pair = map[field];
  return pair ? (isZh ? pair[0] : pair[1]) : field;
}

/**
 * A08 独立巡检配置页（Q38 无配置历史）：
 * 纵向三节（自动巡检 / 执行参数 / 异常判定），预设仅改草稿，接入 T07 版本保护与 409 冲突核对。
 */
export function AdminDomainCheckSettingsPage() {
  const text = useText();
  const isZh = useAppStore((state) => state.language) === 'zh-CN';
  const queryClient = useQueryClient();
  const conflictPanelRef = useRef<HTMLDivElement | null>(null);

  const settingsQuery = useDomainCheckSettingsQuery();
  const baseline = useMemo(
    () => (settingsQuery.data ? toDraft(settingsQuery.data) : null),
    [settingsQuery.data]
  );

  const validate = useCallback(
    (draft: DomainCheckSettingsDraft) => validateDraft(draft, isZh),
    [isZh]
  );

  const draftApi = useSettingsDraft<DomainCheckSettingsDraft>({
    baseline,
    normalize: normalizeDraft,
    validate,
    computeConflictDiffs: computeDiffs,
    unsavedMessage: text.oauth.unsaved_desc,
    onSave: async ({ draft, expectedVersion }) => {
      const capturedAuthzGen = getAuthzGeneration(queryClient);
      try {
        const saved = await saveDomainCheckSettings({
          expected_version: expectedVersion,
          enabled: draft.enabled,
          check_inactive: draft.check_inactive,
          interval_minutes: parseIntStrict(draft.interval_minutes) ?? 30,
          timeout_ms: parseIntStrict(draft.timeout_ms) ?? 3500,
          max_concurrency: parseIntStrict(draft.max_concurrency) ?? 5,
          resolvers: splitResolvers(draft.resolvers),
          failure_threshold: parseIntStrict(draft.failure_threshold) ?? 2,
          recovery_threshold: parseIntStrict(draft.recovery_threshold) ?? 1,
        });
        guardedSetAdminQueryData(
          queryClient,
          capturedAuthzGen,
          queryKeys.admin.domainCheckSettings,
          saved
        );
        return toDraft(saved);
      } catch (error) {
        if (isVersionConflictError<DomainCheckSettings>(error)) {
          throw new ApiError(error.message, 409, {
            httpStatus: 409,
            kind: 'http',
            code: VERSION_CONFLICT_CODE,
            error: error.error,
            data: {
              current_version: error.data.current_version,
              latest: toDraft(error.data.latest),
            },
          });
        }
        throw error;
      }
    },
    onSaved: () => {
      toast.success(text.admin.dnsCheck.saved);
      void queryClient.invalidateQueries({ queryKey: queryKeys.admin.domainCheckSettings });
      void queryClient.invalidateQueries({ queryKey: queryKeys.admin.auditLogsRoot });
    },
    onBaselineSynced: () => {
      void queryClient.invalidateQueries({ queryKey: queryKeys.admin.domainCheckSettings });
    },
    onError: (error) => {
      if (isVersionConflictError(error)) {
        toast.error(
          isZh
            ? '巡检配置已被其他会话更新，草稿已保留，请核对最新差异。'
            : 'Inspection settings were updated elsewhere. Your draft is preserved; review differences.'
        );
        return;
      }
      toast.error(error instanceof Error ? error.message : String(error));
    },
  });

  const draft = draftApi.draft;
  const activeResolvers = useMemo(
    () => (draft ? splitResolvers(draft.resolvers) : []),
    [draft]
  );

  const timeoutSec = useMemo(() => {
    if (!draft) return '—';
    const ms = Number.parseInt(draft.timeout_ms, 10);
    if (!Number.isFinite(ms) || ms <= 0) return '—';
    return `${(ms / 1000).toFixed(ms % 1000 === 0 ? 0 : 1)}s`;
  }, [draft]);

  const strategySummary = useMemo(() => {
    if (!draft) return '';
    if (!draft.enabled) {
      return isZh
        ? '当前草稿已暂停定时自动巡检，仅在手动触发「立即检测」时检查域名 MX 解析。'
        : 'Scheduled DNS checks are paused in this draft. Domains are checked only when run manually.';
    }
    return isZh
      ? `每 ${draft.interval_minutes || '—'} 分钟自动巡检一次（超时 ${timeoutSec}、并发 ${draft.max_concurrency || '—'}）；连续失败 ${draft.failure_threshold || '—'} 次判定异常，连续成功 ${draft.recovery_threshold || '—'} 次自动恢复。`
      : `Checks every ${draft.interval_minutes || '—'} min (timeout ${timeoutSec}, concurrency ${draft.max_concurrency || '—'}). Marks failed after ${draft.failure_threshold || '—'} failures and recovers after ${draft.recovery_threshold || '—'} passes.`;
  }, [draft, isZh, timeoutSec]);

  const toggleResolverNode = (addr: string) => {
    draftApi.setDraft((current) => {
      const list = splitResolvers(current.resolvers);
      const next = list.includes(addr) ? list.filter((item) => item !== addr) : [...list, addr];
      return { ...current, resolvers: next.join('\n') };
    });
  };

  return (
    <AdminPageFrame title={isZh ? '巡检配置' : 'Inspection Settings'}>
      {settingsQuery.isError ? (
        <div className="admin-risk admin-risk-warning" role="alert">
          <ShieldAlert size={16} />
          <span>
            <small>{queryErrorMessage(settingsQuery.error, text.admin.dnsCheck.settingsError)}</small>
          </span>
          <Button
            size="sm"
            variant="ghost"
            type="button"
            onClick={() => void settingsQuery.refetch()}
            disabled={settingsQuery.isFetching}
          >
            {text.common.retry}
          </Button>
        </div>
      ) : null}

      {draftApi.conflict ? (
        <div
          ref={conflictPanelRef}
          className="panel admin-conflict-panel mb-4 border border-[var(--warn)]"
          data-settings-conflict="true"
          role="alert"
        >
          <div className="flex flex-wrap items-center justify-between gap-2 pb-2">
            <div className="flex items-center gap-2 font-medium text-[var(--warn)]">
              <AlertTriangle size={16} aria-hidden="true" />
              <span>
                {isZh
                  ? `检测到版本冲突：线上已更新为 v${draftApi.conflict.currentVersion}`
                  : `Version conflict: live settings updated to v${draftApi.conflict.currentVersion}`}
              </span>
            </div>
            <div className="flex items-center gap-2">
              <Button
                size="sm"
                variant="secondary"
                type="button"
                onClick={() => draftApi.adoptLatestAndReload()}
              >
                {isZh ? '放弃草稿并载入最新' : 'Load latest'}
              </Button>
              <Button
                size="sm"
                variant="primary"
                type="button"
                onClick={() => draftApi.rebaseOntoLatest()}
              >
                {isZh ? '基于最新继续保存草稿' : 'Rebase draft onto latest'}
              </Button>
            </div>
          </div>
          {draftApi.conflict.diffs.length > 0 ? (
            <ul className="m-0 grid gap-1 border-t border-[var(--border)] pt-2 text-xs">
              {draftApi.conflict.diffs.map((diff) => (
                <li key={diff.field} className="flex flex-wrap gap-2">
                  <strong>{fieldLabel(diff.field, isZh)}</strong>
                  <span className="text-[var(--muted)]">
                    {isZh ? '线上：' : 'Live: '}
                    {String(diff.latestValue)}
                  </span>
                  <span>
                    {isZh ? '草稿：' : 'Draft: '}
                    {String(diff.draftValue)}
                  </span>
                </li>
              ))}
            </ul>
          ) : null}
        </div>
      ) : null}

      {!draft ? (
        <div className="panel flex items-center justify-between gap-3 p-4 text-sm text-[var(--muted)]">
          <span>{text.common.loading}</span>
          <Button
            size="sm"
            variant="secondary"
            type="button"
            leadingIcon={<RefreshCw size={14} aria-hidden="true" />}
            onClick={() => void settingsQuery.refetch()}
            disabled={settingsQuery.isFetching}
          >
            {text.common.refresh}
          </Button>
        </div>
      ) : (
        <div className="panel grid gap-6 p-5" data-domain-check-settings-form="true">
          {/* 顶部版本与实时摘要 + 仅改草稿的快捷预设 */}
          <div className="grid gap-3 border-b border-[var(--border)] pb-4">
            <div className="flex flex-wrap items-center justify-between gap-2">
              <div>
                <h2 className="m-0 text-base font-semibold">
                  {isZh ? '域名 MX 巡检策略' : 'Domain MX inspection policy'}
                </h2>
                <p className="m-0 mt-1 text-xs text-[var(--muted)]">{strategySummary}</p>
              </div>
              <span className="mail-inline-chip font-mono text-xs">v{draftApi.baseline?.version ?? 1}</span>
            </div>
            <div className="flex flex-wrap items-center gap-2 text-xs">
              <span className="text-[var(--muted)]">
                {isZh ? '快捷预设（仅填充草稿，保存后生效）：' : 'Presets (updates draft only; save to apply):'}
              </span>
              {DNS_PRESETS.map((preset) => (
                <button
                  key={preset.key}
                  type="button"
                  data-preset={preset.key}
                  className="admin-dns-preset-chip"
                  disabled={draftApi.isSaving}
                  onClick={() =>
                    draftApi.setDraft((current) => ({ ...current, ...preset.values }))
                  }
                >
                  {isZh ? preset.labelZh : preset.labelEn}
                </button>
              ))}
            </div>
          </div>

          {/* 第一节：自动巡检 */}
          <section className="grid gap-3 border-b border-[var(--border)] pb-5">
            <h3 className="m-0 text-sm font-semibold">{isZh ? '一、自动巡检' : '1. Scheduled checks'}</h3>
            <div className="grid gap-3">
              <div className="flex items-center justify-between gap-4">
                <div>
                  <div className="text-sm font-medium">
                    {isZh ? '开启定时自动巡检' : text.admin.dnsCheck.enabled}
                  </div>
                  <div className="text-xs text-[var(--muted)]">
                    {isZh ? '按设定间隔自动扫描全站域名 MX 解析记录' : text.admin.dnsCheck.enabledDesc}
                  </div>
                </div>
                <Switch
                  size="sm"
                  checked={draft.enabled}
                  onCheckedChange={(checked) =>
                    draftApi.setDraft((current) => ({ ...current, enabled: checked }))
                  }
                  aria-label={text.admin.dnsCheck.enabled}
                />
              </div>
              <div className="flex items-center justify-between gap-4">
                <div>
                  <div className="text-sm font-medium">
                    {isZh ? '一并检测停用域名' : text.admin.dnsCheck.checkInactive}
                  </div>
                  <div className="text-xs text-[var(--muted)]">
                    {isZh ? '开启后已停用的域名也会纳入自动与手动巡检' : text.admin.dnsCheck.checkInactiveDesc}
                  </div>
                </div>
                <Switch
                  size="sm"
                  checked={draft.check_inactive}
                  onCheckedChange={(checked) =>
                    draftApi.setDraft((current) => ({ ...current, check_inactive: checked }))
                  }
                  aria-label={text.admin.dnsCheck.checkInactive}
                />
              </div>
            </div>
          </section>

          {/* 第二节：执行参数 */}
          <section className="grid gap-4 border-b border-[var(--border)] pb-5">
            <h3 className="m-0 text-sm font-semibold">{isZh ? '二、执行参数' : '2. Execution parameters'}</h3>
            <div className="grid gap-4 sm:grid-cols-3">
              <label className="dns-form-field">
                <span className="dns-field-label">
                  {isZh ? '巡检间隔' : text.admin.dnsCheck.interval}
                  <span className="dns-field-unit">{isZh ? '分钟' : 'min'}</span>
                </span>
                <input
                  data-settings-field="interval_minutes"
                  className="input"
                  type="number"
                  min={1}
                  max={1440}
                  value={draft.interval_minutes}
                  onChange={(event) => {
                    draftApi.clearFieldError('interval_minutes');
                    draftApi.setDraft((current) => ({ ...current, interval_minutes: event.target.value }));
                  }}
                />
                {draftApi.fieldErrors.interval_minutes ? (
                  <span className="text-xs text-[var(--bad)]" role="alert">
                    {draftApi.fieldErrors.interval_minutes}
                  </span>
                ) : (
                  <span className="dns-field-hint">{isZh ? '1–1440 分钟' : '1–1440 minutes'}</span>
                )}
              </label>

              <label className="dns-form-field">
                <span className="dns-field-label">
                  {isZh ? '单次超时' : text.admin.dnsCheck.timeout}
                  <span className="dns-field-unit">ms ≈ {timeoutSec}</span>
                </span>
                <input
                  data-settings-field="timeout_ms"
                  className="input"
                  type="number"
                  min={500}
                  max={30000}
                  step={500}
                  value={draft.timeout_ms}
                  onChange={(event) => {
                    draftApi.clearFieldError('timeout_ms');
                    draftApi.setDraft((current) => ({ ...current, timeout_ms: event.target.value }));
                  }}
                />
                {draftApi.fieldErrors.timeout_ms ? (
                  <span className="text-xs text-[var(--bad)]" role="alert">
                    {draftApi.fieldErrors.timeout_ms}
                  </span>
                ) : (
                  <span className="dns-field-hint">{isZh ? '500–30000 毫秒' : '500–30000 ms'}</span>
                )}
              </label>

              <label className="dns-form-field">
                <span className="dns-field-label">
                  {isZh ? '并发检测数' : text.admin.dnsCheck.concurrency}
                  <span className="dns-field-unit">{isZh ? '并发' : 'parallel'}</span>
                </span>
                <input
                  data-settings-field="max_concurrency"
                  className="input"
                  type="number"
                  min={1}
                  max={50}
                  value={draft.max_concurrency}
                  onChange={(event) => {
                    draftApi.clearFieldError('max_concurrency');
                    draftApi.setDraft((current) => ({ ...current, max_concurrency: event.target.value }));
                  }}
                />
                {draftApi.fieldErrors.max_concurrency ? (
                  <span className="text-xs text-[var(--bad)]" role="alert">
                    {draftApi.fieldErrors.max_concurrency}
                  </span>
                ) : (
                  <span className="dns-field-hint">{isZh ? '建议 5–20，上限 50' : '1–50 recommended 5–20'}</span>
                )}
              </label>
            </div>

            <div className="grid gap-2">
              <div className="flex items-center justify-between gap-2 text-xs">
                <span className="inline-flex items-center gap-1.5 font-medium">
                  <Server size={13} aria-hidden="true" />
                  <span>{isZh ? 'DNS 解析服务器' : text.admin.dnsCheck.resolvers}</span>
                </span>
                <span className="text-[var(--muted)]">
                  {isZh ? `已填 ${activeResolvers.length} 个` : `${activeResolvers.length} configured`}
                </span>
              </div>
              <div className="admin-dns-node-chips" role="group" aria-label={isZh ? '常用公共 DNS 快捷填入' : 'Common public DNS presets'}>
                {PUBLIC_DNS_NODES.map((node) => {
                  const selected = activeResolvers.includes(node.addr);
                  return (
                    <button
                      key={node.addr}
                      type="button"
                      className={`admin-dns-node-chip ${selected ? 'is-selected' : ''}`}
                      disabled={draftApi.isSaving}
                      onClick={() => toggleResolverNode(node.addr)}
                    >
                      {selected ? <Check size={12} aria-hidden="true" /> : null}
                      <span>{node.label}</span>
                      <code>{node.addr.replace(':53', '')}</code>
                    </button>
                  );
                })}
              </div>
              <textarea
                data-settings-field="resolvers"
                className="input-textarea font-mono text-xs"
                rows={3}
                aria-label={isZh ? 'DNS 解析服务器列表' : text.admin.dnsCheck.resolvers}
                placeholder={'1.1.1.1:53\n8.8.8.8:53'}
                value={draft.resolvers}
                onChange={(event) =>
                  draftApi.setDraft((current) => ({ ...current, resolvers: event.target.value }))
                }
              />
              <span className="dns-field-hint">
                {isZh
                  ? '每行一个「IP:端口」（如 1.1.1.1:53）；留空则自动使用服务器系统默认 DNS。'
                  : 'One IP:port per line (e.g. 1.1.1.1:53). Leave empty to use system DNS.'}
              </span>
            </div>
          </section>

          {/* 第三节：异常判定 */}
          <section className="grid gap-4">
            <h3 className="m-0 text-sm font-semibold">{isZh ? '三、异常判定' : '3. Failure & recovery thresholds'}</h3>
            <div className="grid gap-4 sm:grid-cols-2">
              <label className="dns-form-field">
                <span className="dns-field-label">
                  {isZh ? '连续失败判定异常' : text.admin.dnsCheck.failureThreshold}
                  <span className="dns-field-unit">{isZh ? '次' : 'runs'}</span>
                </span>
                <input
                  data-settings-field="failure_threshold"
                  className="input"
                  type="number"
                  min={1}
                  max={20}
                  value={draft.failure_threshold}
                  onChange={(event) => {
                    draftApi.clearFieldError('failure_threshold');
                    draftApi.setDraft((current) => ({ ...current, failure_threshold: event.target.value }));
                  }}
                />
                {draftApi.fieldErrors.failure_threshold ? (
                  <span className="text-xs text-[var(--bad)]" role="alert">
                    {draftApi.fieldErrors.failure_threshold}
                  </span>
                ) : (
                  <span className="dns-field-hint">{isZh ? '防止偶发抖动误报（1–20 次）' : 'Consecutive failures before alerting (1–20)'}</span>
                )}
              </label>

              <label className="dns-form-field">
                <span className="dns-field-label">
                  {isZh ? '连续成功自动恢复' : text.admin.dnsCheck.recoveryThreshold}
                  <span className="dns-field-unit">{isZh ? '次' : 'runs'}</span>
                </span>
                <input
                  data-settings-field="recovery_threshold"
                  className="input"
                  type="number"
                  min={1}
                  max={20}
                  value={draft.recovery_threshold}
                  onChange={(event) => {
                    draftApi.clearFieldError('recovery_threshold');
                    draftApi.setDraft((current) => ({ ...current, recovery_threshold: event.target.value }));
                  }}
                />
                {draftApi.fieldErrors.recovery_threshold ? (
                  <span className="text-xs text-[var(--bad)]" role="alert">
                    {draftApi.fieldErrors.recovery_threshold}
                  </span>
                ) : (
                  <span className="dns-field-hint">{isZh ? '解析恢复后连续通过几次恢复健康（1–20 次）' : 'Consecutive passes required to recover (1–20)'}</span>
                )}
              </label>
            </div>
          </section>
        </div>
      )}

      <SettingsSaveBar
        isDirty={draftApi.isDirty}
        isSaving={draftApi.isSaving}
        conflictVersion={draftApi.conflict?.currentVersion ?? null}
        saveError={draftApi.saveError}
        saveLabel={text.admin.dnsCheck.save}
        discardLabel={isZh ? '放弃更改' : 'Discard changes'}
        onDiscard={() => draftApi.resetDraft()}
        onSave={() => void draftApi.save()}
        onReloadLatest={() => draftApi.adoptLatestAndReload()}
        onRebaseLatest={() => draftApi.rebaseOntoLatest()}
        onReviewConflict={() =>
          conflictPanelRef.current?.scrollIntoView?.({ block: 'center', behavior: 'smooth' })
        }
      />
    </AdminPageFrame>
  );
}
