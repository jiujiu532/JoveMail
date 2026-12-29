import { useCallback, useId, useMemo, useRef, useState } from 'react';
import { useQuery, useQueryClient } from '@tanstack/react-query';
import { AlertTriangle, CreditCard, RefreshCw, ShieldCheck } from 'lucide-react';
import { toast } from 'sonner';
import { api, patchJSON } from '../../../api';
import { InfoTip, SegmentedTabs, SettingsSaveBar } from '../../../components/shared';
import { Badge, Button, Input, Switch } from '../../../components/ui';
import { useSettingsDraft, type SettingsConflictDiff } from '../../../hooks';
import {
  isEpayInFlightOrdersError,
  paymentSettingsErrorMessage,
} from '../../../lib/billingErrors';
import {
  isVersionConflictError,
  type InternalApiSchema,
} from '../../../lib/openapiClient';
import { queryKeys } from '../../../lib/queryKeys';
import { useText } from '../../../locales';
import { useAppStore } from '../../../store';
import { AdminPageFrame } from '../components/AdminPageFrame';
import '../../../styles/automation.css';
import '../../../styles/admin.css';
import '../../../styles/admin-rewards.css';

export type AdminPaymentSettings = InternalApiSchema<'AdminPaymentSettings'>;
type AdminPaymentSettingsPatchRequest = InternalApiSchema<'AdminPaymentSettingsPatchRequest'>;

type PaymentFieldKey =
  | 'epay_gateway_url'
  | 'epay_pid'
  | 'epay_channel'
  | 'epay_key_set'
  | 'manual_claim_note';

function gatewayValid(input: string): boolean {
  const trimmed = input.trim();
  if (!trimmed) return true;
  try {
    const parsed = new URL(trimmed);
    return (
      (parsed.protocol === 'http:' || parsed.protocol === 'https:') &&
      Boolean(parsed.host) &&
      !parsed.username &&
      !parsed.password
    );
  } catch {
    return false;
  }
}

function normalizePaymentSettings(value: AdminPaymentSettings) {
  return {
    epay_gateway_url: (value.epay_gateway_url ?? '').trim(),
    epay_pid: (value.epay_pid ?? '').trim(),
    epay_channel: ((value.epay_channel ?? '').trim() || 'alipay').toLowerCase(),
    manual_claim_note: (value.manual_claim_note ?? '').trim(),
  };
}

function formatPaymentFieldLabel(field: string, isZh: boolean): string {
  const labels: Record<PaymentFieldKey, [string, string]> = {
    epay_gateway_url: ['易支付网关地址', 'EPay gateway URL'],
    epay_pid: ['易支付商户 PID', 'EPay merchant PID'],
    epay_channel: ['易支付渠道', 'EPay channel'],
    epay_key_set: ['易支付密钥状态', 'EPay key status'],
    manual_claim_note: ['人工核销说明', 'Manual transfer instructions'],
  };
  const found = labels[field as PaymentFieldKey];
  return found ? (isZh ? found[0] : found[1]) : field;
}

function formatPaymentFieldValue(field: string, value: unknown, isZh: boolean): string {
  if (field === 'epay_key_set') {
    if (value === 'pending_clear') return isZh ? '待清空' : 'Pending removal';
    if (value === 'pending_replace') return isZh ? '已配置（待替换新密钥）' : 'Configured (pending replacement)';
    if (value === true) return isZh ? '已配置' : 'Configured';
    if (value === false) return isZh ? '未配置' : 'Not set';
    return '—';
  }
  if (field === 'epay_channel') {
    if (value === 'alipay') return isZh ? '支付宝' : 'Alipay';
    if (value === 'wepay') return isZh ? '微信支付' : 'WeChat Pay';
  }
  if (value === undefined || value === null || value === '') return '—';
  return String(value);
}

export function AdminPaymentSettingsPage() {
  const text = useText();
  const isZh = useAppStore((state) => state.language) === 'zh-CN';
  const queryClient = useQueryClient();
  const epayKeyId = useId();
  // 密钥明文严格只存于非受控 DOM Ref 中，绝不进入 React state、URL、Query 缓存或冲突差异面板。
  const secretInputRef = useRef<HTMLInputElement>(null);
  const conflictPanelRef = useRef<HTMLDivElement | null>(null);
  const [replaceKey, setReplaceKey] = useState(false);
  const [clearKey, setClearKey] = useState(false);
  const [inFlightError, setInFlightError] = useState<string | null>(null);
  const [genericSaveError, setGenericSaveError] = useState<string | null>(null);

  const settingsQuery = useQuery({
    queryKey: queryKeys.admin.paymentSettings,
    queryFn: ({ signal }) => api<AdminPaymentSettings>('/api/admin/payment-settings', { signal }),
    retry: false,
    refetchOnMount: 'always',
  });

  const normalizedBaseline = useMemo<AdminPaymentSettings | null>(() => {
    if (!settingsQuery.data) return null;
    return {
      ...settingsQuery.data,
      version:
        typeof settingsQuery.data.version === 'number' && settingsQuery.data.version > 0
          ? settingsQuery.data.version
          : 1,
      epay_channel: (settingsQuery.data.epay_channel || 'alipay').toLowerCase(),
    };
  }, [settingsQuery.data]);

  const clearSecretControls = useCallback(() => {
    if (secretInputRef.current) {
      secretInputRef.current.value = '';
    }
    setReplaceKey(false);
    setClearKey(false);
  }, []);

  const validateDraft = useCallback(
    (draft: AdminPaymentSettings): Record<string, string> => {
      const errors: Record<string, string> = {};
      if (!gatewayValid(draft.epay_gateway_url)) {
        errors.epay_gateway_url = isZh
          ? '请填写不含用户名密码凭据的 HTTP 或 HTTPS 网关地址。'
          : 'Enter an HTTP or HTTPS gateway URL without embedded credentials.';
      }
      const channel = (draft.epay_channel || 'alipay').trim().toLowerCase();
      if (channel !== 'alipay' && channel !== 'wepay') {
        errors.epay_channel = isZh
          ? '不支持的支付渠道，请选择支付宝或微信支付。'
          : 'Unsupported payment channel. Choose Alipay or WeChat Pay.';
      }
      if (replaceKey && !clearKey) {
        const plain = secretInputRef.current?.value.trim() ?? '';
        if (!plain || plain === '***') {
          errors.epay_key = isZh
            ? '请输入有效的新易支付密钥（不能为占位符 ***）。'
            : 'Enter a valid new EPay key (cannot be the *** placeholder).';
        }
      }
      return errors;
    },
    [clearKey, isZh, replaceKey]
  );

  const computeConflictDiffs = useCallback(
    (latest: AdminPaymentSettings, draft: AdminPaymentSettings): SettingsConflictDiff[] => {
      const diffs: SettingsConflictDiff[] = [];
      const latestNorm = normalizePaymentSettings(latest);
      const draftNorm = normalizePaymentSettings(draft);
      const textFields: Array<'epay_gateway_url' | 'epay_pid' | 'epay_channel' | 'manual_claim_note'> = [
        'epay_gateway_url',
        'epay_pid',
        'epay_channel',
        'manual_claim_note',
      ];
      for (const field of textFields) {
        if (latestNorm[field] !== draftNorm[field]) {
          diffs.push({
            field,
            latestValue: latestNorm[field],
            draftValue: draftNorm[field],
          });
        }
      }
      // 密钥差异仅暴露布尔/状态标记，绝不输出明文密钥内容。
      const localKeyIntent = clearKey
        ? 'pending_clear'
        : replaceKey
          ? 'pending_replace'
          : draft.epay_key_set;
      if (
        latest.epay_key_set !== draft.epay_key_set ||
        replaceKey ||
        clearKey
      ) {
        diffs.push({
          field: 'epay_key_set',
          latestValue: latest.epay_key_set,
          draftValue: localKeyIntent,
        });
      }
      return diffs;
    },
    [clearKey, replaceKey]
  );

  const rebaseDraft = useCallback(
    (latest: AdminPaymentSettings, currentDraft: AdminPaymentSettings): AdminPaymentSettings => ({
      ...currentDraft,
      version: latest.version,
      epay_key_set: latest.epay_key_set,
      updated_at: latest.updated_at,
    }),
    []
  );

  const activeBaselineRef = useRef<AdminPaymentSettings | null>(null);

  const settingsDraft = useSettingsDraft<AdminPaymentSettings>({
    baseline: normalizedBaseline,
    normalize: normalizePaymentSettings,
    validate: validateDraft,
    computeConflictDiffs,
    rebaseDraft,
    hasExternalDirty: replaceKey || clearKey,
    unsavedMessage: isZh
      ? '支付配置有未保存更改，确定离开吗？'
      : 'Discard unsaved payment setting changes?',
    onSave: async ({ draft, expectedVersion }) => {
      setInFlightError(null);
      setGenericSaveError(null);
      const currentBase = activeBaselineRef.current;
      const nextNorm = normalizePaymentSettings(draft);
      const baseNorm = currentBase ? normalizePaymentSettings(currentBase) : null;

      const payload: AdminPaymentSettingsPatchRequest = {
        expected_version: expectedVersion,
      };
      if (!baseNorm || nextNorm.epay_gateway_url !== baseNorm.epay_gateway_url) {
        payload.epay_gateway_url = nextNorm.epay_gateway_url;
      }
      if (!baseNorm || nextNorm.epay_pid !== baseNorm.epay_pid) {
        payload.epay_pid = nextNorm.epay_pid;
      }
      if (!baseNorm || nextNorm.epay_channel !== baseNorm.epay_channel) {
        payload.epay_channel = nextNorm.epay_channel;
      }
      if (!baseNorm || nextNorm.manual_claim_note !== baseNorm.manual_claim_note) {
        payload.manual_claim_note = nextNorm.manual_claim_note;
      }
      if (clearKey) {
        payload.clear_epay_key = true;
      } else if (replaceKey) {
        const plain = secretInputRef.current?.value.trim() ?? '';
        if (!plain || plain === '***') {
          throw new Error(isZh ? '请输入有效的新易支付密钥。' : 'Enter a valid new EPay key.');
        }
        payload.epay_key = plain;
      }

      const saved = await patchJSON<AdminPaymentSettings>('/api/admin/payment-settings', payload);
      if (
        typeof saved?.epay_key_set !== 'boolean' ||
        (clearKey && saved.epay_key_set) ||
        (replaceKey && !saved.epay_key_set)
      ) {
        throw new Error(
          isZh
            ? '保存结果与预期密钥状态不一致，请核对已保存通道与密钥状态。'
            : 'Saved key status could not be confirmed; review current payment settings.'
        );
      }
      return {
        ...saved,
        version: typeof saved.version === 'number' && saved.version > 0 ? saved.version : expectedVersion + 1,
        epay_channel: (saved.epay_channel || 'alipay').toLowerCase(),
      };
    },
    onSaved: (saved) => {
      clearSecretControls();
      setInFlightError(null);
      setGenericSaveError(null);
      // 仅更新支付配置自身缓存，绝不触碰或失效计费规则缓存。
      queryClient.setQueryData(queryKeys.admin.paymentSettings, saved);
      toast.success(isZh ? '支付配置已保存' : 'Payment settings saved');
    },
    onBaselineSynced: (latest) => {
      queryClient.setQueryData(queryKeys.admin.paymentSettings, latest);
    },
    onError: (error) => {
      const msg = paymentSettingsErrorMessage(error, isZh);
      if (isVersionConflictError(error)) {
        setInFlightError(null);
        setGenericSaveError(null);
        toast.error(msg);
        return;
      }
      if (isEpayInFlightOrdersError(error)) {
        setInFlightError(msg);
        setGenericSaveError(null);
      } else {
        setInFlightError(null);
        setGenericSaveError(msg);
      }
      toast.error(msg);
    },
  });

  activeBaselineRef.current = settingsDraft.baseline;

  const handleFieldChange = (
    field: 'epay_gateway_url' | 'epay_pid' | 'epay_channel' | 'manual_claim_note',
    value: string
  ) => {
    setInFlightError(null);
    setGenericSaveError(null);
    settingsDraft.clearFieldError(field);
    settingsDraft.setDraft((current) => ({ ...current, [field]: value }));
  };

  const handleSecretInputChange = (rawValue: string) => {
    setInFlightError(null);
    setGenericSaveError(null);
    settingsDraft.clearFieldError('epay_key');
    const hasValue = Boolean(rawValue.trim());
    setReplaceKey(hasValue);
    if (hasValue && clearKey) {
      setClearKey(false);
    }
  };

  const handleClearKeyToggle = (checked: boolean) => {
    setInFlightError(null);
    setGenericSaveError(null);
    settingsDraft.clearFieldError('epay_key');
    if (checked) {
      if (secretInputRef.current) {
        secretInputRef.current.value = '';
      }
      setReplaceKey(false);
    }
    setClearKey(checked);
  };

  const handleDiscard = () => {
    clearSecretControls();
    setInFlightError(null);
    setGenericSaveError(null);
    settingsDraft.resetDraft();
  };

  const handleReloadLatest = () => {
    clearSecretControls();
    setInFlightError(null);
    setGenericSaveError(null);
    settingsDraft.adoptLatestAndReload();
  };

  const handleRebaseLatest = () => {
    setInFlightError(null);
    setGenericSaveError(null);
    settingsDraft.rebaseOntoLatest();
  };

  const scrollToConflictPanel = () => {
    conflictPanelRef.current?.scrollIntoView?.({ block: 'center', behavior: 'smooth' });
  };

  const draft = settingsDraft.draft;
  const currentBaseline = settingsDraft.baseline;
  const epayActive = Boolean(
    currentBaseline &&
      currentBaseline.epay_gateway_url.trim() &&
      currentBaseline.epay_pid.trim() &&
      currentBaseline.epay_key_set
  );
  const channelLabel =
    currentBaseline?.epay_channel === 'wepay'
      ? isZh
        ? '微信支付'
        : 'WeChat Pay'
      : isZh
        ? '支付宝'
        : 'Alipay';
  const clearLabel = isZh ? '保存时清空已配置的易支付密钥' : 'Clear saved EPay key on save';

  return (
    <AdminPageFrame
      title={isZh ? '支付配置' : 'Payment Settings'}
      description={
        isZh
          ? '独立管理易支付商户通道与人工核销收款说明，与计费规则并发保存互不覆盖。'
          : 'Manage EPay gateway credentials and manual verification instructions independently from billing pricing rules.'
      }
      isLoading={settingsQuery.isPending && !draft}
      error={
        settingsQuery.isError && !draft
          ? settingsQuery.error instanceof Error
            ? settingsQuery.error
            : new Error(isZh ? '无法读取支付配置。' : 'Cannot read payment settings.')
          : null
      }
      onRetry={() => void settingsQuery.refetch()}
    >
      <div className="rewards-page grid gap-4" id="admin-payment-settings">
        {draft && currentBaseline ? (
          <>
            {/* 顶部生效结账通道摘要条 */}
            <div
              className="panel flex flex-wrap items-center justify-between gap-3 px-4 py-3"
              data-testid="payment-mode-summary"
            >
              <div className="flex flex-wrap items-center gap-2.5 text-sm">
                {epayActive ? (
                  <ShieldCheck size={16} className="text-[var(--good)]" aria-hidden="true" />
                ) : (
                  <CreditCard size={16} className="text-[var(--muted)]" aria-hidden="true" />
                )}
                <span className="font-medium text-[var(--foreground)]">
                  {isZh ? '当前已生效结账通道：' : 'Active checkout mode: '}
                </span>
                {epayActive ? (
                  <Badge size="sm" variant="success">
                    {isZh ? `易支付 · ${channelLabel}` : `EPay · ${channelLabel}`}
                  </Badge>
                ) : (
                  <Badge size="sm" variant="muted">
                    {isZh ? '人工核销' : 'Manual review'}
                  </Badge>
                )}
                <span
                  className="rewards-version-badge"
                  data-testid="payment-settings-version"
                  title={isZh ? '当前支付配置版本号' : 'Current payment settings version'}
                >
                  v{currentBaseline.version}
                </span>
              </div>
              <span className="text-xs text-[var(--muted)]">
                {isZh
                  ? '网关地址、商户 PID 与密钥齐全时启用易支付，缺少任一项时自动使用人工核销。'
                  : 'EPay activates when gateway URL, merchant PID, and key are all configured; otherwise checkout uses manual review.'}
              </span>
            </div>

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
                              ? `保存冲突：支付配置已被其他会话更新至 v${settingsDraft.conflict.currentVersion}`
                              : `Save conflict: payment settings updated to v${settingsDraft.conflict.currentVersion} elsewhere`}
                          </span>
                        </h3>
                        <p className="settings-conflict-desc">
                          {isZh
                            ? '您的本地草稿已保留（密钥明文绝不在差异中回显）。请核对差异后选择重新加载最新配置，或基于最新基线继续编辑。'
                            : 'Your draft is preserved (plaintext keys are never displayed in diffs). Review changes and reload live values or rebase onto the latest version.'}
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
                          onClick={handleRebaseLatest}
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
                              {formatPaymentFieldLabel(diff.field, isZh)}
                            </span>
                            <span className="settings-conflict-diff-col">
                              <small>
                                {isZh
                                  ? `线上最新 (v${settingsDraft.conflict?.currentVersion})`
                                  : `Live (v${settingsDraft.conflict?.currentVersion})`}
                              </small>
                              <code>
                                {formatPaymentFieldValue(diff.field, diff.latestValue, isZh)}
                              </code>
                            </span>
                            <span className="settings-conflict-diff-col">
                              <small>{isZh ? '当前本地草稿' : 'Local draft'}</small>
                              <code>
                                {formatPaymentFieldValue(diff.field, diff.draftValue, isZh)}
                              </code>
                            </span>
                          </div>
                        ))}
                      </div>
                    ) : null}
                  </div>
                </div>
              ) : null}

              {inFlightError ? (
                <div className="rewards-conflict-wrap">
                  <div
                    className="settings-conflict-panel"
                    role="alert"
                    data-epay-in-flight-error="true"
                  >
                    <div className="settings-conflict-head">
                      <div>
                        <h3 className="settings-conflict-title">
                          <AlertTriangle size={15} aria-hidden="true" />
                          <span>
                            {isZh ? '存在在途易支付订单，已暂停通道变更' : 'In-flight EPay orders block channel changes'}
                          </span>
                        </h3>
                        <p className="settings-conflict-desc">{inFlightError}</p>
                      </div>
                    </div>
                  </div>
                </div>
              ) : genericSaveError && !settingsDraft.conflict ? (
                <div className="rewards-conflict-wrap">
                  <div className="batch-alert-banner" role="alert">
                    <span>{genericSaveError}</span>
                  </div>
                </div>
              ) : null}

              <fieldset className="rewards-config-body" disabled={settingsDraft.isSaving}>
                {/* 区块 1：易支付配置 */}
                <section className="rewards-section">
                  <div className="rewards-section-head">
                    <div className="rewards-section-title-group">
                      <h3 className="rewards-section-title">
                        {isZh ? '易支付配置' : 'EPay configuration'}
                      </h3>
                      <InfoTip
                        wide
                        label={isZh ? '易支付配置说明' : 'EPay configuration rules'}
                        text={
                          isZh
                            ? '易支付密钥采用服务端 AES-GCM 加密存储且只写不读。留空密钥框保存将保留原密钥；如需移除密钥，请显式开启清空开关。存在在途或回调补偿期易支付订单时禁止切换商户、密钥或渠道。'
                            : 'The EPay key is encrypted server-side with AES-GCM and write-only. Leave the key blank to keep the existing key, or enable clear to remove it explicitly. Switching merchant, key, or channel is blocked while EPay orders are in flight.'
                        }
                      />
                    </div>
                  </div>

                  <div className="grid gap-4">
                    <label className="grid gap-1.5">
                      <span className="text-xs font-medium text-[var(--muted)]">
                        {isZh ? '网关地址' : 'Gateway URL'}
                      </span>
                      <Input
                        data-settings-field="epay_gateway_url"
                        value={draft.epay_gateway_url}
                        placeholder="https://pay.example.com"
                        aria-invalid={Boolean(settingsDraft.fieldErrors.epay_gateway_url) || undefined}
                        onChange={(event) =>
                          handleFieldChange('epay_gateway_url', event.target.value)
                        }
                      />
                      {settingsDraft.fieldErrors.epay_gateway_url ? (
                        <span role="alert" className="settings-field-error">
                          {settingsDraft.fieldErrors.epay_gateway_url}
                        </span>
                      ) : null}
                    </label>

                    <div className="grid gap-4 sm:grid-cols-2">
                      <label className="grid min-w-0 gap-1.5">
                        <span className="text-xs font-medium text-[var(--muted)]">
                          {isZh ? '商户 PID' : 'Merchant PID'}
                        </span>
                        <Input
                          data-settings-field="epay_pid"
                          value={draft.epay_pid}
                          onChange={(event) => handleFieldChange('epay_pid', event.target.value)}
                        />
                      </label>

                      <div className="grid min-w-0 gap-1.5">
                        <span className="text-xs font-medium text-[var(--muted)]">
                          {isZh ? '支付渠道' : 'Payment channel'}
                        </span>
                        <SegmentedTabs
                          size="sm"
                          ariaLabel={isZh ? '支付渠道' : 'Payment channel'}
                          value={draft.epay_channel || 'alipay'}
                          items={[
                            { value: 'alipay', label: isZh ? '支付宝' : 'Alipay' },
                            { value: 'wepay', label: isZh ? '微信支付' : 'WeChat Pay' },
                          ]}
                          onValueChange={(value) => handleFieldChange('epay_channel', value)}
                        />
                        {settingsDraft.fieldErrors.epay_channel ? (
                          <span role="alert" className="settings-field-error">
                            {settingsDraft.fieldErrors.epay_channel}
                          </span>
                        ) : null}
                      </div>
                    </div>

                    <div className="grid gap-2">
                      <div className="billing-secret-header">
                        <label
                          htmlFor={epayKeyId}
                          className="text-xs font-medium text-[var(--muted)]"
                        >
                          {isZh ? '易支付密钥' : 'EPay key'}
                        </label>
                        <div className="billing-secret-state" data-testid="epay-key-status">
                          {clearKey ? (
                            <>
                              <Badge size="sm" variant="warning">
                                {isZh ? '待清空' : 'Pending removal'}
                              </Badge>
                              <button
                                type="button"
                                className="billing-secret-undo-btn"
                                disabled={settingsDraft.isSaving}
                                onClick={() => handleClearKeyToggle(false)}
                              >
                                {isZh ? '撤销清空' : 'Undo'}
                              </button>
                            </>
                          ) : currentBaseline.epay_key_set ? (
                            <>
                              <Badge size="sm" variant="success">
                                {isZh ? '已配置' : 'Configured'}
                              </Badge>
                              {replaceKey ? (
                                <span className="billing-secret-replace-hint">
                                  {isZh ? '保存后替换' : 'Replace on save'}
                                </span>
                              ) : null}
                            </>
                          ) : (
                            <>
                              <Badge size="sm" variant="muted">
                                {isZh ? '未配置' : 'Not set'}
                              </Badge>
                              {replaceKey ? (
                                <span className="billing-secret-replace-hint">
                                  {isZh ? '保存后写入' : 'Write on save'}
                                </span>
                              ) : null}
                            </>
                          )}
                        </div>
                      </div>

                      <Input
                        id={epayKeyId}
                        ref={secretInputRef}
                        data-settings-field="epay_key"
                        type="password"
                        autoComplete="new-password"
                        disabled={clearKey}
                        aria-invalid={Boolean(settingsDraft.fieldErrors.epay_key) || undefined}
                        placeholder={
                          currentBaseline.epay_key_set
                            ? isZh
                              ? '留空保留当前已配置的密钥'
                              : 'Leave blank to keep the existing key'
                            : isZh
                              ? '输入新的易支付商户密钥'
                              : 'Enter a new EPay secret key'
                        }
                        onChange={(event) => handleSecretInputChange(event.target.value)}
                      />

                      {settingsDraft.fieldErrors.epay_key ? (
                        <span role="alert" className="settings-field-error">
                          {settingsDraft.fieldErrors.epay_key}
                        </span>
                      ) : null}

                      {currentBaseline.epay_key_set ? (
                        <div className="billing-secret-clear-row">
                          <span>{clearLabel}</span>
                          <Switch
                            size="sm"
                            aria-label={clearLabel}
                            checked={clearKey}
                            disabled={replaceKey || settingsDraft.isSaving}
                            onCheckedChange={handleClearKeyToggle}
                          />
                        </div>
                      ) : null}
                    </div>
                  </div>
                </section>

                {/* 区块 2：人工核销配置 */}
                <section className="rewards-section">
                  <div className="rewards-section-head">
                    <div className="rewards-section-title-group">
                      <h3 className="rewards-section-title">
                        {isZh ? '人工核销配置' : 'Manual verification'}
                      </h3>
                      <span className="rewards-section-hint">
                        {isZh
                          ? '未启用易支付或用户走人工渠道时，在下单页向用户展示的收款与核销指引。'
                          : 'Shown to users at checkout when manual payment review is used.'}
                      </span>
                    </div>
                  </div>
                  <label className="grid gap-1.5">
                    <span className="text-xs font-medium text-[var(--muted)]">
                      {isZh ? '转账与核销说明' : 'Transfer & verification instructions'}
                    </span>
                    <textarea
                      data-settings-field="manual_claim_note"
                      className="input-textarea"
                      rows={4}
                      value={draft.manual_claim_note}
                      placeholder={
                        isZh
                          ? '填写收款二维码说明、转账备注格式及人工核销预计处理时效...'
                          : 'Provide transfer instructions, required reference format, and review ETA...'
                      }
                      onChange={(event) =>
                        handleFieldChange('manual_claim_note', event.target.value)
                      }
                    />
                  </label>
                </section>
              </fieldset>
            </form>

            <SettingsSaveBar
              isDirty={settingsDraft.isDirty}
              isSaving={settingsDraft.isSaving}
              conflictVersion={settingsDraft.conflict?.currentVersion ?? null}
              saveError={inFlightError ?? genericSaveError ?? settingsDraft.saveError}
              saveLabel={isZh ? '保存支付配置' : 'Save payment settings'}
              discardLabel={isZh ? '放弃更改' : 'Discard changes'}
              onDiscard={handleDiscard}
              onSave={() => void settingsDraft.save()}
              onReloadLatest={handleReloadLatest}
              onRebaseLatest={handleRebaseLatest}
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
