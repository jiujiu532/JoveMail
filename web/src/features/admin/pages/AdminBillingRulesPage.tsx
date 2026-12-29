import { useCallback, useMemo, useRef } from 'react';
import { useQuery, useQueryClient } from '@tanstack/react-query';
import { AlertTriangle, RefreshCw } from 'lucide-react';
import { toast } from 'sonner';
import { ApiError, api, patchJSON } from '../../../api';
import { InfoTip, SettingsSaveBar } from '../../../components/shared';
import { Button, Input } from '../../../components/ui';
import { useSettingsDraft, type SettingsConflictDiff } from '../../../hooks';
import { billingSettingsErrorMessage } from '../../../lib/billingErrors';
import {
  isVersionConflictError,
  VERSION_CONFLICT_CODE,
  type InternalApiSchema,
} from '../../../lib/openapiClient';
import { queryKeys } from '../../../lib/queryKeys';
import { useText } from '../../../locales';
import { useAppStore } from '../../../store';
import { parseCents, wholeNumber, yuan } from '../../billing/contracts';
import { AdminPageFrame } from '../components/AdminPageFrame';
import '../../../styles/automation.css';
import '../../../styles/admin.css';
import '../../../styles/admin-rewards.css';

export type AdminBillingRules = InternalApiSchema<'AdminBillingRules'>;
type AdminBillingRulesPatchRequest = InternalApiSchema<'AdminBillingRulesPatchRequest'>;

type BillingRulesDraft = {
  version: number;
  domain_unit_cents: string;
  outlook_unit_cents: string;
  topup_cents: string;
  api_pack_cents: string;
  api_pack_calls: string;
  updated_at?: string;
};

type BillingRuleFieldKey =
  | 'domain_unit_cents'
  | 'outlook_unit_cents'
  | 'topup_cents'
  | 'api_pack_cents'
  | 'api_pack_calls';

function toBillingRulesDraft(data: AdminBillingRules): BillingRulesDraft {
  return {
    version: typeof data.version === 'number' && data.version > 0 ? data.version : 1,
    domain_unit_cents: yuan(data.domain_unit_cents),
    outlook_unit_cents: yuan(data.outlook_unit_cents),
    topup_cents: yuan(data.topup_cents),
    api_pack_cents: yuan(data.api_pack_cents),
    api_pack_calls: String(data.api_pack_calls),
    updated_at: data.updated_at,
  };
}

function toBillingRulesServer(draft: BillingRulesDraft): AdminBillingRules {
  return {
    version: draft.version,
    domain_unit_cents: parseCents(draft.domain_unit_cents) ?? 0,
    outlook_unit_cents: parseCents(draft.outlook_unit_cents) ?? 0,
    topup_cents: parseCents(draft.topup_cents) ?? 0,
    api_pack_cents: parseCents(draft.api_pack_cents) ?? 0,
    api_pack_calls: wholeNumber(draft.api_pack_calls) ?? 0,
    updated_at: draft.updated_at,
  };
}

function normalizeBillingRulesDraft(draft: BillingRulesDraft) {
  const normCents = (raw: string) => {
    const parsed = parseCents(raw);
    return parsed !== null ? parsed : `invalid:${raw.trim()}`;
  };
  const normCalls = (raw: string) => {
    const parsed = wholeNumber(raw);
    return parsed !== null ? parsed : `invalid:${raw.trim()}`;
  };
  return {
    domain_unit_cents: normCents(draft.domain_unit_cents),
    outlook_unit_cents: normCents(draft.outlook_unit_cents),
    topup_cents: normCents(draft.topup_cents),
    api_pack_cents: normCents(draft.api_pack_cents),
    api_pack_calls: normCalls(draft.api_pack_calls),
  };
}

function validateBillingRulesDraft(
  draft: BillingRulesDraft,
  isZh: boolean
): Record<string, string> {
  const errors: Record<string, string> = {};
  const invalidAmount = isZh
    ? '请输入非负金额，最多两位小数（如 1.00）。'
    : 'Enter a non-negative amount with up to two decimals (e.g. 1.00).';

  const domainCents = parseCents(draft.domain_unit_cents);
  if (domainCents === null) errors.domain_unit_cents = invalidAmount;

  const outlookCents = parseCents(draft.outlook_unit_cents);
  if (outlookCents === null) errors.outlook_unit_cents = invalidAmount;

  const topupCents = parseCents(draft.topup_cents);
  if (topupCents === null) errors.topup_cents = invalidAmount;

  const packCents = parseCents(draft.api_pack_cents);
  if (packCents === null) errors.api_pack_cents = invalidAmount;

  const packCalls = wholeNumber(draft.api_pack_calls);
  if (packCalls === null) {
    errors.api_pack_calls = isZh
      ? '请输入非负整数次数。'
      : 'Enter a non-negative whole number of calls.';
  }

  // 成对规则：次数包价格与次数须同时为正数或同时为零
  if (packCents !== null && packCalls !== null && (packCents === 0) !== (packCalls === 0)) {
    const pairMessage = isZh
      ? '兑换包价格和次数须同时为正数或同时为零。'
      : 'Pack price and calls must both be positive or both zero.';
    errors.api_pack_cents = pairMessage;
    errors.api_pack_calls = pairMessage;
  }

  return errors;
}

function formatRuleFieldLabel(field: string, isZh: boolean): string {
  const labels: Record<BillingRuleFieldKey, [string, string]> = {
    domain_unit_cents: ['公共域名建箱单价', 'Public domain mailbox price'],
    outlook_unit_cents: ['高级邮箱单次租金', 'Advanced mailbox rental price'],
    topup_cents: ['单次充值金额', 'Top-up amount'],
    api_pack_cents: ['次数包每包价格', 'API pack price'],
    api_pack_calls: ['次数包每包次数', 'API calls per pack'],
  };
  const found = labels[field as BillingRuleFieldKey];
  return found ? (isZh ? found[0] : found[1]) : field;
}

function formatRuleFieldDisplay(field: string, raw: unknown, isZh: boolean): string {
  const str = typeof raw === 'string' ? raw : String(raw ?? '');
  if (field === 'api_pack_calls') {
    const parsed = wholeNumber(str);
    if (parsed !== null) {
      return isZh ? `${parsed} 次` : `${parsed} calls`;
    }
    return str || '—';
  }
  const cents = parseCents(str);
  if (cents !== null) {
    return `¥${yuan(cents)}`;
  }
  return str || '—';
}

function computeBillingRulesConflictDiffs(
  latest: BillingRulesDraft,
  draft: BillingRulesDraft
): SettingsConflictDiff[] {
  const normLatest = normalizeBillingRulesDraft(latest);
  const normDraft = normalizeBillingRulesDraft(draft);
  const fields: BillingRuleFieldKey[] = [
    'domain_unit_cents',
    'outlook_unit_cents',
    'topup_cents',
    'api_pack_cents',
    'api_pack_calls',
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

export function AdminBillingRulesPage() {
  const text = useText();
  const isZh = useAppStore((state) => state.language) === 'zh-CN';
  const queryClient = useQueryClient();
  const conflictPanelRef = useRef<HTMLDivElement | null>(null);

  const rulesQuery = useQuery({
    queryKey: queryKeys.admin.billingRules,
    queryFn: ({ signal }) => api<AdminBillingRules>('/api/admin/billing-rules', { signal }),
    retry: false,
    refetchOnMount: 'always',
  });

  const baseline = useMemo<BillingRulesDraft | null>(
    () => (rulesQuery.data ? toBillingRulesDraft(rulesQuery.data) : null),
    [rulesQuery.data]
  );

  const validateDraft = useCallback(
    (draft: BillingRulesDraft) => validateBillingRulesDraft(draft, isZh),
    [isZh]
  );

  const settingsDraft = useSettingsDraft<BillingRulesDraft>({
    baseline,
    normalize: normalizeBillingRulesDraft,
    validate: validateDraft,
    computeConflictDiffs: computeBillingRulesConflictDiffs,
    unsavedMessage: isZh
      ? '计费规则有未保存更改，确定离开吗？'
      : 'Discard unsaved billing rule changes?',
    onSave: async ({ draft, expectedVersion }) => {
      const payload: AdminBillingRulesPatchRequest = {
        expected_version: expectedVersion,
        domain_unit_cents: parseCents(draft.domain_unit_cents) ?? 0,
        outlook_unit_cents: parseCents(draft.outlook_unit_cents) ?? 0,
        topup_cents: parseCents(draft.topup_cents) ?? 0,
        api_pack_cents: parseCents(draft.api_pack_cents) ?? 0,
        api_pack_calls: wholeNumber(draft.api_pack_calls) ?? 0,
      };
      try {
        const saved = await patchJSON<AdminBillingRules>('/api/admin/billing-rules', payload);
        return toBillingRulesDraft(saved);
      } catch (error) {
        if (isVersionConflictError<AdminBillingRules>(error)) {
          throw new ApiError(error.message, 409, {
            httpStatus: 409,
            kind: 'http',
            code: VERSION_CONFLICT_CODE,
            error: error.error,
            data: {
              current_version: error.data.current_version,
              latest: toBillingRulesDraft(error.data.latest),
            },
          });
        }
        throw error;
      }
    },
    onSaved: (savedDraft) => {
      const savedServer = toBillingRulesServer(savedDraft);
      // 仅更新计费规则自身缓存与下游计费/目录/密钥查询，绝不触碰支付配置缓存。
      queryClient.setQueryData(queryKeys.admin.billingRules, savedServer);
      void queryClient.invalidateQueries({ queryKey: queryKeys.billing.balanceRoot });
      void queryClient.invalidateQueries({ queryKey: queryKeys.advancedCatalog });
      void queryClient.invalidateQueries({ queryKey: queryKeys.apiKeys.all });
      toast.success(isZh ? '计费规则已保存' : 'Billing rules saved');
    },
    onBaselineSynced: (latestDraft) => {
      queryClient.setQueryData(queryKeys.admin.billingRules, toBillingRulesServer(latestDraft));
    },
    onError: (error) => {
      toast.error(billingSettingsErrorMessage(error, isZh));
    },
  });

  const handleFieldChange = (field: BillingRuleFieldKey, value: string) => {
    settingsDraft.clearFieldError(field);
    if (field === 'api_pack_cents' || field === 'api_pack_calls') {
      settingsDraft.clearFieldError('api_pack_cents');
      settingsDraft.clearFieldError('api_pack_calls');
    }
    settingsDraft.setDraft((current) => ({ ...current, [field]: value }));
  };

  const scrollToConflictPanel = () => {
    conflictPanelRef.current?.scrollIntoView?.({ block: 'center', behavior: 'smooth' });
  };

  const zeroRuleTip = isZh
    ? '公共域名建箱单价设为 0.00 时免费；高级邮箱单次租金设为 0.00 时停售；单次充值金额设为 0.00 时关闭充值；API 次数包价格与次数同时为 0 时关闭兑换。'
    : 'Set public domain price to 0.00 for free creation, advanced mailbox rental to 0.00 to pause sales, top-up to 0.00 to disable top-ups, and both API pack fields to 0 to disable exchanges.';

  const draft = settingsDraft.draft;
  const currentBaseline = settingsDraft.baseline;

  return (
    <AdminPageFrame
      title={isZh ? '计费规则' : 'Billing Rules'}
      description={
        isZh
          ? '独立管理邮箱建箱与租赁单价、余额单次充值金额及 API 次数包兑换规则，与支付通道配置互不影响。'
          : 'Manage mailbox unit pricing, balance top-up amount, and API call pack exchange independently from payment channel settings.'
      }
      isLoading={rulesQuery.isPending && !draft}
      error={
        rulesQuery.isError && !draft
          ? rulesQuery.error instanceof Error
            ? rulesQuery.error
            : new Error(isZh ? '无法读取计费规则。' : 'Cannot read billing rules.')
          : null
      }
      onRetry={() => void rulesQuery.refetch()}
    >
      <div className="rewards-page grid gap-4" id="admin-billing-rules">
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
                    {isZh ? '定价与兑换规则' : 'Pricing & exchange rules'}
                  </h2>
                  <InfoTip
                    wide
                    label={isZh ? '零价与停售规则' : 'Zero-price rules'}
                    text={zeroRuleTip}
                  />
                  <span
                    className="rewards-version-badge"
                    data-testid="billing-rules-version"
                    title={isZh ? '当前计费规则版本号' : 'Current billing rules version'}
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
                              ? `保存冲突：计费规则已被其他会话更新至 v${settingsDraft.conflict.currentVersion}`
                              : `Save conflict: billing rules updated to v${settingsDraft.conflict.currentVersion} elsewhere`}
                          </span>
                        </h3>
                        <p className="settings-conflict-desc">
                          {isZh
                            ? '您的本地草稿已完整保留且未覆盖线上更改。请核对以下差异后选择重新加载最新配置，或基于最新基线继续编辑。'
                            : 'Your draft is preserved without overwriting live rules. Review the differences and reload live values or rebase your draft onto the latest version.'}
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
                              {formatRuleFieldLabel(diff.field, isZh)}
                            </span>
                            <span className="settings-conflict-diff-col">
                              <small>
                                {isZh
                                  ? `线上最新 (v${settingsDraft.conflict?.currentVersion})`
                                  : `Live (v${settingsDraft.conflict?.currentVersion})`}
                              </small>
                              <code>
                                {formatRuleFieldDisplay(diff.field, diff.latestValue, isZh)}
                              </code>
                            </span>
                            <span className="settings-conflict-diff-col">
                              <small>{isZh ? '当前本地草稿' : 'Local draft'}</small>
                              <code>
                                {formatRuleFieldDisplay(diff.field, diff.draftValue, isZh)}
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
                {/* 区块 1：邮箱基础定价 */}
                <section className="rewards-section">
                  <div className="rewards-section-head">
                    <div className="rewards-section-title-group">
                      <h3 className="rewards-section-title">
                        {isZh ? '邮箱基础定价' : 'Mailbox base pricing'}
                      </h3>
                      <span className="rewards-section-hint">
                        {isZh
                          ? '单位为人民币元（最多两位小数），后端按分结算。'
                          : 'Amounts are in CNY (up to 2 decimals), settled in integer cents.'}
                      </span>
                    </div>
                  </div>
                  <div className="grid gap-4 sm:grid-cols-2">
                    <label className="grid min-w-0 gap-1.5">
                      <span className="text-xs font-medium text-[var(--muted)]">
                        {isZh ? '公共域名建箱单价（元）' : 'Public domain mailbox price (CNY)'}
                      </span>
                      <Input
                        data-settings-field="domain_unit_cents"
                        inputMode="decimal"
                        value={draft.domain_unit_cents}
                        aria-invalid={Boolean(settingsDraft.fieldErrors.domain_unit_cents) || undefined}
                        onChange={(event) =>
                          handleFieldChange('domain_unit_cents', event.target.value)
                        }
                      />
                      <span className="text-xs text-[var(--muted)]">
                        {isZh
                          ? '设为 0.00 时公共域名建箱免费；调价后新报价立即生效。'
                          : '0.00 makes public domain mailbox creation free; new quotes use updated pricing.'}
                      </span>
                      {settingsDraft.fieldErrors.domain_unit_cents ? (
                        <span role="alert" className="settings-field-error">
                          {settingsDraft.fieldErrors.domain_unit_cents}
                        </span>
                      ) : null}
                    </label>

                    <label className="grid min-w-0 gap-1.5">
                      <span className="text-xs font-medium text-[var(--muted)]">
                        {isZh ? '高级邮箱单次租金（元）' : 'Advanced mailbox rental price (CNY)'}
                      </span>
                      <Input
                        data-settings-field="outlook_unit_cents"
                        inputMode="decimal"
                        value={draft.outlook_unit_cents}
                        aria-invalid={Boolean(settingsDraft.fieldErrors.outlook_unit_cents) || undefined}
                        onChange={(event) =>
                          handleFieldChange('outlook_unit_cents', event.target.value)
                        }
                      />
                      <span className="text-xs text-[var(--muted)]">
                        {isZh
                          ? '对应站内高级库存单次租赁原价，设为 0.00 时暂停售卖。'
                          : 'Base rental fee per advanced mailbox lease; 0.00 pauses rentals.'}
                      </span>
                      {settingsDraft.fieldErrors.outlook_unit_cents ? (
                        <span role="alert" className="settings-field-error">
                          {settingsDraft.fieldErrors.outlook_unit_cents}
                        </span>
                      ) : null}
                    </label>
                  </div>
                </section>

                {/* 区块 2：余额充值 */}
                <section className="rewards-section">
                  <div className="rewards-section-head">
                    <div className="rewards-section-title-group">
                      <h3 className="rewards-section-title">
                        {isZh ? '余额充值' : 'Balance top-up'}
                      </h3>
                      <span className="rewards-section-hint">
                        {isZh
                          ? '控制用户每次发起余额充值的固定档位金额。'
                          : 'Fixed amount per self-service wallet top-up order.'}
                      </span>
                    </div>
                  </div>
                  <div className="grid gap-4 sm:grid-cols-2">
                    <label className="grid min-w-0 gap-1.5">
                      <span className="text-xs font-medium text-[var(--muted)]">
                        {isZh ? '单次充值金额（元）' : 'Top-up amount (CNY)'}
                      </span>
                      <Input
                        data-settings-field="topup_cents"
                        inputMode="decimal"
                        value={draft.topup_cents}
                        aria-invalid={Boolean(settingsDraft.fieldErrors.topup_cents) || undefined}
                        onChange={(event) => handleFieldChange('topup_cents', event.target.value)}
                      />
                      <span className="text-xs text-[var(--muted)]">
                        {isZh
                          ? '设为 0.00 时关闭自助充值入口；已创建未支付订单仍按原锁价核额。'
                          : '0.00 disables new top-ups; already locked orders keep their original quoted price.'}
                      </span>
                      {settingsDraft.fieldErrors.topup_cents ? (
                        <span role="alert" className="settings-field-error">
                          {settingsDraft.fieldErrors.topup_cents}
                        </span>
                      ) : null}
                    </label>
                  </div>
                </section>

                {/* 区块 3：API 次数包兑换 */}
                <section className="rewards-section">
                  <div className="rewards-section-head">
                    <div className="rewards-section-title-group">
                      <h3 className="rewards-section-title">
                        {isZh ? 'API 次数包兑换' : 'API call pack exchange'}
                      </h3>
                      <span className="rewards-section-hint">
                        {isZh
                          ? '次数钱包与现金余额独立记账，每包价格与次数须同时为正数或同时为零。'
                          : 'API call wallet is separate from cash balance; pack price and calls must both be positive or both zero.'}
                      </span>
                    </div>
                  </div>
                  <div className="grid gap-4 sm:grid-cols-2">
                    <label className="grid min-w-0 gap-1.5">
                      <span className="text-xs font-medium text-[var(--muted)]">
                        {isZh ? '每包价格（元）' : 'Price per pack (CNY)'}
                      </span>
                      <Input
                        data-settings-field="api_pack_cents"
                        inputMode="decimal"
                        value={draft.api_pack_cents}
                        aria-invalid={Boolean(settingsDraft.fieldErrors.api_pack_cents) || undefined}
                        onChange={(event) =>
                          handleFieldChange('api_pack_cents', event.target.value)
                        }
                      />
                      {settingsDraft.fieldErrors.api_pack_cents ? (
                        <span role="alert" className="settings-field-error">
                          {settingsDraft.fieldErrors.api_pack_cents}
                        </span>
                      ) : null}
                    </label>

                    <label className="grid min-w-0 gap-1.5">
                      <span className="text-xs font-medium text-[var(--muted)]">
                        {isZh ? '每包次数' : 'Calls per pack'}
                      </span>
                      <Input
                        data-settings-field="api_pack_calls"
                        inputMode="numeric"
                        value={draft.api_pack_calls}
                        aria-invalid={Boolean(settingsDraft.fieldErrors.api_pack_calls) || undefined}
                        onChange={(event) =>
                          handleFieldChange('api_pack_calls', event.target.value)
                        }
                      />
                      {settingsDraft.fieldErrors.api_pack_calls ? (
                        <span role="alert" className="settings-field-error">
                          {settingsDraft.fieldErrors.api_pack_calls}
                        </span>
                      ) : null}
                    </label>
                  </div>
                </section>
              </fieldset>
            </form>

            <SettingsSaveBar
              isDirty={settingsDraft.isDirty}
              isSaving={settingsDraft.isSaving}
              conflictVersion={settingsDraft.conflict?.currentVersion ?? null}
              saveError={settingsDraft.saveError}
              saveLabel={isZh ? '保存计费规则' : 'Save billing rules'}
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
              loading={rulesQuery.isFetching}
              onClick={() => void rulesQuery.refetch()}
              disabled={rulesQuery.isFetching}
            >
              {rulesQuery.isError ? text.common.retry : text.common.loading}
            </Button>
          </div>
        )}
      </div>
    </AdminPageFrame>
  );
}
