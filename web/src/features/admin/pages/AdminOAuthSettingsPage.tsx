import { useCallback, useId, useMemo, useRef, useState } from 'react';
import { useMutation, useQuery, useQueryClient } from '@tanstack/react-query';
import {
  AlertTriangle,
  CircleUserRound,
  Clipboard,
  ExternalLink,
  Github,
  Loader2,
  Pencil,
  RefreshCw,
  Save,
  X,
} from 'lucide-react';
import { toast } from 'sonner';
import { api, patchJSON } from '../../../api';
import { ConfirmModal, DialogShell, InfoTip } from '../../../components/shared';
import { Badge, Button, Input, Switch } from '../../../components/ui';
import { useDirtyNavigationGuard } from '../../../hooks/useDirtyNavigationGuard';
import { notifySuccess } from '../../../lib/feedback';
import { isVersionConflictError, type InternalApiSchema } from '../../../lib/openapiClient';
import { queryKeys } from '../../../lib/queryKeys';
import { useText } from '../../../locales';
import { useAppStore } from '../../../store';
import type { OAuthProvider } from '../../../types';
import { AdminPageFrame } from '../components/AdminPageFrame';
import '../../../styles/automation.css';
import '../../../styles/admin.css';
import '../../../styles/admin-rewards.css';

type AdminOAuthProviderPatchRequest = InternalApiSchema<'AdminOAuthProviderPatchRequest'>;

type OAuthEditorDraft = {
  client_id: string;
  redirect_url: string;
  enabled: boolean;
};

type OAuthConflictState = {
  currentVersion: number;
  latest: OAuthProvider;
};

function fallbackCallbackURL(provider: OAuthProvider): string {
  return `${window.location.origin}/api/oauth/${provider.provider}/callback`;
}

function draftFromProvider(provider: OAuthProvider): OAuthEditorDraft {
  return {
    client_id: provider.client_id || '',
    redirect_url: provider.redirect_url || fallbackCallbackURL(provider),
    enabled: Boolean(provider.enabled),
  };
}

function maskClientID(value: string): string {
  const trimmed = value.trim();
  if (!trimmed) return '';
  if (trimmed.length <= 8) return `${trimmed.slice(0, 2)}***${trimmed.slice(-2)}`;
  return `${trimmed.slice(0, 4)}***${trimmed.slice(-4)}`;
}

export function AdminOAuthSettingsPage() {
  const text = useText();
  const isZh = useAppStore((state) => state.language) === 'zh-CN';
  const queryClient = useQueryClient();
  const secretFieldId = useId();
  const clientInputRef = useRef<HTMLInputElement | null>(null);
  // 密钥明文严格仅存于非受控 DOM Ref，不进入 React state 或冲突差异面板。
  const secretInputRef = useRef<HTMLInputElement | null>(null);
  const saveButtonRef = useRef<HTMLButtonElement | null>(null);

  const providersQuery = useQuery({
    queryKey: queryKeys.admin.oauthProviders,
    queryFn: ({ signal }) => api<OAuthProvider[]>('/api/admin/oauth/providers', { signal }),
    retry: false,
    refetchOnMount: 'always',
  });

  const [editingKey, setEditingKey] = useState<string | null>(null);
  const [editorBaseline, setEditorBaseline] = useState<OAuthProvider | null>(null);
  const [draft, setDraft] = useState<OAuthEditorDraft | null>(null);
  const [replaceSecret, setReplaceSecret] = useState(false);
  const [clearSecret, setClearSecret] = useState(false);
  const [conflict, setConflict] = useState<OAuthConflictState | null>(null);
  const [saveError, setSaveError] = useState<string | null>(null);
  const [pendingDiscard, setPendingDiscard] = useState(false);

  const resetSecretInput = useCallback(() => {
    if (secretInputRef.current) {
      secretInputRef.current.value = '';
    }
    setReplaceSecret(false);
    setClearSecret(false);
  }, []);

  const openEditor = (provider: OAuthProvider) => {
    setEditingKey(provider.provider);
    setEditorBaseline(provider);
    setDraft(draftFromProvider(provider));
    setConflict(null);
    setSaveError(null);
    setPendingDiscard(false);
    resetSecretInput();
  };

  const closeEditorImmediately = () => {
    setEditingKey(null);
    setEditorBaseline(null);
    setDraft(null);
    setConflict(null);
    setSaveError(null);
    setPendingDiscard(false);
    resetSecretInput();
  };

  const hasUnsavedDraft = useMemo(() => {
    if (!editingKey || !editorBaseline || !draft) return false;
    const base = draftFromProvider(editorBaseline);
    return (
      draft.client_id.trim() !== base.client_id.trim() ||
      draft.redirect_url.trim() !== base.redirect_url.trim() ||
      draft.enabled !== base.enabled ||
      replaceSecret ||
      clearSecret
    );
  }, [clearSecret, draft, editingKey, editorBaseline, replaceSecret]);

  const updateProvider = useMutation({
    mutationFn: async () => {
      if (!editorBaseline || !draft) {
        throw new Error(text.oauth.load_error);
      }
      const payload: AdminOAuthProviderPatchRequest = {
        expected_version: editorBaseline.version ?? 0,
        client_id: draft.client_id.trim(),
        redirect_url: draft.redirect_url.trim(),
        enabled: draft.enabled,
      };
      if (clearSecret) {
        payload.clear_client_secret = true;
      } else if (replaceSecret) {
        const plain = secretInputRef.current?.value.trim() ?? '';
        if (!plain || plain === '***') {
          throw new Error(
            isZh
              ? '请输入有效的新 Client Secret（不能为占位符 ***）。'
              : 'Enter a valid Client Secret (cannot be ***).'
          );
        }
        payload.client_secret = plain;
      }
      return patchJSON<OAuthProvider>(
        `/api/admin/oauth/providers/${encodeURIComponent(editorBaseline.provider)}`,
        payload
      );
    },
    onSuccess: (updated) => {
      queryClient.setQueryData<OAuthProvider[]>(queryKeys.admin.oauthProviders, (current) =>
        current?.map((item) => (item.provider === updated.provider ? updated : item))
      );
      void queryClient.invalidateQueries({ queryKey: queryKeys.oauthProviders });
      void queryClient.invalidateQueries({ queryKey: queryKeys.loginSettings });
      closeEditorImmediately();
      notifySuccess(text.oauth.saved, { origin: saveButtonRef.current });
    },
    onError: (error) => {
      if (isVersionConflictError<OAuthProvider>(error)) {
        const latest = error.data.latest;
        setConflict({
          currentVersion: error.data.current_version,
          latest,
        });
        setSaveError(null);
        queryClient.setQueryData<OAuthProvider[]>(queryKeys.admin.oauthProviders, (current) =>
          current?.map((item) => (item.provider === latest.provider ? latest : item))
        );
        toast.error(
          isZh
            ? `保存冲突：配置已更新至 v${error.data.current_version}，请核对后重试。`
            : `Save conflict: updated to v${error.data.current_version} elsewhere.`
        );
        return;
      }
      const message = error instanceof Error ? error.message : text.oauth.load_error;
      setSaveError(message);
      toast.error(message);
    },
  });

  useDirtyNavigationGuard(
    hasUnsavedDraft && !updateProvider.isPending,
    text.oauth.unsaved_desc
  );

  const requestCloseEditor = () => {
    if (updateProvider.isPending) return;
    if (hasUnsavedDraft) {
      setPendingDiscard(true);
      return;
    }
    closeEditorImmediately();
  };

  const handleReloadLatestInEditor = () => {
    if (!conflict) return;
    setEditorBaseline(conflict.latest);
    setDraft(draftFromProvider(conflict.latest));
    setConflict(null);
    setSaveError(null);
    resetSecretInput();
  };

  const handleRebaseOntoLatest = () => {
    if (!conflict) return;
    const latestSecretSet = Boolean(
      conflict.latest.client_secret_set ?? Boolean(conflict.latest.client_secret)
    );
    if (!latestSecretSet && clearSecret) {
      setClearSecret(false);
    }
    setEditorBaseline(conflict.latest);
    setConflict(null);
    setSaveError(null);
  };

  const copyCallback = async (value: string, origin: HTMLElement | null) => {
    try {
      await navigator.clipboard.writeText(value);
      notifySuccess(text.common.copied, { origin });
    } catch {
      toast.error(text.common.copyFailed);
    }
  };

  const providerRows = useMemo(() => providersQuery.data || [], [providersQuery.data]);
  const hasStoredSecret = Boolean(
    editorBaseline?.client_secret_set ?? Boolean(editorBaseline?.client_secret)
  );
  const clearSecretLabel = isZh
    ? '保存时清空已配置的 Client Secret'
    : 'Clear saved Client Secret on save';

  const conflictDiffs = useMemo(() => {
    if (!conflict || !draft) return [];
    const latest = conflict.latest;
    const diffs: Array<{ field: string; label: string; latestVal: string; draftVal: string }> = [];
    if ((latest.client_id || '').trim() !== draft.client_id.trim()) {
      diffs.push({
        field: 'client_id',
        label: text.oauth.client_id,
        latestVal: latest.client_id || '—',
        draftVal: draft.client_id.trim() || '—',
      });
    }
    if ((latest.redirect_url || '').trim() !== draft.redirect_url.trim()) {
      diffs.push({
        field: 'redirect_url',
        label: text.oauth.redirect_url,
        latestVal: latest.redirect_url || '—',
        draftVal: draft.redirect_url.trim() || '—',
      });
    }
    if (Boolean(latest.enabled) !== draft.enabled) {
      diffs.push({
        field: 'enabled',
        label: text.common.enabled,
        latestVal: latest.enabled ? text.oauth.enabled : text.oauth.disabled,
        draftVal: draft.enabled ? text.oauth.enabled : text.oauth.disabled,
      });
    }
    const latestSecretSet = Boolean(latest.client_secret_set ?? Boolean(latest.client_secret));
    if (latestSecretSet !== hasStoredSecret || replaceSecret || clearSecret) {
      diffs.push({
        field: 'client_secret_set',
        label: text.oauth.client_secret,
        latestVal: latestSecretSet ? text.oauth.configured : text.oauth.not_configured,
        draftVal: clearSecret
          ? isZh
            ? '待清空'
            : 'Pending removal'
          : replaceSecret
            ? isZh
              ? '待替换新密钥'
              : 'Pending replacement'
            : hasStoredSecret
              ? text.oauth.configured
              : text.oauth.not_configured,
      });
    }
    return diffs;
  }, [clearSecret, conflict, draft, hasStoredSecret, isZh, replaceSecret, text]);

  return (
    <AdminPageFrame
      title={text.oauth.title}
      description={text.oauth.admin_desc}
      isLoading={providersQuery.isLoading && providerRows.length === 0}
      error={
        providersQuery.isError && providerRows.length === 0
          ? providersQuery.error instanceof Error
            ? providersQuery.error
            : new Error(text.oauth.load_error)
          : null
      }
      onRetry={() => void providersQuery.refetch()}
    >
      <div className="admin-oauth-page grid w-full gap-4" id="admin-oauth-settings">
        {providerRows.length === 0 && !providersQuery.isLoading && !providersQuery.isError ? (
          <div className="admin-oauth-state">
            <span>{text.oauth.empty}</span>
          </div>
        ) : null}

        <div className="admin-oauth-grid">
          {providerRows.map((provider) => {
            const callbackURL = provider.redirect_url || fallbackCallbackURL(provider);
            const Icon = provider.provider === 'github' ? Github : CircleUserRound;
            const canTestLogin = Boolean(provider.configured && provider.enabled);
            const testLoginDisabledReason =
              !provider.configured && !provider.enabled
                ? isZh
                  ? '请先配置凭据并启用该登录方式后再测试'
                  : 'Configure credentials and enable this provider before testing'
                : !provider.configured
                  ? isZh
                    ? '请先配置客户端 ID 与密钥后再测试'
                    : 'Configure client ID and secret before testing'
                  : isZh
                    ? '该登录方式当前已禁用，请先启用后再测试'
                    : 'Enable this provider before testing';
            return (
              <div
                className="panel admin-oauth-provider"
                key={provider.provider}
                data-oauth-provider={provider.provider}
              >
                <div className="panel-header admin-panel-header">
                  <div>
                    <h2 className="admin-oauth-provider-title">
                      <span className={`admin-oauth-mark admin-oauth-mark-${provider.provider}`}>
                        <Icon size={18} />
                      </span>
                      <span>{provider.name}</span>
                      <span className="rewards-version-badge">v{provider.version ?? 0}</span>
                    </h2>
                    <p>{provider.auth_url}</p>
                  </div>
                  <div className="table-actions">
                    <span
                      className={`severity-pill ${provider.enabled ? 'severity-ok' : 'severity-warning'}`}
                    >
                      {provider.enabled ? text.oauth.enabled : text.oauth.disabled}
                    </span>
                    <span
                      className={`severity-pill ${provider.configured ? 'severity-ok' : 'severity-critical'}`}
                    >
                      {provider.configured ? text.oauth.configured : text.oauth.not_configured}
                    </span>
                    <button
                      className="btn-secondary"
                      type="button"
                      disabled={updateProvider.isPending}
                      onClick={() => openEditor(provider)}
                      aria-label={`${text.oauth.edit} ${provider.name}`}
                    >
                      <Pencil size={14} aria-hidden="true" />
                      {text.oauth.edit}
                    </button>
                  </div>
                </div>

                <div className="admin-oauth-info">
                  <div className="admin-oauth-info-row">
                    <span className="admin-oauth-info-label">{text.oauth.client_id}</span>
                    <code className="admin-oauth-info-value">
                      {maskClientID(provider.client_id || '') || '-'}
                    </code>
                  </div>
                  <div className="admin-oauth-info-row">
                    <span className="admin-oauth-info-label">{text.oauth.redirect_url}</span>
                    <code className="admin-oauth-info-value">{callbackURL}</code>
                    <button
                      className="btn-ghost"
                      type="button"
                      onClick={(event) => copyCallback(callbackURL, event.currentTarget)}
                      aria-label={text.common.copy}
                    >
                      <Clipboard size={14} aria-hidden="true" />
                      {text.common.copy}
                    </button>
                  </div>
                  <div className="admin-oauth-info-row">
                    <span className="admin-oauth-info-label">{text.oauth.login_entry}</span>
                    <code className="admin-oauth-info-value">{provider.auth_url}</code>
                    {canTestLogin ? (
                      <a
                        className="btn-ghost"
                        href={provider.auth_url}
                        target="_blank"
                        rel="noreferrer"
                        aria-label={text.oauth.open_login}
                      >
                        <ExternalLink size={14} aria-hidden="true" />
                        {text.oauth.open_login}
                      </a>
                    ) : (
                      <button
                        className="btn-ghost"
                        type="button"
                        disabled
                        title={testLoginDisabledReason}
                        aria-label={text.oauth.open_login}
                      >
                        <ExternalLink size={14} aria-hidden="true" />
                        {text.oauth.open_login}
                      </button>
                    )}
                  </div>
                </div>
              </div>
            );
          })}
        </div>
      </div>

      {editingKey && editorBaseline && draft ? (
        <DialogShell
          className="modal-panel admin-oauth-edit-modal"
          titleId="admin-oauth-edit-title"
          descriptionId="admin-oauth-edit-desc"
          onClose={requestCloseEditor}
          closeOnBackdrop={!updateProvider.isPending}
          closeOnEscape={!updateProvider.isPending}
          initialFocusRef={clientInputRef}
        >
          <div className="modal-header">
            <div className="admin-oauth-edit-heading">
              <span className={`admin-oauth-mark admin-oauth-mark-${editorBaseline.provider}`}>
                {editorBaseline.provider === 'github' ? (
                  <Github size={18} />
                ) : (
                  <CircleUserRound size={18} />
                )}
              </span>
              <div>
                <h2 id="admin-oauth-edit-title">
                  {editorBaseline.name}{' '}
                  <span className="rewards-version-badge">v{editorBaseline.version ?? 0}</span>
                </h2>
                <p id="admin-oauth-edit-desc">{editorBaseline.auth_url}</p>
              </div>
            </div>
            <button
              className="icon-btn"
              type="button"
              disabled={updateProvider.isPending}
              onClick={requestCloseEditor}
              aria-label={text.common.close}
            >
              <X size={16} aria-hidden="true" />
            </button>
          </div>

          <form
            className="admin-oauth-edit-body"
            onSubmit={(event) => {
              event.preventDefault();
              if (!updateProvider.isPending && !conflict) {
                updateProvider.mutate();
              }
            }}
          >
            {conflict ? (
              <div
                className="settings-conflict-panel admin-oauth-wide"
                role="alert"
                data-settings-conflict="true"
              >
                <div className="settings-conflict-head">
                  <div>
                    <h3 className="settings-conflict-title">
                      <AlertTriangle size={15} aria-hidden="true" />
                      <span>
                        {isZh
                          ? `保存冲突：${editorBaseline.name} 已更新至 v${conflict.currentVersion}`
                          : `Save conflict: ${editorBaseline.name} updated to v${conflict.currentVersion}`}
                      </span>
                    </h3>
                    <p className="settings-conflict-desc">
                      {isZh
                        ? '本地草稿已保留（密钥明文绝不回显）。请核对差异后重新加载最新配置，或基于最新版本继续编辑。'
                        : 'Your draft is preserved (plaintext secrets are never shown). Reload latest or rebase onto the latest version.'}
                    </p>
                  </div>
                  <div className="settings-conflict-actions">
                    <Button
                      type="button"
                      variant="secondary"
                      size="sm"
                      leadingIcon={<RefreshCw size={13} aria-hidden="true" />}
                      onClick={handleReloadLatestInEditor}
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
                        ? `基于 v${conflict.currentVersion} 继续编辑`
                        : `Rebase onto v${conflict.currentVersion}`}
                    </Button>
                  </div>
                </div>
                {conflictDiffs.length > 0 ? (
                  <div className="settings-conflict-diffs">
                    {conflictDiffs.map((diff) => (
                      <div key={diff.field} className="settings-conflict-diff-row">
                        <span className="settings-conflict-diff-field">{diff.label}</span>
                        <span className="settings-conflict-diff-col">
                          <small>
                            {isZh
                              ? `线上最新 (v${conflict.currentVersion})`
                              : `Live (v${conflict.currentVersion})`}
                          </small>
                          <code>{diff.latestVal}</code>
                        </span>
                        <span className="settings-conflict-diff-col">
                          <small>{isZh ? '当前本地草稿' : 'Local draft'}</small>
                          <code>{diff.draftVal}</code>
                        </span>
                      </div>
                    ))}
                  </div>
                ) : null}
              </div>
            ) : null}

            {saveError && !conflict ? (
              <div className="batch-alert-banner admin-oauth-wide" role="alert">
                <span>{saveError}</span>
              </div>
            ) : null}

            <label className="user-form-field">
              <span>{text.oauth.client_id}</span>
              <Input
                ref={clientInputRef}
                data-settings-field="client_id"
                value={draft.client_id}
                onChange={(event) => {
                  setSaveError(null);
                  setDraft((current) =>
                    current ? { ...current, client_id: event.target.value } : current
                  );
                }}
                placeholder="Iv1..."
              />
            </label>

            <div className="grid gap-1.5">
              <div className="billing-secret-header">
                <label htmlFor={secretFieldId} className="text-xs font-medium text-[var(--muted)]">
                  {text.oauth.client_secret}
                  {hasStoredSecret ? <InfoTip text={text.oauth.secret_hint} /> : null}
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
                        disabled={updateProvider.isPending}
                        onClick={() => setClearSecret(false)}
                      >
                        {isZh ? '撤销清空' : 'Undo'}
                      </button>
                    </>
                  ) : hasStoredSecret ? (
                    <Badge size="sm" variant="success">
                      {isZh ? '已配置' : 'Configured'}
                    </Badge>
                  ) : (
                    <Badge size="sm" variant="muted">
                      {isZh ? '未配置' : 'Not set'}
                    </Badge>
                  )}
                </div>
              </div>
              <Input
                id={secretFieldId}
                ref={secretInputRef}
                data-settings-field="client_secret"
                type="password"
                autoComplete="new-password"
                disabled={clearSecret || updateProvider.isPending}
                placeholder={
                  hasStoredSecret
                    ? isZh
                      ? '留空保留原密钥'
                      : 'Leave blank to keep existing secret'
                    : ''
                }
                onChange={(event) => {
                  setSaveError(null);
                  const hasVal = Boolean(event.target.value.trim());
                  setReplaceSecret(hasVal);
                  if (hasVal && clearSecret) setClearSecret(false);
                }}
              />
              {hasStoredSecret ? (
                <div className="billing-secret-clear-row">
                  <span>{clearSecretLabel}</span>
                  <Switch
                    size="sm"
                    data-settings-field="clear_client_secret"
                    aria-label={clearSecretLabel}
                    checked={clearSecret}
                    disabled={replaceSecret || updateProvider.isPending}
                    onCheckedChange={(checked) => {
                      if (checked) {
                        if (secretInputRef.current) secretInputRef.current.value = '';
                        setReplaceSecret(false);
                      }
                      setClearSecret(checked);
                    }}
                  />
                </div>
              ) : null}
            </div>

            <label className="user-form-field admin-oauth-wide">
              <span>{text.oauth.redirect_url}</span>
              <Input
                data-settings-field="redirect_url"
                value={draft.redirect_url}
                onChange={(event) => {
                  setSaveError(null);
                  setDraft((current) =>
                    current ? { ...current, redirect_url: event.target.value } : current
                  );
                }}
                placeholder={fallbackCallbackURL(editorBaseline)}
              />
            </label>

            <div className="toggle-row admin-oauth-edit-toggle">
              <span className="toggle-row-label">{text.common.enabled}</span>
              <Switch
                size="sm"
                checked={draft.enabled}
                onCheckedChange={(checked) => {
                  setSaveError(null);
                  setDraft((current) => (current ? { ...current, enabled: checked } : current));
                }}
                aria-label={text.common.enabled}
              />
            </div>

            <div className="modal-footer admin-oauth-edit-footer">
              <button
                className="btn-secondary"
                type="button"
                disabled={updateProvider.isPending}
                onClick={requestCloseEditor}
                aria-label={text.common.cancel}
              >
                {text.common.cancel}
              </button>
              <button
                ref={saveButtonRef}
                className="btn-primary"
                type="submit"
                disabled={updateProvider.isPending || Boolean(conflict)}
                aria-label={text.oauth.save}
              >
                {updateProvider.isPending ? (
                  <Loader2 size={16} className="animate-spin" aria-hidden="true" />
                ) : (
                  <Save size={16} aria-hidden="true" />
                )}
                {text.oauth.save}
              </button>
            </div>
          </form>
        </DialogShell>
      ) : null}

      <ConfirmModal
        open={pendingDiscard}
        title={text.oauth.unsaved_title}
        description={text.oauth.unsaved_desc}
        confirmText={text.oauth.discard}
        cancelText={text.common.cancel}
        danger
        onConfirm={closeEditorImmediately}
        onCancel={() => setPendingDiscard(false)}
      />
    </AdminPageFrame>
  );
}
