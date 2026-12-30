import { useCallback, useId, useMemo, useRef, useState } from 'react';
import { useQuery, useQueryClient } from '@tanstack/react-query';
import { AlertTriangle, Fingerprint, RefreshCw, Shield } from 'lucide-react';
import { toast } from 'sonner';
import { ApiError, api, patchJSON } from '../../../api';
import { InfoTip, SettingsSaveBar } from '../../../components/shared';
import { Badge, Button, Input, Switch } from '../../../components/ui';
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
import '../../../styles/automation.css';
import '../../../styles/admin.css';
import '../../../styles/admin-rewards.css';

export type AdminLoginSecurity = InternalApiSchema<'AdminLoginSecurity'>;
type AdminLoginSecurityPatchRequest = InternalApiSchema<'AdminLoginSecurityPatchRequest'>;

type LoginSecurityFieldKey =
  | 'turnstile_enabled'
  | 'turnstile_site_key'
  | 'turnstile_secret_key_set'
  | 'passkey_enabled';

function normalizeLoginSecurity(value: AdminLoginSecurity) {
  return {
    turnstile_enabled: Boolean(value.turnstile_enabled),
    turnstile_site_key: (value.turnstile_site_key ?? '').trim(),
    passkey_enabled: Boolean(value.passkey_enabled),
  };
}

function formatSecurityFieldLabel(field: string, isZh: boolean): string {
  const labels: Record<LoginSecurityFieldKey, [string, string]> = {
    turnstile_enabled: ['启用 Turnstile 人机验证', 'Turnstile enabled'],
    turnstile_site_key: ['Turnstile Site Key', 'Turnstile Site Key'],
    turnstile_secret_key_set: ['Turnstile Secret Key 状态', 'Turnstile Secret Key status'],
    passkey_enabled: ['启用通行密钥登录（Passkey）', 'Passkey sign-in enabled'],
  };
  const found = labels[field as LoginSecurityFieldKey];
  return found ? (isZh ? found[0] : found[1]) : field;
}

function formatSecurityFieldValue(field: string, value: unknown, isZh: boolean): string {
  if (field === 'turnstile_secret_key_set') {
    if (value === 'pending_clear') return isZh ? '待清空' : 'Pending removal';
    if (value === 'pending_replace') return isZh ? '已配置（待替换）' : 'Configured (pending replacement)';
    if (value === true) return isZh ? '已配置' : 'Configured';
    if (value === false) return isZh ? '未配置' : 'Not set';
  }
  if (typeof value === 'boolean') {
    return value ? (isZh ? '开启' : 'Enabled') : (isZh ? '关闭' : 'Disabled');
  }
  if (value === undefined || value === null || value === '') return '—';
  return String(value);
}

export function AdminLoginSecurityPage() {
  const text = useText();
  const isZh = useAppStore((state) => state.language) === 'zh-CN';
  const queryClient = useQueryClient();
  const secretKeyId = useId();
  const conflictPanelRef = useRef<HTMLDivElement | null>(null);
  // Turnstile Secret Key 仅存非受控 Ref，不入 React state 或冲突面板。
  const secretKeyRef = useRef<HTMLInputElement>(null);
  const [replaceSecret, setReplaceSecret] = useState(false);
  const [clearSecret, setClearSecret] = useState(false);

  const securityQuery = useQuery({
    queryKey: queryKeys.admin.loginSecurity,
    queryFn: ({ signal }) => api<AdminLoginSecurity>('/api/admin/login-security', { signal }),
    retry: false,
    refetchOnMount: 'always',
  });

  const baseline = useMemo<AdminLoginSecurity | null>(() => {
    if (!securityQuery.data) return null;
    return {
      ...securityQuery.data,
      version:
        typeof securityQuery.data.version === 'number' && securityQuery.data.version > 0
          ? securityQuery.data.version
          : 1,
      turnstile_site_key: securityQuery.data.turnstile_site_key ?? '',
    };
  }, [securityQuery.data]);

  const clearSecretControls = useCallback(() => {
    if (secretKeyRef.current) {
      secretKeyRef.current.value = '';
    }
    setReplaceSecret(false);
    setClearSecret(false);
  }, []);

  const validateDraft = useCallback(
    (draft: AdminLoginSecurity): Record<string, string> => {
      const errors: Record<string, string> = {};
      if (replaceSecret && !clearSecret) {
        const plain = secretKeyRef.current?.value.trim() ?? '';
        if (!plain || plain === '***') {
          errors.turnstile_secret_key = isZh
            ? '请输入有效的新 Secret Key（不能为占位符 ***）。'
            : 'Enter a valid Secret Key (cannot be ***).';
        }
      }
      if (draft.turnstile_enabled) {
        if (!draft.turnstile_site_key.trim()) {
          errors.turnstile_site_key = isZh
            ? '开启 Turnstile 时必须填写 Site Key。'
            : 'Site Key is required when Turnstile is enabled.';
        }
        const willHaveSecret =
          !clearSecret && (replaceSecret || Boolean(draft.turnstile_secret_key_set));
        if (!willHaveSecret) {
          errors.turnstile_secret_key = isZh
            ? '开启 Turnstile 时必须配置 Secret Key。'
            : 'Secret Key is required when Turnstile is enabled.';
        }
      }
      return errors;
    },
    [clearSecret, isZh, replaceSecret]
  );

  const computeConflictDiffs = useCallback(
    (latest: AdminLoginSecurity, draft: AdminLoginSecurity): SettingsConflictDiff[] => {
      const diffs: SettingsConflictDiff[] = [];
      const normLatest = normalizeLoginSecurity(latest);
      const normDraft = normalizeLoginSecurity(draft);
      const fields: Array<'turnstile_enabled' | 'turnstile_site_key' | 'passkey_enabled'> = [
        'turnstile_enabled',
        'turnstile_site_key',
        'passkey_enabled',
      ];
      for (const field of fields) {
        if (normLatest[field] !== normDraft[field]) {
          diffs.push({
            field,
            latestValue: normLatest[field],
            draftValue: normDraft[field],
          });
        }
      }
      const localSecretIntent = clearSecret
        ? 'pending_clear'
        : replaceSecret
          ? 'pending_replace'
          : draft.turnstile_secret_key_set;
      if (
        latest.turnstile_secret_key_set !== draft.turnstile_secret_key_set ||
        replaceSecret ||
        clearSecret
      ) {
        diffs.push({
          field: 'turnstile_secret_key_set',
          latestValue: latest.turnstile_secret_key_set,
          draftValue: localSecretIntent,
        });
      }
      return diffs;
    },
    [clearSecret, replaceSecret]
  );

  const rebaseDraft = useCallback(
    (latest: AdminLoginSecurity, currentDraft: AdminLoginSecurity): AdminLoginSecurity => ({
      ...currentDraft,
      version: latest.version,
      turnstile_secret_key_set: latest.turnstile_secret_key_set,
      updated_at: latest.updated_at,
    }),
    []
  );

  const settingsDraft = useSettingsDraft<AdminLoginSecurity>({
    baseline,
    normalize: normalizeLoginSecurity,
    validate: validateDraft,
    computeConflictDiffs,
    rebaseDraft,
    hasExternalDirty: replaceSecret || clearSecret,
    unsavedMessage: isZh
      ? '登录安全设置有未保存更改，确定离开吗？'
      : 'Discard unsaved login security changes?',
    onSave: async ({ draft, expectedVersion }) => {
      const payload: AdminLoginSecurityPatchRequest = {
        expected_version: expectedVersion,
        turnstile_enabled: draft.turnstile_enabled,
        turnstile_site_key: draft.turnstile_site_key.trim(),
        passkey_enabled: draft.passkey_enabled,
      };
      if (clearSecret) {
        payload.clear_turnstile_secret_key = true;
      } else if (replaceSecret) {
        const plain = secretKeyRef.current?.value.trim() ?? '';
        if (plain && plain !== '***') {
          payload.turnstile_secret_key = plain;
        }
      }
      try {
        const saved = await patchJSON<AdminLoginSecurity>('/api/admin/login-security', payload);
        return {
          ...saved,
          version:
            typeof saved.version === 'number' && saved.version > 0
              ? saved.version
              : expectedVersion + 1,
        };
      } catch (error) {
        if (isVersionConflictError<AdminLoginSecurity>(error)) {
          throw new ApiError(error.message, 409, {
            httpStatus: 409,
            kind: 'http',
            code: VERSION_CONFLICT_CODE,
            error: error.error,
            data: {
              current_version: error.data.current_version,
              latest: error.data.latest,
            },
          });
        }
        throw error;
      }
    },
    onSaved: (saved) => {
      clearSecretControls();
      queryClient.setQueryData(queryKeys.admin.loginSecurity, saved);
      void queryClient.invalidateQueries({ queryKey: queryKeys.loginSettings });
      toast.success(text.loginSettings.saved);
    },
    onBaselineSynced: (latest) => {
      queryClient.setQueryData(queryKeys.admin.loginSecurity, latest);
    },
    onError: (error) => {
      toast.error(error instanceof Error ? error.message : text.loginSettings.load_error);
    },
  });

  const handleFieldChange = <K extends 'turnstile_enabled' | 'turnstile_site_key' | 'passkey_enabled'>(
    field: K,
    value: AdminLoginSecurity[K]
  ) => {
    settingsDraft.clearFieldError(field);
    if (field === 'turnstile_enabled') {
      settingsDraft.clearFieldError('turnstile_site_key');
      settingsDraft.clearFieldError('turnstile_secret_key');
    }
    settingsDraft.setDraft((current) => ({ ...current, [field]: value }));
  };

  const handleSecretInputChange = (rawValue: string) => {
    settingsDraft.clearFieldError('turnstile_secret_key');
    const hasValue = Boolean(rawValue.trim());
    setReplaceSecret(hasValue);
    if (hasValue && clearSecret) {
      setClearSecret(false);
    }
  };

  const handleClearSecretToggle = (checked: boolean) => {
    settingsDraft.clearFieldError('turnstile_secret_key');
    if (checked) {
      if (secretKeyRef.current) secretKeyRef.current.value = '';
      setReplaceSecret(false);
    }
    setClearSecret(checked);
  };

  const handleDiscard = () => {
    clearSecretControls();
    settingsDraft.resetDraft();
  };

  const handleReloadLatest = () => {
    clearSecretControls();
    settingsDraft.adoptLatestAndReload();
  };

  const handleRebaseOntoLatest = () => {
    const latest = settingsDraft.conflict?.latest;
    if (latest && !latest.turnstile_secret_key_set && clearSecret) {
      setClearSecret(false);
    }
    settingsDraft.rebaseOntoLatest();
  };

  const scrollToConflictPanel = () => {
    conflictPanelRef.current?.scrollIntoView?.({ block: 'center', behavior: 'smooth' });
  };

  const draft = settingsDraft.draft;
  const currentBaseline = settingsDraft.baseline;
  const clearSecretLabel = isZh
    ? '保存时清空已配置的 Turnstile Secret Key'
    : 'Clear saved Turnstile Secret Key on save';

  return (
    <AdminPageFrame
      title={isZh ? '登录安全' : 'Login Security'}
      description={
        isZh
          ? '统一管理 Turnstile 人机验证与 Passkey 通行密钥登录。所有开关变更仅修改本地草稿，点击保存后统一生效。'
          : 'Manage Turnstile verification and Passkey sign-in in one draft. Switches update local state only until you explicitly save.'
      }
      isLoading={securityQuery.isPending && !draft}
      error={
        securityQuery.isError && !draft
          ? securityQuery.error instanceof Error
            ? securityQuery.error
            : new Error(text.loginSettings.load_error)
          : null
      }
      onRetry={() => void securityQuery.refetch()}
    >
      <div className="rewards-page grid gap-4" id="admin-login-security">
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
                    {isZh ? '登录与人机验证保护' : 'Sign-in & bot protection'}
                  </h2>
                  <span
                    className="rewards-version-badge"
                    data-testid="login-security-version"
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
                              ? `保存冲突：登录安全设置已被其他会话更新至 v${settingsDraft.conflict.currentVersion}`
                              : `Save conflict: login security updated to v${settingsDraft.conflict.currentVersion} elsewhere`}
                          </span>
                        </h3>
                        <p className="settings-conflict-desc">
                          {isZh
                            ? '您的本地草稿已保留（密钥明文绝不回显）。请核对差异后重新加载最新配置，或基于最新基线继续编辑。'
                            : 'Your draft is preserved (plaintext keys are never shown). Reload live values or rebase onto the latest version.'}
                        </p>
                      </div>
                      <div className="settings-conflict-actions">
                        <Button
                          type="button"
                          variant="secondary"
                          size="sm"
                          leadingIcon={<RefreshCw size={13} aria-hidden="true" />}
                          onClick={handleReloadLatest}
                        >
                          {isZh ? '重新加载最新配置' : 'Reload latest'}
                        </Button>
                        <Button
                          type="button"
                          variant="primary"
                          size="sm"
                          onClick={handleRebaseOntoLatest}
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
                              {formatSecurityFieldLabel(diff.field, isZh)}
                            </span>
                            <span className="settings-conflict-diff-col">
                              <small>
                                {isZh
                                  ? `线上最新 (v${settingsDraft.conflict?.currentVersion})`
                                  : `Live (v${settingsDraft.conflict?.currentVersion})`}
                              </small>
                              <code>
                                {formatSecurityFieldValue(diff.field, diff.latestValue, isZh)}
                              </code>
                            </span>
                            <span className="settings-conflict-diff-col">
                              <small>{isZh ? '当前本地草稿' : 'Local draft'}</small>
                              <code>
                                {formatSecurityFieldValue(diff.field, diff.draftValue, isZh)}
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
                {/* 区块 1：Cloudflare Turnstile */}
                <section className="rewards-section">
                  <div className="rewards-section-head">
                    <div className="rewards-section-title-group">
                      <h3 className="rewards-section-title inline-flex items-center gap-1.5">
                        <Shield size={15} aria-hidden="true" />
                        <span>{text.turnstile.title}</span>
                      </h3>
                      <InfoTip wide text={text.turnstile.description} />
                    </div>
                    <span
                      className={`severity-pill ${draft.turnstile_enabled ? 'severity-ok' : 'severity-warning'}`}
                    >
                      {draft.turnstile_enabled ? text.turnstile.enabled : text.turnstile.disabled}
                    </span>
                  </div>

                  <div className="grid gap-4">
                    <div className="toggle-row">
                      <span className="toggle-row-label">
                        {isZh ? '启用 Turnstile 人机验证' : 'Enable Turnstile verification'}
                      </span>
                      <Switch
                        size="sm"
                        data-settings-field="turnstile_enabled"
                        checked={draft.turnstile_enabled}
                        aria-label={isZh ? '启用 Turnstile 人机验证' : 'Enable Turnstile verification'}
                        onCheckedChange={(checked) =>
                          handleFieldChange('turnstile_enabled', checked)
                        }
                      />
                    </div>

                    <div className="grid gap-4 sm:grid-cols-2">
                      <label className="grid min-w-0 gap-1.5">
                        <span className="text-xs font-medium text-[var(--muted)]">
                          {text.turnstile.site_key}
                        </span>
                        <Input
                          data-settings-field="turnstile_site_key"
                          value={draft.turnstile_site_key}
                          placeholder="0x4AAA..."
                          aria-invalid={
                            Boolean(settingsDraft.fieldErrors.turnstile_site_key) || undefined
                          }
                          onChange={(event) =>
                            handleFieldChange('turnstile_site_key', event.target.value)
                          }
                        />
                        {settingsDraft.fieldErrors.turnstile_site_key ? (
                          <span role="alert" className="settings-field-error">
                            {settingsDraft.fieldErrors.turnstile_site_key}
                          </span>
                        ) : null}
                      </label>

                      <div className="grid min-w-0 gap-2">
                        <div className="billing-secret-header">
                          <label
                            htmlFor={secretKeyId}
                            className="text-xs font-medium text-[var(--muted)]"
                          >
                            {text.turnstile.secret_key}
                          </label>
                          <div className="billing-secret-state">
                            {clearSecret ? (
                              <>
                                <Badge size="sm" variant="warning">
                                  {isZh ? '待清空' : 'Pending removal'}
                                </Badge>
                                <button
                                  type="button"
                                  className="billing-secret-undo-btn"
                                  disabled={settingsDraft.isSaving}
                                  onClick={() => handleClearSecretToggle(false)}
                                >
                                  {isZh ? '撤销清空' : 'Undo'}
                                </button>
                              </>
                            ) : currentBaseline.turnstile_secret_key_set ? (
                              <>
                                <Badge size="sm" variant="success">
                                  {isZh ? '已配置' : 'Configured'}
                                </Badge>
                                {replaceSecret ? (
                                  <span className="billing-secret-replace-hint">
                                    {isZh ? '保存后替换' : 'Replace on save'}
                                  </span>
                                ) : null}
                              </>
                            ) : (
                              <Badge size="sm" variant="muted">
                                {isZh ? '未配置' : 'Not set'}
                              </Badge>
                            )}
                          </div>
                        </div>

                        <Input
                          id={secretKeyId}
                          ref={secretKeyRef}
                          data-settings-field="turnstile_secret_key"
                          type="password"
                          autoComplete="new-password"
                          disabled={clearSecret}
                          aria-invalid={
                            Boolean(settingsDraft.fieldErrors.turnstile_secret_key) || undefined
                          }
                          placeholder={
                            currentBaseline.turnstile_secret_key_set
                              ? isZh
                                ? '留空保留当前已配置的 Secret Key'
                                : 'Leave blank to keep existing Secret Key'
                              : '0x4AAA...'
                          }
                          onChange={(event) => handleSecretInputChange(event.target.value)}
                        />

                        {settingsDraft.fieldErrors.turnstile_secret_key ? (
                          <span role="alert" className="settings-field-error">
                            {settingsDraft.fieldErrors.turnstile_secret_key}
                          </span>
                        ) : null}

                        {currentBaseline.turnstile_secret_key_set ? (
                          <div className="billing-secret-clear-row">
                            <span>{clearSecretLabel}</span>
                            <Switch
                              size="sm"
                              aria-label={clearSecretLabel}
                              checked={clearSecret}
                              disabled={replaceSecret || settingsDraft.isSaving}
                              onCheckedChange={handleClearSecretToggle}
                            />
                          </div>
                        ) : null}
                      </div>
                    </div>
                  </div>
                </section>

                {/* 区块 2：Passkey 通行密钥（严禁点击即时发送请求，必须随草稿统一保存） */}
                <section className="rewards-section">
                  <div className="rewards-section-head">
                    <div className="rewards-section-title-group">
                      <h3 className="rewards-section-title inline-flex items-center gap-1.5">
                        <Fingerprint size={15} aria-hidden="true" />
                        <span>{text.passkey.title}</span>
                      </h3>
                      <span className="rewards-section-hint">{text.passkey.description}</span>
                    </div>
                    <span
                      className={`severity-pill ${draft.passkey_enabled ? 'severity-ok' : 'severity-warning'}`}
                    >
                      {draft.passkey_enabled ? text.passkey.enabled : text.passkey.disabled}
                    </span>
                  </div>

                  <div className="toggle-row">
                    <span className="admin-registration-toggle-copy">
                      <span className="toggle-row-label">
                        {isZh ? '启用通行密钥登录（Passkey）' : 'Enable Passkey sign-in'}
                      </span>
                      <span className="admin-registration-toggle-hint">
                        {isZh
                          ? '切换后仅更新当前草稿，点击底部保存按钮后正式生效。'
                          : 'Toggling updates your draft only; click Save below to publish.'}
                      </span>
                    </span>
                    <Switch
                      size="sm"
                      data-settings-field="passkey_enabled"
                      checked={draft.passkey_enabled}
                      aria-label={isZh ? '启用通行密钥登录（Passkey）' : 'Enable Passkey sign-in'}
                      onCheckedChange={(checked) => handleFieldChange('passkey_enabled', checked)}
                    />
                  </div>
                </section>
              </fieldset>
            </form>

            <SettingsSaveBar
              isDirty={settingsDraft.isDirty}
              isSaving={settingsDraft.isSaving}
              conflictVersion={settingsDraft.conflict?.currentVersion ?? null}
              saveError={settingsDraft.saveError}
              saveLabel={isZh ? '保存登录安全设置' : 'Save login security'}
              discardLabel={isZh ? '放弃更改' : 'Discard changes'}
              onDiscard={handleDiscard}
              onSave={() => void settingsDraft.save()}
              onReloadLatest={handleReloadLatest}
              onRebaseLatest={handleRebaseOntoLatest}
              onReviewConflict={scrollToConflictPanel}
            />
          </>
        ) : (
          <div className="panel rewards-config-fallback">
            <Button
              type="button"
              variant="secondary"
              size="sm"
              loading={securityQuery.isFetching}
              onClick={() => void securityQuery.refetch()}
              disabled={securityQuery.isFetching}
            >
              {securityQuery.isError ? text.common.retry : text.common.loading}
            </Button>
          </div>
        )}
      </div>
    </AdminPageFrame>
  );
}
