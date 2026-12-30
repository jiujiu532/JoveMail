import { useEffect, useMemo, useRef, useState } from 'react';
import { useMutation, useQuery, useQueryClient } from '@tanstack/react-query';
import { CircleUserRound, Fingerprint, Github, Plus, Trash2, Unlink } from 'lucide-react';
import { toast } from 'sonner';
import type { User } from '../api';
import { api, patchJSON } from '../api';
import type { MeResponse, OAuthProvider, PublicLoginSettings } from '../types';
import { roleText, useText } from '../locales';
import { useAppStore } from '../store';
import { useSessionUser } from '../hooks/useSessionUser';
import { useDirtyNavigationGuard } from '../hooks/useDirtyNavigationGuard';
import {
  ConfirmModal,
  EmptyState,
  LoadingIndicator,
  SettingsSaveBar,
  UserAvatar,
} from '../components/shared';
import { Button, PageHeader } from '../components/ui';
import { notifySuccess, runDeleteRowsEffect } from '../lib/feedback';
import { queryKeys } from '../lib/queryKeys';
import { registerPasskey, type PasskeyCredentialSummary } from '../lib/passkeys';
import {
  displayName,
  displaySubtitle,
  normalizeNicknameInput,
  validateNicknameInput,
} from '../lib/userDisplay';
import { getAccountSettingsCopy } from './accountSettingsCopy';

type OAuthIdentity = {
  provider: string;
  name: string;
  bound_at: string;
};

export type AccountSettingsPageProps = {
  user?: User | null;
  onNavigateExternal?: (url: string) => void;
};

export function AccountSettingsPage({
  user: propUser,
  onNavigateExternal,
}: AccountSettingsPageProps = {}) {
  const sessionUser = useSessionUser();
  const user = propUser ?? sessionUser ?? null;
  const language = useAppStore((state) => state.language);
  const copy = useMemo(() => getAccountSettingsCopy(language), [language]);

  if (!user) {
    return (
      <div className="automation-page account-settings-page">
        <PageHeader title={copy.pageTitle} hint={copy.pageHint} />
        <EmptyState variant="box" label={copy.noSessionUser} />
      </div>
    );
  }

  return (
    <AccountSettingsContent
      key={user.id}
      user={user}
      onNavigateExternal={onNavigateExternal}
    />
  );
}

function AccountSettingsContent({
  user,
  onNavigateExternal,
}: {
  user: User;
  onNavigateExternal?: (url: string) => void;
}) {
  const queryClient = useQueryClient();
  const text = useText();
  const language = useAppStore((state) => state.language);
  const copy = useMemo(() => getAccountSettingsCopy(language), [language]);
  const feedbackOriginRef = useRef<HTMLElement | null>(null);

  const savedNickname = user.nickname || '';
  const [nicknameDraft, setNicknameDraft] = useState(savedNickname);
  const [nicknameError, setNicknameError] = useState('');
  const [saveError, setSaveError] = useState<string | null>(null);

  const [pendingUnbindProvider, setPendingUnbindProvider] = useState<OAuthProvider | null>(null);
  const [pendingDeletePasskey, setPendingDeletePasskey] = useState<PasskeyCredentialSummary | null>(null);

  // 当服务端资料变化且本地未处于未保存草稿态时同步基线
  const prevSavedNicknameRef = useRef(savedNickname);
  useEffect(() => {
    const prevSaved = prevSavedNicknameRef.current;
    if (prevSaved !== savedNickname) {
      prevSavedNicknameRef.current = savedNickname;
      setNicknameDraft((current) =>
        normalizeNicknameInput(current) === normalizeNicknameInput(prevSaved) ? savedNickname : current
      );
    }
  }, [savedNickname]);

  const isDirty =
    normalizeNicknameInput(nicknameDraft) !== normalizeNicknameInput(savedNickname);

  useDirtyNavigationGuard(isDirty, copy.dirtyGuardMessage);

  const identities = useQuery({
    queryKey: ['user-oauth-identities', user.id],
    queryFn: ({ signal }) => api<OAuthIdentity[]>('/api/user/oauth-identities', { signal }),
    retry: false,
  });

  const providers = useQuery({
    queryKey: queryKeys.oauthProviders,
    queryFn: ({ signal }) => api<OAuthProvider[]>('/api/oauth/providers', { signal }),
    retry: false,
    staleTime: 60_000,
  });

  const loginSettings = useQuery({
    queryKey: queryKeys.loginSettings,
    queryFn: ({ signal }) => api<PublicLoginSettings>('/api/auth/login-settings', { signal }),
    retry: false,
    staleTime: 60_000,
  });

  const passkeys = useQuery({
    queryKey: ['user-passkeys', user.id],
    queryFn: ({ signal }) => api<PasskeyCredentialSummary[]>('/api/user/passkeys', { signal }),
    enabled: Boolean(loginSettings.data?.passkey_enabled),
    retry: false,
  });

  const saveProfile = useMutation({
    mutationFn: () => {
      const validationError = validateNicknameInput(nicknameDraft, {
        required: text.profile.nicknameRequired,
        tooLong: text.profile.nicknameTooLong,
        invalid: text.profile.nicknameInvalid,
      });
      if (validationError) {
        setNicknameError(validationError);
        throw new Error(validationError);
      }
      setSaveError(null);
      return patchJSON<{ user: User }>('/api/user/profile', {
        nickname: normalizeNicknameInput(nicknameDraft),
      });
    },
    onSuccess: (response) => {
      const updatedUser = response.user;
      prevSavedNicknameRef.current = updatedUser.nickname || '';
      setNicknameDraft(updatedUser.nickname || '');
      setNicknameError('');
      setSaveError(null);
      queryClient.setQueryData<MeResponse>(queryKeys.me, (current) =>
        current?.user ? { ...current, user: updatedUser } : current
      );
      void queryClient.invalidateQueries({ queryKey: queryKeys.me });
      notifySuccess(text.profile.nicknameSaved, { origin: feedbackOriginRef.current });
      feedbackOriginRef.current = null;
    },
    onError: (error: Error) => {
      feedbackOriginRef.current = null;
      setSaveError(error.message);
      toast.error(error.message);
    },
  });

  const unbindOAuth = useMutation({
    mutationFn: (provider: string) =>
      api<{ provider: string; unbound: boolean }>(`/api/user/oauth-identities/${provider}`, {
        method: 'DELETE',
      }),
    onSuccess: () => {
      setPendingUnbindProvider(null);
      void queryClient.invalidateQueries({ queryKey: ['user-oauth-identities'] });
      notifySuccess(text.profile.unbound, { origin: feedbackOriginRef.current });
      feedbackOriginRef.current = null;
    },
    onError: (error: Error) => {
      feedbackOriginRef.current = null;
      toast.error(error.message);
    },
  });

  const bindPasskey = useMutation({
    mutationFn: registerPasskey,
    onSuccess: () => {
      void queryClient.invalidateQueries({ queryKey: ['user-passkeys'] });
      notifySuccess(text.profile.passkeyBound, { origin: feedbackOriginRef.current });
      feedbackOriginRef.current = null;
    },
    onError: (error: Error) => {
      feedbackOriginRef.current = null;
      toast.error(error.message);
    },
  });

  const deletePasskey = useMutation({
    mutationFn: (id: number) => api(`/api/user/passkeys/${id}`, { method: 'DELETE' }),
    onSuccess: async (_data, id) => {
      setPendingDeletePasskey(null);
      await runDeleteRowsEffect([`passkey-${id}`]);
      void queryClient.invalidateQueries({ queryKey: ['user-passkeys'] });
      notifySuccess(text.profile.passkeyDeleted, { burst: false });
    },
    onError: (error: Error) => toast.error(error.message),
  });

  const boundProviders = useMemo(
    () => new Set((identities.data || []).map((identity) => identity.provider)),
    [identities.data]
  );
  const availableProviders = useMemo(
    () => (providers.data || []).filter((provider) => provider.configured && provider.enabled),
    [providers.data]
  );
  const loadingProviders = providers.isLoading || identities.isLoading;
  const primaryName = displayName(user);
  const secondaryName = displaySubtitle(user);

  const handleDiscard = () => {
    setNicknameDraft(savedNickname);
    setNicknameError('');
    setSaveError(null);
  };

  const handleSave = () => {
    if (!isDirty || saveProfile.isPending) return;
    saveProfile.mutate();
  };

  const handleBindOAuth = (provider: string) => {
    const bindURL = `/api/oauth/${provider}/login?mode=bind&redirect=${encodeURIComponent('/app/account')}`;
    if (onNavigateExternal) {
      onNavigateExternal(bindURL);
      return;
    }
    window.location.assign(bindURL);
  };

  return (
    <div className="automation-page account-settings-page" data-account-settings-page="true">
      <PageHeader title={copy.pageTitle} hint={copy.pageHint} />

      <div className="mx-auto flex w-full max-w-3xl flex-col gap-0 pb-20">
        {/* 第一节：个人资料 */}
        <section
          className="grid gap-5 py-5"
          aria-labelledby="account-section-profile"
          data-account-section="profile"
        >
          <div className="grid gap-1">
            <h2 id="account-section-profile" className="text-base font-semibold text-[var(--foreground)]">
              {copy.profileSectionTitle}
            </h2>
            <p className="text-xs text-[var(--muted)]">{copy.profileSectionDesc}</p>
          </div>

          <div className="flex flex-wrap items-center gap-4">
            <UserAvatar user={user} className="profile-avatar" />
            <div className="grid min-w-0 gap-1">
              <div className="flex flex-wrap items-center gap-2">
                <span className="truncate text-sm font-semibold text-[var(--foreground)]">
                  {primaryName}
                </span>
                <span className="badge">{roleText(user.role, text)}</span>
                {user.is_root ? <span className="badge strong">{copy.rootBadge}</span> : null}
                <span className={`status-pill ${user.enabled ? 'status-ok' : 'status-bad'}`}>
                  {user.enabled ? copy.statusEnabled : copy.statusDisabled}
                </span>
                {user.email_verified ? (
                  <span className="badge">{copy.verifiedBadge}</span>
                ) : null}
              </div>
              {secondaryName ? (
                <span className="text-xs text-[var(--muted)]">{secondaryName}</span>
              ) : null}
            </div>
          </div>

          <dl className="grid grid-cols-1 gap-x-8 gap-y-3 border-t border-[var(--border)] pt-4 text-sm sm:grid-cols-3">
            <div className="grid gap-0.5">
              <dt className="text-xs text-[var(--muted)]">{copy.emailLabel}</dt>
              <dd className="break-all font-mono text-xs text-[var(--foreground)]">{user.email}</dd>
            </div>
            <div className="grid gap-0.5">
              <dt className="text-xs text-[var(--muted)]">{copy.roleLabel}</dt>
              <dd className="text-xs font-medium text-[var(--foreground)]">
                {roleText(user.role, text)}
              </dd>
            </div>
            <div className="grid gap-0.5">
              <dt className="text-xs text-[var(--muted)]">{copy.statusLabel}</dt>
              <dd className="text-xs font-medium text-[var(--foreground)]">
                {user.enabled ? copy.statusEnabled : copy.statusDisabled}
              </dd>
            </div>
          </dl>

          <form
            className="grid max-w-md gap-2"
            onSubmit={(event) => {
              event.preventDefault();
              handleSave();
            }}
          >
            {!normalizeNicknameInput(savedNickname) ? (
              <p className="text-xs text-[var(--muted)]">{text.profile.completeNicknameDesc}</p>
            ) : null}
            <label className="grid gap-1.5 text-sm" htmlFor="account-nickname-input">
              <span className="text-xs font-medium text-[var(--foreground)]">
                {text.profile.nickname}
              </span>
              <input
                id="account-nickname-input"
                className="input"
                value={nicknameDraft}
                onChange={(event) => {
                  setNicknameDraft(event.target.value);
                  setNicknameError('');
                  setSaveError(null);
                }}
                placeholder={text.profile.nicknamePlaceholder}
                autoComplete="nickname"
                maxLength={80}
                aria-invalid={Boolean(nicknameError)}
              />
            </label>
            {nicknameError ? (
              <span className="field-error" role="alert">
                {nicknameError}
              </span>
            ) : (
              <span className="text-xs text-[var(--muted)]">{copy.nicknameHelp}</span>
            )}
          </form>
        </section>

        {/* 第二节：第三方账号绑定 */}
        <section
          className="grid gap-4 border-t border-[var(--border)] py-6"
          aria-labelledby="account-section-oauth"
          data-account-section="oauth"
        >
          <div className="grid gap-1">
            <h2 id="account-section-oauth" className="text-base font-semibold text-[var(--foreground)]">
              {copy.oauthSectionTitle}
            </h2>
            <p className="text-xs text-[var(--muted)]">{copy.oauthSectionDesc}</p>
          </div>

          {identities.isError || providers.isError ? (
            <EmptyState
              variant="quiet"
              tone="error"
              label={copy.oauthLoadError}
              action={
                <Button
                  type="button"
                  size="sm"
                  variant="secondary"
                  onClick={() => {
                    void identities.refetch();
                    void providers.refetch();
                  }}
                >
                  {text.common.retry}
                </Button>
              }
            />
          ) : loadingProviders ? (
            <p className="profile-empty">
              <LoadingIndicator size={14} label={text.common.loading} />
            </p>
          ) : availableProviders.length === 0 ? (
            <p className="profile-empty">{text.profile.noProviders}</p>
          ) : (
            <div className="divide-y divide-[var(--border)] border-t border-b border-[var(--border)]">
              {availableProviders.map((provider) => {
                const isBound = boundProviders.has(provider.provider);
                const identity = (identities.data || []).find(
                  (item) => item.provider === provider.provider
                );
                const Icon = provider.provider === 'github' ? Github : CircleUserRound;
                const busy =
                  unbindOAuth.isPending && unbindOAuth.variables === provider.provider;

                return (
                  <div
                    key={provider.provider}
                    className="flex flex-wrap items-center justify-between gap-3 py-3"
                    data-oauth-provider={provider.provider}
                  >
                    <div className="flex min-w-0 items-center gap-2.5 text-sm">
                      <Icon size={18} aria-hidden="true" />
                      <span className="font-medium text-[var(--foreground)]">{provider.name}</span>
                      {isBound ? (
                        <span className="status-pill status-ok">{text.profile.bound}</span>
                      ) : null}
                      {identity?.bound_at ? (
                        <span className="text-xs text-[var(--muted)]">
                          {formatAccountDate(identity.bound_at, language)}
                        </span>
                      ) : null}
                    </div>
                    {isBound ? (
                      <Button
                        type="button"
                        size="sm"
                        variant="ghost"
                        disabled={busy}
                        leadingIcon={busy ? <LoadingIndicator size={14} /> : <Unlink size={14} />}
                        onClick={(event) => {
                          feedbackOriginRef.current = event.currentTarget;
                          setPendingUnbindProvider(provider);
                        }}
                      >
                        {text.profile.unbind}
                      </Button>
                    ) : (
                      <Button
                        type="button"
                        size="sm"
                        variant="secondary"
                        leadingIcon={<Icon size={14} />}
                        onClick={() => handleBindOAuth(provider.provider)}
                      >
                        {text.profile.bind}
                      </Button>
                    )}
                  </div>
                );
              })}
            </div>
          )}
        </section>

        {/* 第三节：通行密钥（Passkeys） */}
        <section
          className="grid gap-4 border-t border-[var(--border)] py-6"
          aria-labelledby="account-section-passkeys"
          data-account-section="passkeys"
        >
          <div className="flex flex-wrap items-start justify-between gap-3">
            <div className="grid gap-1">
              <h2
                id="account-section-passkeys"
                className="text-base font-semibold text-[var(--foreground)]"
              >
                {copy.passkeySectionTitle}
              </h2>
              <p className="text-xs text-[var(--muted)]">{copy.passkeySectionDesc}</p>
            </div>
            {loginSettings.data?.passkey_enabled ? (
              <Button
                type="button"
                size="sm"
                variant="secondary"
                disabled={bindPasskey.isPending}
                leadingIcon={bindPasskey.isPending ? <LoadingIndicator size={14} /> : <Plus size={14} />}
                onClick={(event) => {
                  feedbackOriginRef.current = event.currentTarget;
                  bindPasskey.mutate();
                }}
              >
                {text.profile.addPasskey}
              </Button>
            ) : null}
          </div>

          {loginSettings.isLoading ? (
            <p className="profile-empty">
              <LoadingIndicator size={14} label={text.common.loading} />
            </p>
          ) : !loginSettings.data?.passkey_enabled ? (
            <p className="profile-empty">{text.profile.passkeysDisabled}</p>
          ) : passkeys.isError ? (
            <EmptyState
              variant="quiet"
              tone="error"
              label={copy.passkeyLoadError}
              action={
                <Button type="button" size="sm" variant="secondary" onClick={() => void passkeys.refetch()}>
                  {text.common.retry}
                </Button>
              }
            />
          ) : passkeys.isLoading ? (
            <p className="profile-empty">
              <LoadingIndicator size={14} label={text.common.loading} />
            </p>
          ) : (passkeys.data || []).length === 0 ? (
            <p className="profile-empty">{text.profile.noPasskeys}</p>
          ) : (
            <div className="divide-y divide-[var(--border)] border-t border-b border-[var(--border)]">
              {(passkeys.data || []).map((passkey) => {
                const busy = deletePasskey.isPending && deletePasskey.variables === passkey.id;
                const dateLabel = passkey.last_used_at
                  ? `${copy.lastUsedPrefix} · ${formatAccountDate(passkey.last_used_at, language)}`
                  : `${copy.createdPrefix} · ${formatAccountDate(passkey.created_at, language)}`;
                return (
                  <div
                    key={passkey.id}
                    data-row-key={`passkey-${passkey.id}`}
                    className="flex flex-wrap items-center justify-between gap-3 py-3"
                  >
                    <div className="flex min-w-0 items-center gap-2.5 text-sm">
                      <Fingerprint size={18} aria-hidden="true" />
                      <span className="truncate font-medium text-[var(--foreground)]">
                        {passkey.name}
                      </span>
                      <span className="text-xs text-[var(--muted)]">{dateLabel}</span>
                    </div>
                    <Button
                      type="button"
                      size="sm"
                      variant="ghost"
                      disabled={busy}
                      leadingIcon={busy ? <LoadingIndicator size={14} /> : <Trash2 size={14} />}
                      onClick={() => setPendingDeletePasskey(passkey)}
                    >
                      {text.common.delete}
                    </Button>
                  </div>
                );
              })}
            </div>
          )}
        </section>
      </div>

      <SettingsSaveBar
        isDirty={isDirty}
        isSaving={saveProfile.isPending}
        saveError={saveError}
        onDiscard={handleDiscard}
        onSave={handleSave}
      />

      <ConfirmModal
        open={pendingUnbindProvider !== null}
        title={pendingUnbindProvider ? copy.oauthUnbindTitle(pendingUnbindProvider.name) : ''}
        description={pendingUnbindProvider ? copy.oauthUnbindDesc(pendingUnbindProvider.name) : ''}
        danger
        confirmText={copy.oauthUnbindConfirm}
        cancelText={text.common.cancel}
        confirmLoading={unbindOAuth.isPending}
        onConfirm={() => {
          if (!pendingUnbindProvider || unbindOAuth.isPending) return;
          unbindOAuth.mutate(pendingUnbindProvider.provider);
        }}
        onCancel={() => {
          if (unbindOAuth.isPending) return;
          setPendingUnbindProvider(null);
        }}
      />

      <ConfirmModal
        open={pendingDeletePasskey !== null}
        title={pendingDeletePasskey ? copy.passkeyDeleteTitle(pendingDeletePasskey.name) : ''}
        description={pendingDeletePasskey ? copy.passkeyDeleteDesc(pendingDeletePasskey.name) : ''}
        danger
        confirmText={text.common.delete}
        cancelText={text.common.cancel}
        confirmLoading={deletePasskey.isPending}
        onConfirm={() => {
          if (!pendingDeletePasskey || deletePasskey.isPending) return;
          deletePasskey.mutate(pendingDeletePasskey.id);
        }}
        onCancel={() => {
          if (deletePasskey.isPending) return;
          setPendingDeletePasskey(null);
        }}
      />
    </div>
  );
}

function formatAccountDate(value: string | undefined, locale: string) {
  if (!value) return '';
  try {
    return new Intl.DateTimeFormat(locale, { dateStyle: 'medium' }).format(new Date(value));
  } catch {
    return value;
  }
}
