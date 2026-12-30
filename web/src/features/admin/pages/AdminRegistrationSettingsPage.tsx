import { useCallback, useEffect, useId, useMemo, useRef, useState } from 'react';
import { useMutation, useQuery, useQueryClient } from '@tanstack/react-query';
import { AlertTriangle, Mail, RefreshCw, Send, Shield } from 'lucide-react';
import { toast } from 'sonner';
import { ApiError, api, patchJSON, postJSON } from '../../../api';
import {
  InfoTip,
  LoadingIndicator,
  SegmentedTabs,
  SelectDropdown,
  SettingsSaveBar,
} from '../../../components/shared';
import { Badge, Button, Input, Switch } from '../../../components/ui';
import { useSettingsDraft, type SettingsConflictDiff } from '../../../hooks';
import {
  formatDeliveryError,
  isEmailDeliveryDone,
  isEmailDeliveryFailed,
  isEmailDeliveryInProgress,
  isEmailDeliverySucceeded,
} from '../../../lib/emailDelivery';
import { notifySuccess } from '../../../lib/feedback';
import {
  isVersionConflictError,
  VERSION_CONFLICT_CODE,
  type InternalApiSchema,
} from '../../../lib/openapiClient';
import { queryKeys } from '../../../lib/queryKeys';
import { useText } from '../../../locales';
import { useAppStore } from '../../../store';
import type { EmailDelivery, EmailDeliveryStatus } from '../../../types';
import { AdminPageFrame } from '../components/AdminPageFrame';
import '../../../styles/automation.css';
import '../../../styles/admin.css';
import '../../../styles/admin-rewards.css';

export type AdminRegistrationSettings = InternalApiSchema<'AdminRegistrationSettings'>;
type AdminRegistrationSettingsPatchRequest =
  InternalApiSchema<'AdminRegistrationSettingsPatchRequest'>;
type AdminRegistrationTestEmailResponse =
  InternalApiSchema<'AdminRegistrationTestEmailResponse'>;

type RegistrationDraft = {
  version: number;
  registration_open: boolean;
  email_registration_enabled: boolean;
  email_verification_mode: 'internal' | 'smtp';
  internal_sender_prefix: string;
  smtp_host: string;
  smtp_port: string;
  smtp_security: 'none' | 'starttls' | 'tls';
  smtp_username: string;
  smtp_password_set: boolean;
  smtp_from_name: string;
  smtp_from_email: string;
  email_delivery_ready: boolean;
  email_delivery_tested_at?: string | null;
  email_delivery_test_recipient?: string;
  updated_at?: string;
};

type RegistrationFieldKey =
  | 'registration_open'
  | 'email_registration_enabled'
  | 'email_verification_mode'
  | 'internal_sender_prefix'
  | 'smtp_host'
  | 'smtp_port'
  | 'smtp_security'
  | 'smtp_username'
  | 'smtp_password_set'
  | 'smtp_from_name'
  | 'smtp_from_email';

/** 解析并校验 SMTP 端口字符串，保持原有纯函数测试契约。 */
export function parseSMTPPort(raw: string, required: boolean, errorMessage: string): number {
  const trimmed = raw.trim();
  if (!trimmed) {
    if (required) throw new Error(errorMessage);
    return 587;
  }
  if (!/^\d+$/.test(trimmed)) throw new Error(errorMessage);
  const port = Number(trimmed);
  if (!Number.isInteger(port) || port < 1 || port > 65535) throw new Error(errorMessage);
  return port;
}

function isValidSMTPPortInput(raw: string): boolean {
  const trimmed = raw.trim();
  if (!trimmed) return false;
  if (!/^\d+$/.test(trimmed)) return false;
  const port = Number(trimmed);
  return Number.isInteger(port) && port >= 1 && port <= 65535;
}

function toRegistrationDraft(data: AdminRegistrationSettings): RegistrationDraft {
  return {
    version: typeof data.version === 'number' && data.version > 0 ? data.version : 1,
    registration_open: Boolean(data.registration_open),
    email_registration_enabled: Boolean(data.email_registration_enabled),
    email_verification_mode: data.email_verification_mode === 'smtp' ? 'smtp' : 'internal',
    internal_sender_prefix: data.internal_sender_prefix || 'no-reply',
    smtp_host: data.smtp_host || '',
    smtp_port: String(data.smtp_port || 587),
    smtp_security:
      data.smtp_security === 'none' || data.smtp_security === 'tls'
        ? data.smtp_security
        : 'starttls',
    smtp_username: data.smtp_username || '',
    smtp_password_set: Boolean(data.smtp_password_set),
    smtp_from_name: data.smtp_from_name || '',
    smtp_from_email: data.smtp_from_email || '',
    email_delivery_ready: Boolean(data.email_delivery_ready),
    email_delivery_tested_at: data.email_delivery_tested_at ?? null,
    email_delivery_test_recipient: data.email_delivery_test_recipient || '',
    updated_at: data.updated_at,
  };
}

function toRegistrationServer(draft: RegistrationDraft): AdminRegistrationSettings {
  const parsedPort = isValidSMTPPortInput(draft.smtp_port) ? Number(draft.smtp_port.trim()) : 587;
  return {
    version: draft.version,
    registration_open: draft.registration_open,
    email_registration_enabled: draft.email_registration_enabled,
    email_verification_mode: draft.email_verification_mode,
    internal_sender_prefix: draft.internal_sender_prefix.trim() || 'no-reply',
    smtp_host: draft.smtp_host.trim(),
    smtp_port: parsedPort,
    smtp_security: draft.smtp_security,
    smtp_username: draft.smtp_username.trim(),
    smtp_password_set: draft.smtp_password_set,
    smtp_from_name: draft.smtp_from_name.trim(),
    smtp_from_email: draft.smtp_from_email.trim(),
    email_delivery_ready: draft.email_delivery_ready,
    email_delivery_tested_at: draft.email_delivery_tested_at ?? null,
    email_delivery_test_recipient: draft.email_delivery_test_recipient || '',
    updated_at: draft.updated_at,
  };
}

function normalizeRegistrationDraft(draft: RegistrationDraft) {
  return {
    registration_open: Boolean(draft.registration_open),
    email_registration_enabled: Boolean(draft.email_registration_enabled),
    email_verification_mode: draft.email_verification_mode,
    internal_sender_prefix: draft.internal_sender_prefix.trim() || 'no-reply',
    smtp_host: draft.smtp_host.trim(),
    smtp_port: draft.smtp_port.trim(),
    smtp_security: draft.smtp_security,
    smtp_username: draft.smtp_username.trim(),
    smtp_from_name: draft.smtp_from_name.trim(),
    smtp_from_email: draft.smtp_from_email.trim(),
  };
}

function registrationTestKey(
  draft: RegistrationDraft,
  secretMarker: string
): string {
  return JSON.stringify([
    draft.email_verification_mode,
    draft.internal_sender_prefix.trim() || 'no-reply',
    draft.smtp_host.trim(),
    draft.smtp_port.trim(),
    draft.smtp_security,
    draft.smtp_username.trim(),
    secretMarker,
    draft.smtp_from_name.trim(),
    draft.smtp_from_email.trim(),
  ]);
}

function formatRegistrationFieldLabel(field: string, isZh: boolean): string {
  const labels: Record<RegistrationFieldKey, [string, string]> = {
    registration_open: ['开放新用户注册', 'Open registration'],
    email_registration_enabled: ['邮箱密码注册', 'Email registration'],
    email_verification_mode: ['发信方式', 'Delivery mode'],
    internal_sender_prefix: ['站内发件前缀', 'Internal sender prefix'],
    smtp_host: ['SMTP 主机', 'SMTP host'],
    smtp_port: ['SMTP 端口', 'SMTP port'],
    smtp_security: ['SMTP 加密方式', 'SMTP security'],
    smtp_username: ['SMTP 用户名', 'SMTP username'],
    smtp_password_set: ['SMTP 密码状态', 'SMTP password status'],
    smtp_from_name: ['发件人名称', 'From name'],
    smtp_from_email: ['发件人邮箱', 'From email'],
  };
  const found = labels[field as RegistrationFieldKey];
  return found ? (isZh ? found[0] : found[1]) : field;
}

function formatRegistrationFieldValue(field: string, value: unknown, isZh: boolean): string {
  if (field === 'smtp_password_set') {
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

export function AdminRegistrationSettingsPage() {
  const text = useText();
  const isZh = useAppStore((state) => state.language) === 'zh-CN';
  const queryClient = useQueryClient();
  const smtpPasswordId = useId();
  const conflictPanelRef = useRef<HTMLDivElement | null>(null);
  // SMTP 密码明文仅存于非受控 DOM Ref 中，绝不进入 React state 或冲突差异面板。
  const smtpPasswordRef = useRef<HTMLInputElement>(null);

  const [replacePassword, setReplacePassword] = useState(false);
  const [clearPassword, setClearPassword] = useState(false);
  const [secretChangeNonce, setSecretChangeNonce] = useState(0);
  const [testRecipient, setTestRecipient] = useState('');
  const [lastTestedKey, setLastTestedKey] = useState('');
  const [testDeliveryId, setTestDeliveryId] = useState<EmailDelivery['id'] | null>(null);
  const [testDeliverySnapshot, setTestDeliverySnapshot] = useState<{
    status?: EmailDeliveryStatus;
    error?: string;
  }>({});
  const [testDeliveryKey, setTestDeliveryKey] = useState('');
  const completedTestDeliveryRef = useRef('');

  const settingsQuery = useQuery({
    queryKey: queryKeys.admin.registrationSettings,
    queryFn: ({ signal }) =>
      api<AdminRegistrationSettings>('/api/admin/registration-settings', { signal }),
    retry: false,
    refetchOnMount: 'always',
  });

  const testDelivery = useQuery({
    queryKey: queryKeys.admin.registrationEmailDelivery(testDeliveryId),
    queryFn: ({ signal }) =>
      api<EmailDelivery>(`/api/email-deliveries/${encodeURIComponent(String(testDeliveryId))}`, {
        signal,
      }),
    enabled: testDeliveryId !== null,
    retry: false,
    refetchInterval: (query) =>
      isEmailDeliveryInProgress(query.state.data?.status) ? 2000 : false,
  });

  const baseline = useMemo<RegistrationDraft | null>(
    () => (settingsQuery.data ? toRegistrationDraft(settingsQuery.data) : null),
    [settingsQuery.data]
  );

  const clearSecretControls = useCallback(() => {
    if (smtpPasswordRef.current) {
      smtpPasswordRef.current.value = '';
    }
    setReplacePassword(false);
    setClearPassword(false);
    setSecretChangeNonce((n) => n + 1);
  }, []);

  const currentSecretMarker = useMemo(() => {
    if (clearPassword) return 'cleared';
    if (replacePassword) return `replaced:${secretChangeNonce}`;
    return 'unchanged';
  }, [clearPassword, replacePassword, secretChangeNonce]);

  const validateDraft = useCallback(
    (draft: RegistrationDraft): Record<string, string> => {
      const errors: Record<string, string> = {};
      if (draft.email_verification_mode === 'smtp') {
        if (!draft.smtp_host.trim()) {
          errors.smtp_host = isZh ? 'SMTP 模式下必须填写服务器主机。' : 'SMTP host is required in SMTP mode.';
        }
        if (!isValidSMTPPortInput(draft.smtp_port)) {
          errors.smtp_port = text.loginSettings.smtpPortInvalid;
        }
        if (!draft.smtp_from_email.trim().includes('@')) {
          errors.smtp_from_email = isZh
            ? 'SMTP 模式下必须填写合法发件人邮箱。'
            : 'A valid sender email is required in SMTP mode.';
        }
      }
      if (replacePassword && !clearPassword) {
        const plain = smtpPasswordRef.current?.value.trim() ?? '';
        if (!plain || plain === '***') {
          errors.smtp_password = isZh
            ? '请输入有效的新 SMTP 密码（不能为占位符 ***）。'
            : 'Enter a valid SMTP password (cannot be ***).';
        }
      }
      return errors;
    },
    [clearPassword, isZh, replacePassword, text.loginSettings.smtpPortInvalid]
  );

  const computeConflictDiffs = useCallback(
    (latest: RegistrationDraft, draft: RegistrationDraft): SettingsConflictDiff[] => {
      const diffs: SettingsConflictDiff[] = [];
      const normLatest = normalizeRegistrationDraft(latest);
      const normDraft = normalizeRegistrationDraft(draft);
      const fields: Array<keyof ReturnType<typeof normalizeRegistrationDraft>> = [
        'registration_open',
        'email_registration_enabled',
        'email_verification_mode',
        'internal_sender_prefix',
        'smtp_host',
        'smtp_port',
        'smtp_security',
        'smtp_username',
        'smtp_from_name',
        'smtp_from_email',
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
      const localSecretIntent = clearPassword
        ? 'pending_clear'
        : replacePassword
          ? 'pending_replace'
          : draft.smtp_password_set;
      if (latest.smtp_password_set !== draft.smtp_password_set || replacePassword || clearPassword) {
        diffs.push({
          field: 'smtp_password_set',
          latestValue: latest.smtp_password_set,
          draftValue: localSecretIntent,
        });
      }
      return diffs;
    },
    [clearPassword, replacePassword]
  );

  const rebaseDraft = useCallback(
    (latest: RegistrationDraft, currentDraft: RegistrationDraft): RegistrationDraft => ({
      ...currentDraft,
      version: latest.version,
      smtp_password_set: latest.smtp_password_set,
      email_delivery_ready: latest.email_delivery_ready,
      email_delivery_tested_at: latest.email_delivery_tested_at,
      email_delivery_test_recipient: latest.email_delivery_test_recipient,
      updated_at: latest.updated_at,
    }),
    []
  );

  const settingsDraft = useSettingsDraft<RegistrationDraft>({
    baseline,
    normalize: normalizeRegistrationDraft,
    validate: validateDraft,
    computeConflictDiffs,
    rebaseDraft,
    hasExternalDirty: replacePassword || clearPassword,
    unsavedMessage: isZh
      ? '注册与发信设置有未保存更改，确定离开吗？'
      : 'Discard unsaved registration and email settings?',
    onSave: async ({ draft, expectedVersion }) => {
      const payload: AdminRegistrationSettingsPatchRequest = {
        expected_version: expectedVersion,
        registration_open: draft.registration_open,
        email_registration_enabled: draft.email_registration_enabled,
        email_verification_mode: draft.email_verification_mode,
        internal_sender_prefix: draft.internal_sender_prefix.trim() || 'no-reply',
        smtp_host: draft.smtp_host.trim(),
        smtp_port: parseSMTPPort(
          draft.smtp_port,
          draft.email_verification_mode === 'smtp',
          text.loginSettings.smtpPortInvalid
        ),
        smtp_security: draft.smtp_security,
        smtp_username: draft.smtp_username.trim(),
        smtp_from_name: draft.smtp_from_name.trim(),
        smtp_from_email: draft.smtp_from_email.trim(),
      };
      if (clearPassword) {
        payload.clear_smtp_password = true;
      } else if (replacePassword) {
        const plain = smtpPasswordRef.current?.value.trim() ?? '';
        if (plain && plain !== '***') {
          payload.smtp_password = plain;
        }
      }
      try {
        const saved = await patchJSON<AdminRegistrationSettings>(
          '/api/admin/registration-settings',
          payload
        );
        return toRegistrationDraft(saved);
      } catch (error) {
        if (isVersionConflictError<AdminRegistrationSettings>(error)) {
          throw new ApiError(error.message, 409, {
            httpStatus: 409,
            kind: 'http',
            code: VERSION_CONFLICT_CODE,
            error: error.error,
            data: {
              current_version: error.data.current_version,
              latest: toRegistrationDraft(error.data.latest),
            },
          });
        }
        throw error;
      }
    },
    onSaved: (savedDraft) => {
      clearSecretControls();
      queryClient.setQueryData(
        queryKeys.admin.registrationSettings,
        toRegistrationServer(savedDraft)
      );
      void queryClient.invalidateQueries({ queryKey: queryKeys.loginSettings });
      toast.success(text.loginSettings.saved);
    },
    onBaselineSynced: (latestDraft) => {
      queryClient.setQueryData(
        queryKeys.admin.registrationSettings,
        toRegistrationServer(latestDraft)
      );
    },
    onError: (error) => {
      toast.error(error instanceof Error ? error.message : text.loginSettings.load_error);
    },
  });

  const draft = settingsDraft.draft;
  const currentBaseline = settingsDraft.baseline;

  const currentFormKey = useMemo(
    () => (draft ? registrationTestKey(draft, currentSecretMarker) : ''),
    [currentSecretMarker, draft]
  );
  const baselineFormKey = useMemo(
    () => (currentBaseline ? registrationTestKey(currentBaseline, 'unchanged') : ''),
    [currentBaseline]
  );

  const testDeliveryAppliesToCurrentForm = Boolean(
    currentFormKey && testDeliveryKey === currentFormKey
  );
  const testDeliveryStatus = testDeliveryAppliesToCurrentForm
    ? testDelivery.isError
      ? undefined
      : (testDelivery.data?.status || testDeliverySnapshot.status)
    : undefined;
  const testDeliveryError = testDeliveryAppliesToCurrentForm
    ? testDelivery.data?.error || testDeliverySnapshot.error
    : undefined;
  const testDeliveryInProgress = isEmailDeliveryInProgress(testDeliveryStatus);
  const testDeliveryFailed = isEmailDeliveryFailed(testDeliveryStatus);
  const testDeliveryStatusLoadError = testDeliveryAppliesToCurrentForm && testDelivery.isError;

  const currentFormEmailTested = Boolean(
    (currentFormKey && lastTestedKey === currentFormKey) ||
      (currentBaseline?.email_delivery_ready && currentFormKey === baselineFormKey)
  );

  useEffect(() => {
    const delivery = testDelivery.data;
    if (!delivery || !isEmailDeliveryDone(delivery.status)) return;
    const deliveryKey = String(delivery.id);
    if (completedTestDeliveryRef.current === deliveryKey) return;
    completedTestDeliveryRef.current = deliveryKey;

    if (isEmailDeliverySucceeded(delivery.status)) {
      setLastTestedKey(testDeliveryKey);
      void queryClient.invalidateQueries({ queryKey: queryKeys.admin.registrationSettings });
      void queryClient.invalidateQueries({ queryKey: queryKeys.loginSettings });
      notifySuccess(text.loginSettings.testEmailSent);
    } else {
      toast.error(delivery.error || text.loginSettings.emailDeliveryFailed);
    }
  }, [
    queryClient,
    testDelivery.data,
    testDeliveryKey,
    text.loginSettings.emailDeliveryFailed,
    text.loginSettings.testEmailSent,
  ]);

  const testEmail = useMutation({
    mutationFn: () => {
      if (!draft) throw new Error(text.loginSettings.load_error);
      const recipient = testRecipient.trim();
      if (!recipient) throw new Error(text.loginSettings.testEmailRequired);
      const settingsPayload: Record<string, unknown> = {
        registration_open: draft.registration_open,
        email_registration_enabled: draft.email_registration_enabled,
        email_verification_mode: draft.email_verification_mode,
        internal_sender_prefix: draft.internal_sender_prefix.trim() || 'no-reply',
        smtp_host: draft.smtp_host.trim(),
        smtp_port: parseSMTPPort(
          draft.smtp_port,
          draft.email_verification_mode === 'smtp',
          text.loginSettings.smtpPortInvalid
        ),
        smtp_security: draft.smtp_security,
        smtp_username: draft.smtp_username.trim(),
        smtp_from_name: draft.smtp_from_name.trim(),
        smtp_from_email: draft.smtp_from_email.trim(),
      };
      if (clearPassword) {
        settingsPayload.clear_smtp_password = true;
      } else if (replacePassword) {
        const plain = smtpPasswordRef.current?.value.trim() ?? '';
        if (plain && plain !== '***') {
          settingsPayload.smtp_password = plain;
        }
      }
      return postJSON<AdminRegistrationTestEmailResponse>(
        '/api/admin/registration-settings/test-email',
        { recipient, settings: settingsPayload }
      );
    },
    onSuccess: (res) => {
      const testedKey = draft ? registrationTestKey(draft, currentSecretMarker) : '';
      setTestDeliveryId(res.delivery_id ?? null);
      setTestDeliverySnapshot({
        status: res.email_delivery_status,
        error: res.email_delivery_error,
      });
      setTestDeliveryKey(testedKey);
      completedTestDeliveryRef.current = isEmailDeliveryDone(res.email_delivery_status)
        ? String(res.delivery_id ?? '')
        : '';
      const hasDeliveryResult =
        res.delivery_id !== undefined ||
        res.email_delivery_status !== undefined ||
        res.sent !== undefined;
      if (!hasDeliveryResult || res.sent || isEmailDeliverySucceeded(res.email_delivery_status)) {
        setLastTestedKey(testedKey);
        notifySuccess(text.loginSettings.testEmailSent);
      } else if (isEmailDeliveryFailed(res.email_delivery_status)) {
        toast.error(res.email_delivery_error || text.loginSettings.emailDeliveryFailed);
      } else {
        notifySuccess(text.loginSettings.testEmailQueued);
      }
    },
    onError: (error) => {
      toast.error(error instanceof Error ? error.message : text.loginSettings.emailDeliveryFailed);
    },
  });

  const handleFieldChange = <K extends keyof RegistrationDraft>(
    field: K,
    value: RegistrationDraft[K]
  ) => {
    settingsDraft.clearFieldError(String(field));
    settingsDraft.setDraft((current) => ({ ...current, [field]: value }));
  };

  const handleSecretInputChange = (rawValue: string) => {
    settingsDraft.clearFieldError('smtp_password');
    const hasValue = Boolean(rawValue.trim());
    setReplacePassword(hasValue);
    if (hasValue && clearPassword) {
      setClearPassword(false);
    }
    setSecretChangeNonce((n) => n + 1);
  };

  const handleClearPasswordToggle = (checked: boolean) => {
    settingsDraft.clearFieldError('smtp_password');
    if (checked) {
      if (smtpPasswordRef.current) smtpPasswordRef.current.value = '';
      setReplacePassword(false);
    }
    setClearPassword(checked);
    setSecretChangeNonce((n) => n + 1);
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
    if (latest && !latest.smtp_password_set && clearPassword) {
      setClearPassword(false);
      setSecretChangeNonce((n) => n + 1);
    }
    settingsDraft.rebaseOntoLatest();
  };

  const scrollToConflictPanel = () => {
    conflictPanelRef.current?.scrollIntoView?.({ block: 'center', behavior: 'smooth' });
  };

  const smtpPortValidationError =
    draft && draft.email_verification_mode === 'smtp' && !isValidSMTPPortInput(draft.smtp_port)
      ? text.loginSettings.smtpPortInvalid
      : '';

  const registrationStatusLabel = !draft?.registration_open
    ? text.loginSettings.registrationClosed
    : draft.email_registration_enabled
      ? currentFormEmailTested
        ? text.loginSettings.registrationOpen
        : text.loginSettings.emailDeliveryNotReady
      : text.loginSettings.registrationThirdPartyOnly;
  const registrationStatusClass =
    draft?.registration_open && draft.email_registration_enabled
      ? currentFormEmailTested
        ? 'severity-ok'
        : 'severity-critical'
      : 'severity-warning';

  const clearPasswordLabel = isZh ? '保存时清空已配置的 SMTP 密码' : 'Clear saved SMTP password on save';

  return (
    <AdminPageFrame
      title={text.loginSettings.registrationTitle}
      description={text.loginSettings.registrationDesc}
      isLoading={settingsQuery.isPending && !draft}
      error={
        settingsQuery.isError && !draft
          ? settingsQuery.error instanceof Error
            ? settingsQuery.error
            : new Error(text.loginSettings.load_error)
          : null
      }
      onRetry={() => void settingsQuery.refetch()}
    >
      <div className="rewards-page grid gap-4" id="admin-registration-settings">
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
                    {isZh ? '注册开放与验证发信' : 'Registration & verification email'}
                  </h2>
                  <InfoTip wide text={text.loginSettings.registrationDesc} />
                  <span
                    className="rewards-version-badge"
                    data-testid="registration-settings-version"
                  >
                    v{currentBaseline.version}
                  </span>
                </div>
                <div className="rewards-card-header-right">
                  <span className={`severity-pill ${registrationStatusClass}`}>
                    {registrationStatusLabel}
                  </span>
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
                              ? `保存冲突：注册设置已被其他会话更新至 v${settingsDraft.conflict.currentVersion}`
                              : `Save conflict: registration settings updated to v${settingsDraft.conflict.currentVersion} elsewhere`}
                          </span>
                        </h3>
                        <p className="settings-conflict-desc">
                          {isZh
                            ? '您的本地草稿已保留（密钥明文绝不在差异中回显）。请核对差异后选择重新加载最新配置，或基于最新基线继续编辑。'
                            : 'Your draft is preserved (plaintext secrets are never shown). Reload live values or rebase onto the latest version.'}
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
                              {formatRegistrationFieldLabel(diff.field, isZh)}
                            </span>
                            <span className="settings-conflict-diff-col">
                              <small>
                                {isZh
                                  ? `线上最新 (v${settingsDraft.conflict?.currentVersion})`
                                  : `Live (v${settingsDraft.conflict?.currentVersion})`}
                              </small>
                              <code>
                                {formatRegistrationFieldValue(diff.field, diff.latestValue, isZh)}
                              </code>
                            </span>
                            <span className="settings-conflict-diff-col">
                              <small>{isZh ? '当前本地草稿' : 'Local draft'}</small>
                              <code>
                                {formatRegistrationFieldValue(diff.field, diff.draftValue, isZh)}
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
                {/* 区块 1：注册开放开关 */}
                <section className="rewards-section">
                  <div className="rewards-section-head">
                    <div className="rewards-section-title-group">
                      <h3 className="rewards-section-title">
                        {isZh ? '注册开放策略' : 'Registration policy'}
                      </h3>
                    </div>
                  </div>

                  <div className="admin-registration-note">
                    <Shield size={16} aria-hidden="true" />
                    <p>{text.loginSettings.registrationPolicyNote}</p>
                  </div>

                  <div className="grid gap-3">
                    <div className="toggle-row">
                      <span className="admin-registration-toggle-copy">
                        <span className="toggle-row-label">
                          {text.loginSettings.registrationOpenLabel}
                        </span>
                        <span className="admin-registration-toggle-hint">
                          {text.loginSettings.registrationOpenHint}
                        </span>
                      </span>
                      <Switch
                        size="sm"
                        data-settings-field="registration_open"
                        checked={draft.registration_open}
                        onCheckedChange={(checked) =>
                          handleFieldChange('registration_open', checked)
                        }
                        aria-label={text.loginSettings.registrationOpenLabel}
                      />
                    </div>

                    <div className="toggle-row">
                      <span className="admin-registration-toggle-copy">
                        <span className="toggle-row-label">
                          {text.loginSettings.emailRegistrationLabel}
                        </span>
                        <span className="admin-registration-toggle-hint">
                          {text.loginSettings.emailRegistrationHint}
                        </span>
                      </span>
                      <Switch
                        size="sm"
                        data-settings-field="email_registration_enabled"
                        checked={draft.email_registration_enabled}
                        onCheckedChange={(checked) => {
                          if (checked && !currentFormEmailTested) {
                            toast.error(text.loginSettings.testEmailBeforeEnable);
                            return;
                          }
                          handleFieldChange('email_registration_enabled', checked);
                        }}
                        aria-label={text.loginSettings.emailRegistrationLabel}
                      />
                    </div>
                  </div>
                </section>

                {/* 区块 2：验证发信通道 */}
                <section className="rewards-section">
                  <div className="rewards-section-head">
                    <div className="rewards-section-title-group">
                      <h3 className="rewards-section-title">
                        {text.loginSettings.emailVerificationMode}
                      </h3>
                    </div>
                  </div>

                  <div className="grid gap-4">
                    <div>
                      <SegmentedTabs
                        variant="solid"
                        size="sm"
                        value={draft.email_verification_mode}
                        ariaLabel={text.loginSettings.emailVerificationMode}
                        items={[
                          {
                            value: 'internal',
                            label: text.loginSettings.internalSender,
                            icon: <Mail size={14} aria-hidden="true" />,
                          },
                          {
                            value: 'smtp',
                            label: text.loginSettings.smtpSender,
                            icon: <Send size={14} aria-hidden="true" />,
                          },
                        ]}
                        onValueChange={(nextMode) =>
                          handleFieldChange(
                            'email_verification_mode',
                            nextMode === 'smtp' ? 'smtp' : 'internal'
                          )
                        }
                      />
                    </div>

                    {draft.email_verification_mode === 'internal' ? (
                      <div className="grid gap-2 sm:max-w-md">
                        <label className="grid gap-1.5">
                          <span className="text-xs font-medium text-[var(--muted)]">
                            {text.loginSettings.internalSenderPrefix}
                          </span>
                          <Input
                            data-settings-field="internal_sender_prefix"
                            value={draft.internal_sender_prefix}
                            placeholder="no-reply"
                            onChange={(event) =>
                              handleFieldChange('internal_sender_prefix', event.target.value)
                            }
                          />
                        </label>
                        <p className="text-xs text-[var(--muted)]">
                          {text.loginSettings.internalSenderHint}
                        </p>
                      </div>
                    ) : (
                      <div className="grid gap-4 sm:grid-cols-2">
                        <label className="grid min-w-0 gap-1.5">
                          <span className="text-xs font-medium text-[var(--muted)]">
                            {text.loginSettings.smtpHost}
                          </span>
                          <Input
                            data-settings-field="smtp_host"
                            value={draft.smtp_host}
                            placeholder="smtp.example.com"
                            aria-invalid={Boolean(settingsDraft.fieldErrors.smtp_host) || undefined}
                            onChange={(event) => handleFieldChange('smtp_host', event.target.value)}
                          />
                          {settingsDraft.fieldErrors.smtp_host ? (
                            <span role="alert" className="settings-field-error">
                              {settingsDraft.fieldErrors.smtp_host}
                            </span>
                          ) : null}
                        </label>

                        <label className="grid min-w-0 gap-1.5">
                          <span className="text-xs font-medium text-[var(--muted)]">
                            {text.loginSettings.smtpPort}
                          </span>
                          <Input
                            data-settings-field="smtp_port"
                            inputMode="numeric"
                            value={draft.smtp_port}
                            placeholder="587"
                            aria-invalid={
                              Boolean(smtpPortValidationError || settingsDraft.fieldErrors.smtp_port) ||
                              undefined
                            }
                            onChange={(event) => handleFieldChange('smtp_port', event.target.value)}
                          />
                          {smtpPortValidationError || settingsDraft.fieldErrors.smtp_port ? (
                            <span role="alert" className="settings-field-error">
                              {smtpPortValidationError || settingsDraft.fieldErrors.smtp_port}
                            </span>
                          ) : null}
                        </label>

                        <div className="grid min-w-0 gap-1.5">
                          <span className="text-xs font-medium text-[var(--muted)]">
                            {text.loginSettings.smtpSecurity}
                          </span>
                          <SelectDropdown
                            className="form-select-dropdown"
                            value={draft.smtp_security}
                            ariaLabel={text.loginSettings.smtpSecurity}
                            onChange={(value) =>
                              handleFieldChange(
                                'smtp_security',
                                value as RegistrationDraft['smtp_security']
                              )
                            }
                            options={[
                              { value: 'none', label: text.loginSettings.smtpSecurityNone },
                              { value: 'starttls', label: text.loginSettings.smtpSecurityStarttls },
                              { value: 'tls', label: text.loginSettings.smtpSecurityTls },
                            ]}
                          />
                        </div>

                        <label className="grid min-w-0 gap-1.5">
                          <span className="text-xs font-medium text-[var(--muted)]">
                            {text.loginSettings.smtpUsername}
                          </span>
                          <Input
                            data-settings-field="smtp_username"
                            value={draft.smtp_username}
                            autoComplete="username"
                            onChange={(event) =>
                              handleFieldChange('smtp_username', event.target.value)
                            }
                          />
                        </label>

                        <div className="grid min-w-0 gap-2 sm:col-span-2">
                          <div className="billing-secret-header">
                            <label
                              htmlFor={smtpPasswordId}
                              className="text-xs font-medium text-[var(--muted)]"
                            >
                              {text.loginSettings.smtpPassword}
                            </label>
                            <div className="billing-secret-state">
                              {clearPassword ? (
                                <>
                                  <Badge size="sm" variant="warning">
                                    {isZh ? '待清空' : 'Pending removal'}
                                  </Badge>
                                  <button
                                    type="button"
                                    className="billing-secret-undo-btn"
                                    disabled={settingsDraft.isSaving}
                                    onClick={() => handleClearPasswordToggle(false)}
                                  >
                                    {isZh ? '撤销清空' : 'Undo'}
                                  </button>
                                </>
                              ) : currentBaseline.smtp_password_set ? (
                                <>
                                  <Badge size="sm" variant="success">
                                    {isZh ? '已配置' : 'Configured'}
                                  </Badge>
                                  {replacePassword ? (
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
                            id={smtpPasswordId}
                            ref={smtpPasswordRef}
                            data-settings-field="smtp_password"
                            type="password"
                            autoComplete="new-password"
                            disabled={clearPassword}
                            placeholder={
                              currentBaseline.smtp_password_set
                                ? isZh
                                  ? '留空保留当前已配置的 SMTP 密码'
                                  : 'Leave blank to keep existing SMTP password'
                                : isZh
                                  ? '输入 SMTP 认证密码'
                                  : 'Enter SMTP password'
                            }
                            onChange={(event) => handleSecretInputChange(event.target.value)}
                          />
                          {settingsDraft.fieldErrors.smtp_password ? (
                            <span role="alert" className="settings-field-error">
                              {settingsDraft.fieldErrors.smtp_password}
                            </span>
                          ) : null}
                          {currentBaseline.smtp_password_set ? (
                            <div className="billing-secret-clear-row">
                              <span>{clearPasswordLabel}</span>
                              <Switch
                                size="sm"
                                aria-label={clearPasswordLabel}
                                checked={clearPassword}
                                disabled={replacePassword || settingsDraft.isSaving}
                                onCheckedChange={handleClearPasswordToggle}
                              />
                            </div>
                          ) : null}
                        </div>

                        <label className="grid min-w-0 gap-1.5">
                          <span className="text-xs font-medium text-[var(--muted)]">
                            {text.loginSettings.smtpFromName}
                          </span>
                          <Input
                            data-settings-field="smtp_from_name"
                            value={draft.smtp_from_name}
                            onChange={(event) =>
                              handleFieldChange('smtp_from_name', event.target.value)
                            }
                          />
                        </label>

                        <label className="grid min-w-0 gap-1.5">
                          <span className="text-xs font-medium text-[var(--muted)]">
                            {text.loginSettings.smtpFromEmail}
                          </span>
                          <Input
                            data-settings-field="smtp_from_email"
                            type="email"
                            value={draft.smtp_from_email}
                            aria-invalid={
                              Boolean(settingsDraft.fieldErrors.smtp_from_email) || undefined
                            }
                            onChange={(event) =>
                              handleFieldChange('smtp_from_email', event.target.value)
                            }
                          />
                          {settingsDraft.fieldErrors.smtp_from_email ? (
                            <span role="alert" className="settings-field-error">
                              {settingsDraft.fieldErrors.smtp_from_email}
                            </span>
                          ) : null}
                        </label>
                      </div>
                    )}
                  </div>
                </section>

                {/* 区块 3：发信测试（不发布配置） */}
                <section className="rewards-section">
                  <div className="rewards-section-head">
                    <div className="rewards-section-title-group">
                      <h3 className="rewards-section-title">
                        {isZh ? '验证发信测试' : 'Delivery test'}
                      </h3>
                      <span className="rewards-section-hint">
                        {isZh
                          ? '使用当前草稿参数试发测试邮件，不会直接发布配置；测试通过后方可开启邮箱注册。'
                          : 'Test sending with current draft settings without publishing; email registration requires a passing test.'}
                      </span>
                    </div>
                  </div>
                  <div className="flex flex-wrap items-end gap-3">
                    <label className="grid min-w-[16rem] flex-1 gap-1.5 sm:max-w-md">
                      <span className="text-xs font-medium text-[var(--muted)]">
                        {text.loginSettings.testRecipient}
                      </span>
                      <Input
                        type="email"
                        value={testRecipient}
                        placeholder="you@example.com"
                        onChange={(event) => setTestRecipient(event.target.value)}
                      />
                    </label>
                    <Button
                      type="button"
                      variant="secondary"
                      size="sm"
                      disabled={
                        testEmail.isPending ||
                        testDeliveryInProgress ||
                        Boolean(smtpPortValidationError)
                      }
                      onClick={() => testEmail.mutate()}
                    >
                      {testEmail.isPending || testDeliveryInProgress ? (
                        <LoadingIndicator size={14} />
                      ) : (
                        <Send size={14} aria-hidden="true" />
                      )}
                      {testEmail.isPending || testDeliveryInProgress
                        ? text.loginSettings.emailDeliverySending
                        : text.loginSettings.testEmail}
                    </Button>
                  </div>
                  <p className="text-xs text-[var(--muted)]">
                    {currentFormEmailTested
                      ? text.loginSettings.emailDeliveryReady
                      : testDeliveryInProgress
                        ? text.loginSettings.emailDeliverySendingHint
                        : testDeliveryFailed
                          ? formatDeliveryError(
                              text.loginSettings.emailDeliveryFailedWithError,
                              testDeliveryError || text.loginSettings.emailDeliveryFailed
                            )
                          : testDeliveryStatusLoadError
                            ? text.loginSettings.emailDeliveryStatusLoadError
                            : text.loginSettings.emailDeliveryNeedsTest}
                  </p>
                </section>
              </fieldset>
            </form>

            <SettingsSaveBar
              isDirty={settingsDraft.isDirty}
              isSaving={settingsDraft.isSaving}
              conflictVersion={settingsDraft.conflict?.currentVersion ?? null}
              saveError={settingsDraft.saveError}
              saveLabel={isZh ? '保存注册与发信设置' : 'Save registration settings'}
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
              loading={settingsQuery.isFetching}
              onClick={() => void settingsQuery.refetch()}
              disabled={settingsQuery.isFetching}
            >
              {settingsQuery.isError ? text.common.retry : text.common.loading}
            </Button>
          </div>
        )}
      </div>
    </AdminPageFrame>
  );
}
