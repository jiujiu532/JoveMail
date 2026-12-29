import { useMemo, useState } from 'react';
import type { FormEvent } from 'react';
import { useMutation, useQuery, useQueryClient } from '@tanstack/react-query';
import { Layers, Plus, RefreshCw, Search, SquarePen, X } from 'lucide-react';
import { toast } from 'sonner';
import type { PlanQuotaValues } from '../../../api';
import { parseCents as yuanInputToCents, yuan as centsToYuanInput, wholeNumber as parseNonNegativeInt, type BillingPlan } from '../../billing/contracts';
import { benefitLabel, effectiveTier, reducedBenefits } from '../../billing/planBenefits';
import { api, patchJSON, postJSON } from '../../../api';
import { planSaveErrorMessage } from '../../../lib/billingErrors';
import { isQuotaDimensionKey } from '../../../lib/quotaDimensions';
import { useText } from '../../../locales';
import { queryKeys } from '../../../lib/queryKeys';
import { useAppStore } from '../../../store';
import { Button, Switch } from '../../../components/ui';
import { DataTable, DataTableViewOptions, DialogShell, IconButton, InfoTip, PaginationControls, SelectDropdown } from '../../../components/shared';
import type { DataTableColumn, DataTableRow } from '../../../components/shared';
import { AdminPageFrame } from '../components/AdminPageFrame';
import '../../../styles/automation.css';

type PlanFormState = {
  id: number | null;
  version?: number;
  code: string;
  name: string;
  tagline: string;
  sort_order: string;
  is_active: boolean;
  featured: boolean;
  listed: boolean;
  price_monthly_cents: string;
  price_quarterly_cents: string;
  price_yearly_cents: string;
  duration_days: string;
  tier: string;
  domain_free_monthly: string;
  discountPercent: string;
  quota_json: string;
};

type PlanFormErrors = Partial<Record<'code' | 'prices', string>>;

const PURCHASE_QUOTA_KEYS = [
  'mailboxes_total', 'domain_mailbox_daily', 'domain_mailbox_batch',
  'advanced_lease_total', 'advanced_lease_daily', 'advanced_lease_batch'
] as const;

const emptyForm = (): PlanFormState => ({
  id: null,
  code: '',
  name: '',
  tagline: '',
  sort_order: '0',
  is_active: true,
  featured: false,
  listed: true,
  price_monthly_cents: '0',
  price_quarterly_cents: '0',
  price_yearly_cents: '0',
  duration_days: '0',
  tier: '0',
  domain_free_monthly: '0',
  discountPercent: '0',
  quota_json: '{\n  "mailboxes_total": 10,\n  "api_call_daily": 200\n}'
});

const formFromPlan = (plan: BillingPlan): PlanFormState => ({
  id: plan.id,
  version: plan.version,
  tier: String(plan.tier),
  domain_free_monthly: String(plan.domain_free_monthly),
  discountPercent: centsToYuanInput(plan.rental_discount_bps),
  code: plan.code,
  name: plan.name,
  tagline: plan.tagline || '',
  sort_order: String(plan.sort_order),
  is_active: plan.is_active,
  featured: Boolean(plan.featured),
  listed: plan.listed !== false,
  price_monthly_cents: centsToYuanInput(plan.price_monthly_cents),
  price_quarterly_cents: centsToYuanInput(plan.price_quarterly_cents),
  price_yearly_cents: centsToYuanInput(plan.price_yearly_cents),
  duration_days: String(plan.duration_days),
  quota_json: plan.quota_json
});

// 数量框与 JSON 共用一份草稿，保留输入中的空串和小数，保存时只接受非负整数。
function parseQuotaDraft(raw: string): Record<string, unknown> | null {
  try {
    const parsed: unknown = JSON.parse(raw);
    if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) return null;
    return parsed as Record<string, unknown>;
  } catch {
    return null;
  }
}

function validQuotaValue(value: unknown): value is number {
  return typeof value === 'number' && Number.isSafeInteger(value) && value >= 0;
}

function validPlanQuota(draft: Record<string, unknown>): draft is PlanQuotaValues {
  return Object.entries(draft).every(([key, value]) => isQuotaDimensionKey(key) && validQuotaValue(value));
}

function quotaSummaryLabel(plan: BillingPlan, text: ReturnType<typeof useText>) {
  const draft = parseQuotaDraft(plan.quota_json);
  return draft ? text.admin.plans.quotaSummary.replace('{count}', String(Object.keys(draft).length)) : '-';
}

function renderPriceCell(
  cents: number,
  key: string,
  options?: { isFreePlan?: boolean; isYearly?: boolean; isZh?: boolean }
) {
  if (options?.isYearly && !options.isFreePlan && cents === 0) {
    return (
      <span key={key} className="text-xs text-[var(--muted)]">
        {options.isZh ? '未启用' : 'Off'}
      </span>
    );
  }
  const isPaid = cents > 0;
  return (
    <span
      key={key}
      className={
        isPaid
          ? 'font-semibold tabular-nums text-[var(--foreground)]'
          : 'tabular-nums text-[var(--muted)]'
      }
    >
      ¥{(cents / 100).toFixed(2)}
    </span>
  );
}

function renderStatusPill(enabled: boolean, text: ReturnType<typeof useText>, key: string) {
  return (
    <span
      key={key}
      className={enabled ? 'status-pill status-ok' : 'status-pill bg-[var(--soft)] text-[var(--muted)]'}
    >
      {enabled ? text.common.enabled : text.common.disabled}
    </span>
  );
}

function buildPlanPayload(form: PlanFormState, quota: PlanQuotaValues) {
  return {
    code: form.code.trim(),
    tier: parseNonNegativeInt(form.tier) ?? 0,
    domain_free_monthly: parseNonNegativeInt(form.domain_free_monthly) ?? 0,
    rental_discount_bps: yuanInputToCents(form.discountPercent) ?? 0,
    name: form.name.trim(),
    tagline: form.tagline.trim(),
    sort_order: parseNonNegativeInt(form.sort_order) ?? 0,
    is_active: form.is_active,
    featured: form.featured,
    listed: form.listed,
    price_monthly_cents: yuanInputToCents(form.price_monthly_cents) ?? 0,
    price_quarterly_cents: yuanInputToCents(form.price_quarterly_cents) ?? 0,
    price_yearly_cents: yuanInputToCents(form.price_yearly_cents) ?? 0,
    duration_days: parseNonNegativeInt(form.duration_days) ?? 0,
    quota_json: JSON.stringify(quota)
  };
}

export function AdminPlansPage() {
  const text = useText();
  const isZh = useAppStore((state) => state.language) === 'zh-CN';
  const queryClient = useQueryClient();
  const [page, setPage] = useState(1);
  const pageSize = 20;
  const [form, setForm] = useState<PlanFormState | null>(null);
  const [formErrors, setFormErrors] = useState<PlanFormErrors>({});
  // 控制套餐配置宽表的可见列
  const [hiddenColumnKeys, setHiddenColumnKeys] = useState<string[]>([]);

  const plans = useQuery({
    queryKey: queryKeys.admin.plansRoot,
    queryFn: () => api<{ plans: BillingPlan[] }>('/api/admin/plans')
  });

  const allPlans = useMemo(() => plans.data?.plans || [], [plans.data]);
  const [searchText, setSearchText] = useState('');
  const [statusFilter, setStatusFilter] = useState<'all' | 'active' | 'inactive'>('all');
  const filteredPlans = useMemo(() => {
    const keyword = searchText.trim().toLowerCase();
    return allPlans.filter((plan) => {
      if (statusFilter === 'active' && !plan.is_active) return false;
      if (statusFilter === 'inactive' && plan.is_active) return false;
      if (!keyword) return true;
      return (
        plan.code.toLowerCase().includes(keyword) ||
        (plan.name || '').toLowerCase().includes(keyword) ||
        (plan.tagline || '').toLowerCase().includes(keyword)
      );
    });
  }, [allPlans, searchText, statusFilter]);
  const activePlanCount = allPlans.filter((plan) => plan.is_active).length;
  const inactivePlanCount = allPlans.length - activePlanCount;
  const listedPlanCount = allPlans.filter((plan) => plan.listed !== false).length;
  const hasActiveFilter = Boolean(searchText.trim()) || statusFilter !== 'all';
  const resetPlanFilter = () => {
    setSearchText('');
    setStatusFilter('all');
    setPage(1);
  };

  const discount = form && yuanInputToCents(form.discountPercent);
  const invalidBenefits = form && (parseNonNegativeInt(form.tier) == null || parseNonNegativeInt(form.domain_free_monthly) == null ||
    discount == null || discount >= 10000);
  const quotaDraft = form && parseQuotaDraft(form.quota_json);
  const quotaValues = quotaDraft && validPlanQuota(quotaDraft) ? quotaDraft : null;
  const warnings = form?.code.trim() && !invalidBenefits && quotaValues
    ? reducedBenefits({ ...buildPlanPayload(form, quotaValues), id: form.id ?? 0 }, allPlans) : [];
  const totalPages = Math.max(1, Math.ceil(filteredPlans.length / pageSize));
  const pagedPlans = filteredPlans.slice((page - 1) * pageSize, page * pageSize);

  const mutationKey = ['admin-plan-save'];
  const save = useMutation({
    mutationKey,
    mutationFn: (payload: { form: PlanFormState; body: ReturnType<typeof buildPlanPayload> }) =>
      payload.form.id == null
        ? postJSON<BillingPlan>('/api/admin/plans', payload.body)
        : patchJSON<BillingPlan>(`/api/admin/plans/${payload.form.id}`, {
            ...payload.body,
            expected_version: payload.form.version ?? 1
          }),
    onSuccess: (savedPlan) => {
      toast.success(text.admin.plans.saveSuccess);
      // 立即同步回写新 version 到套餐列表缓存，避免连续打开编辑弹窗命中旧版本导致 409。
      queryClient.setQueryData<{ plans: BillingPlan[] }>(queryKeys.admin.plansRoot, (current) => {
        if (!current) return { plans: [savedPlan] };
        const exists = current.plans.some((item) => item.id === savedPlan.id);
        return {
          plans: exists
            ? current.plans.map((item) => (item.id === savedPlan.id ? savedPlan : item))
            : [...current.plans, savedPlan]
        };
      });
      setForm(null);
      queryClient.invalidateQueries({ queryKey: queryKeys.admin.plansRoot });
      // 公开定价页与管理端共用同一份套餐目录。
      queryClient.invalidateQueries({ queryKey: queryKeys.plans });
      queryClient.invalidateQueries({ queryKey: queryKeys.billing.balanceRoot });
      queryClient.invalidateQueries({ queryKey: queryKeys.quotaUsage });
    },
    onError: (error) => toast.error(planSaveErrorMessage(error, text))
  });

  const openCreate = () => {
    setFormErrors({});
    setForm(emptyForm());
  };

  const openEdit = (plan: BillingPlan) => {
    setFormErrors({});
    setForm(formFromPlan(plan));
  };

  const submitForm = (event: FormEvent) => {
    event.preventDefault();
    if (queryClient.isMutating({ mutationKey })) return;
    if (!form || save.isPending || invalidBenefits) return;
    const errors: PlanFormErrors = {};
    const code = form.code.trim();
    if (!code || code.length > 40) errors.code = text.admin.plans.codeRequired;
    const priceFields = [form.price_monthly_cents, form.price_quarterly_cents, form.price_yearly_cents];
    if (priceFields.some((value) => yuanInputToCents(value) == null)) {
      errors.prices = text.admin.plans.priceInvalid;
    }
    if (parseNonNegativeInt(form.sort_order) == null) {
      errors.prices = text.admin.plans.priceInvalid;
    }
    setFormErrors(errors);
    if (Object.keys(errors).length > 0 || quotaValues == null) return;
    save.mutate({ form, body: buildPlanPayload(form, quotaValues) });
  };

  const columns = useMemo<DataTableColumn[]>(() => [
    { key: 'code', header: text.admin.plans.fieldCode, minWidth: '8.5rem', hideable: false },
    { key: 'name', header: text.admin.plans.fieldName, minWidth: '13rem', hideable: false },
    { key: 'sort', header: text.admin.plans.fieldSort, align: 'right', width: '5.5rem' },
    { key: 'monthly', header: text.admin.plans.fieldPriceMonthly, align: 'right', width: '8.5rem' },
    { key: 'yearly', header: text.admin.plans.fieldPriceYearly, align: 'right', width: '8.5rem' },
    { key: 'active', header: text.admin.plans.fieldActive, align: 'center', width: '6.5rem' },
    { key: 'listed', header: text.admin.plans.fieldListed, align: 'center', width: '7rem' },
    { key: 'quota', header: text.admin.plans.fieldQuota, width: '8.5rem' },
    { key: 'actions', role: 'actions', header: text.admin.orders.colAction, align: 'right', width: '6.5rem', hideable: false }
  ], [text]);

  const rows: DataTableRow[] = pagedPlans.map((plan) => {
    const quotaLabel = quotaSummaryLabel(plan, text);
    const tagline = plan.tagline?.trim();
    return {
      key: plan.id,
      cells: [
        <code
          key="code"
          className="inline-flex items-center rounded-md border border-[var(--border)] bg-[var(--soft)] px-2 py-0.5 font-mono text-xs font-semibold text-[var(--foreground)]"
        >
          {plan.code}
        </code>,
        <div key="name" className="grid min-w-0 gap-0.5">
          <div className="flex flex-wrap items-center gap-1.5">
            <span className="font-semibold text-[var(--foreground)]">{plan.name || '-'}</span>
            {plan.featured && (
              <span className="inline-flex items-center rounded-full border border-[color-mix(in_srgb,var(--accent)_32%,var(--border))] bg-[color-mix(in_srgb,var(--accent)_10%,transparent)] px-1.5 py-0.5 text-[11px] font-semibold leading-none text-[var(--accent)]">
                {text.admin.plans.fieldFeatured}
              </span>
            )}
          </div>
          {tagline && (
            <span className="truncate text-xs text-[var(--muted)]" title={tagline}>
              {tagline}
            </span>
          )}
        </div>,
        <span className="tabular-nums text-[var(--muted)]" key="sort">{plan.sort_order}</span>,
        renderPriceCell(plan.price_monthly_cents, 'monthly'),
        renderPriceCell(plan.price_yearly_cents, 'yearly', {
          isFreePlan: plan.code === 'free',
          isYearly: true,
          isZh
        }),
        renderStatusPill(plan.is_active, text, 'active'),
        renderStatusPill(plan.listed !== false, text, 'listed'),
        quotaLabel === '-'
          ? <span key="quota" className="text-[var(--muted)]">-</span>
          : <span key="quota" className="mail-inline-chip tabular-nums">{quotaLabel}</span>,
        <button
          key="edit"
          type="button"
          className="btn-secondary"
          aria-label={`${text.admin.plans.edit} ${plan.name || plan.code}`}
          onClick={() => openEdit(plan)}
        >
          <SquarePen size={13} aria-hidden="true" />
          {text.admin.plans.edit}
        </button>
      ]
    };
  });

  return (
    <AdminPageFrame title={text.page['admin-plans']}>
      <div className="admin-ledger-stack" id="admin-plans">
        <div className="console-list-toolbar is-quadrant" role="toolbar" aria-label={text.admin.plans.title}>
          <div className="console-list-toolbar-row">
            <div className="console-list-toolbar-left">
              <label className="table-toolbar-search console-list-toolbar-search">
                <Search size={15} className="table-toolbar-search-icon" aria-hidden="true" />
                <input
                  type="search"
                  value={searchText}
                  onChange={(event) => {
                    setSearchText(event.target.value);
                    setPage(1);
                  }}
                  placeholder={isZh ? '搜索套餐名称或编码...' : 'Search plan name or code...'}
                  aria-label={isZh ? '搜索套餐' : 'Search plans'}
                />
                {searchText ? (
                  <button
                    type="button"
                    className="table-toolbar-search-clear"
                    onClick={() => {
                      setSearchText('');
                      setPage(1);
                    }}
                    aria-label={text.common.clear}
                    title={text.common.clear}
                  >
                    <X size={12} aria-hidden="true" />
                  </button>
                ) : null}
              </label>
              <SelectDropdown
                size="sm"
                className="console-toolbar-select"
                value={statusFilter}
                options={[
                  { value: 'all', label: isZh ? '全部状态' : 'All statuses' },
                  { value: 'active', label: isZh ? '启用中' : 'Active' },
                  { value: 'inactive', label: isZh ? '已停用' : 'Inactive' }
                ]}
                onChange={(value) => {
                  setStatusFilter(value as 'all' | 'active' | 'inactive');
                  setPage(1);
                }}
                ariaLabel={text.admin.plans.fieldActive}
              />
              {hasActiveFilter ? (
                <Button type="button" variant="ghost" size="sm" onClick={resetPlanFilter}>
                  {text.common.reset}
                </Button>
              ) : null}
            </div>
            <div className="console-list-toolbar-right">
              <div className="console-list-toolbar-actions">
                <Button variant="primary" size="sm" leadingIcon={<Plus size={15} />} onClick={openCreate}>
                  {text.admin.plans.create}
                </Button>
              </div>
            </div>
          </div>

          <div className="external-toolbar-row-secondary">
            <div className="external-stat-pills" aria-label={isZh ? '套餐统计摘要' : 'Plan summary'}>
              <span className="external-stat-pill">
                <span className="external-stat-bar is-neutral" aria-hidden="true" />
                <span>{isZh ? '总计' : 'Total'}</span>
                <strong className="external-stat-value">{allPlans.length}</strong>
              </span>
              <span className="external-stat-pill">
                <span className="external-stat-bar is-good" aria-hidden="true" />
                <span>{isZh ? '启用中' : 'Active'}</span>
                <strong className="external-stat-value">{activePlanCount}</strong>
              </span>
              <span className="external-stat-pill">
                <span className="external-stat-bar is-warn" aria-hidden="true" />
                <span>{isZh ? '已停用' : 'Inactive'}</span>
                <strong className="external-stat-value">{inactivePlanCount}</strong>
              </span>
              <span className="external-stat-pill">
                <span className="external-stat-bar is-good" aria-hidden="true" />
                <span>{isZh ? '公开展示' : 'Listed'}</span>
                <strong className="external-stat-value">{listedPlanCount}</strong>
              </span>
              <InfoTip wide text={text.admin.plans.desc} />
            </div>
            <div className="external-toolbar-maint">
              <DataTableViewOptions
                columns={columns}
                hiddenColumnKeys={hiddenColumnKeys}
                onHiddenColumnKeysChange={setHiddenColumnKeys}
                label={text.common.view}
                menuLabel={text.common.toggleColumns}
                resetLabel={text.common.reset}
                emptyLabel={text.common.noToggleColumns}
              />
              <IconButton
                title={text.common.refresh}
                ariaLabel={text.common.refresh}
                onClick={() => plans.refetch()}
                disabled={plans.isFetching}
                className={plans.isFetching ? 'is-pending' : ''}
              >
                <RefreshCw size={14} />
              </IconButton>
            </div>
          </div>
        </div>

        <div className="console-list-table-box">
          <DataTable
            ariaLabel={text.admin.plans.title}
            density="compact"
            emptyLabel={text.admin.plans.empty}
            emptyIcon={<Layers size={18} strokeWidth={1.65} />}
            emptyDescription={text.admin.plans.desc}
            loading={plans.isLoading}
            loadingLabel={text.common.loading}
            error={plans.isError}
            errorLabel={text.admin.plans.empty}
            retryLabel={text.common.retry}
            onRetry={() => plans.refetch()}
            retryPending={plans.isFetching}
            columns={columns}
            hiddenColumnKeys={hiddenColumnKeys}
            onHiddenColumnKeysChange={setHiddenColumnKeys}
            hiddenLabel={text.common.noColumnsSelected}
            showAllColumnsLabel={text.common.showAllColumns}
            rows={rows}
          />
        </div>

        {/* 数据加载完成后保持分页栏展示「总计：N」，不因单页而隐藏 */}
        {plans.data && (
          <div className="console-list-pager-bar">
            <PaginationControls
              page={page}
              totalPages={totalPages}
              totalItems={filteredPlans.length}
              onPageChange={setPage}
            />
          </div>
        )}
      </div>

      <DialogShell
        open={form != null}
        as="form"
        titleId="admin-plan-form-title"
        descriptionId="admin-plan-form-desc"
        onClose={() => { if (!save.isPending) setForm(null); }}
        onSubmit={submitForm}
      >
        {form && (
          <>
            <div className="modal-header">
              <div>
                <h2 id="admin-plan-form-title">{form.id == null ? text.admin.plans.createTitle : text.admin.plans.editTitle}</h2>
                <p id="admin-plan-form-desc">{form.id == null ? text.admin.plans.desc : `${text.admin.plans.fieldCode}: ${form.code}`}</p>
              </div>
              <IconButton
                className="modal-close-btn"
                title={text.common.close}
                ariaLabel={text.common.close}
                onClick={() => setForm(null)}
                disabled={save.isPending}
              >
                <X size={16} aria-hidden="true" />
              </IconButton>
            </div>
            <fieldset className="modal-body min-w-0 text-sm" disabled={save.isPending}>
              <div className="grid gap-3 sm:grid-cols-2">
                <label className="grid gap-1">
                  <span className="text-[var(--muted)]">{text.admin.plans.fieldCode} *</span>
                  <input
                    className="input"
                    value={form.code}
                    disabled={form.id != null}
                    aria-invalid={formErrors.code ? true : undefined}
                    onChange={(event) => setForm({ ...form, code: event.target.value })}
                  />
                  {formErrors.code && <span className="field-error" role="alert">{formErrors.code}</span>}
                </label>
                <label className="grid gap-1">
                  <span className="text-[var(--muted)]">{text.admin.plans.fieldName}</span>
                  <input className="input" value={form.name} onChange={(event) => setForm({ ...form, name: event.target.value })} />
                </label>
                <label className="grid gap-1 sm:col-span-2">
                  <span className="text-[var(--muted)]">{text.admin.plans.fieldTagline}</span>
                  <input
                    className="input"
                    maxLength={160}
                    value={form.tagline}
                    onChange={(event) => setForm({ ...form, tagline: event.target.value })}
                  />
                  <span className="text-xs leading-5 text-[var(--muted)]">{text.admin.plans.taglineHint}</span>
                </label>
                <label className="grid gap-1">
                  <span className="text-[var(--muted)]">{text.admin.plans.fieldSort}</span>
                  <input className="input" type="number" min="0" step="1" value={form.sort_order} onChange={(event) => setForm({ ...form, sort_order: event.target.value })} />
                </label>
                <label className="grid gap-1">
                  <span className="text-[var(--muted)]">{text.admin.plans.fieldPriceMonthly}</span>
                  <input className="input" type="number" min="0" step="0.01" value={form.price_monthly_cents} onChange={(event) => setForm({ ...form, price_monthly_cents: event.target.value })} />
                  <span className="text-xs leading-5 text-[var(--muted)]">{text.admin.plans.priceYuanHint}</span>
                </label>
                <label className="grid gap-1">
                  <span className="text-[var(--muted)]">{text.admin.plans.fieldPriceQuarterly}</span>
                  <input className="input" type="number" min="0" step="0.01" value={form.price_quarterly_cents} onChange={(event) => setForm({ ...form, price_quarterly_cents: event.target.value })} />
                </label>
                <label className="grid gap-1">
                  <span className="text-[var(--muted)]">{text.admin.plans.fieldPriceYearly}</span>
                  <input className="input" type="number" min="0" step="0.01" value={form.price_yearly_cents} onChange={(event) => setForm({ ...form, price_yearly_cents: event.target.value })} />
                </label>
                <div className="flex flex-col gap-2 self-end pb-1">
                  <div className="flex items-center gap-2">
                    <Switch size="sm" checked={form.is_active} onCheckedChange={(checked) => setForm({ ...form, is_active: checked })} />
                    <span>{text.admin.plans.fieldActive}</span>
                  </div>
                  <div className="flex items-center gap-2">
                    <Switch size="sm" checked={form.listed} onCheckedChange={(checked) => setForm({ ...form, listed: checked })} />
                    <span>{text.admin.plans.fieldListed}</span>
                  </div>
                  <div className="flex items-center gap-2">
                    <Switch size="sm" checked={form.featured} onCheckedChange={(checked) => setForm({ ...form, featured: checked })} />
                    <span>{text.admin.plans.fieldFeatured}</span>
                  </div>
                </div>
              </div>
              <div className="my-3 grid gap-3 border-y border-[var(--border)] py-3 sm:grid-cols-2">
                <label className="grid gap-1">
                  <span>{isZh ? '会员等级' : 'Membership tier'}</span>
                  <input className="input" inputMode="numeric" value={form.tier} disabled={form.code.trim() === 'free'}
                    onChange={event => setForm({ ...form, tier: event.target.value })} />
                </label>
                <label className="grid gap-1">
                  <span>{isZh ? '公共域名每月免费建箱' : 'Free public addresses / month'}</span>
                  <input className="input" inputMode="numeric" value={form.domain_free_monthly}
                    onChange={event => setForm({ ...form, domain_free_monthly: event.target.value })} />
                </label>
                <label className="grid gap-1">
                  <span>{isZh ? '高级邮箱租金减免（%）' : 'Rental discount (%)'}</span>
                  <input className="input" inputMode="decimal" value={form.discountPercent}
                    onChange={event => setForm({ ...form, discountPercent: event.target.value })} />
                </label>
                <p className="self-center text-xs leading-5 text-[var(--muted)]">{isZh
                  ? `等级 0 按套餐代码取默认值（当前 ${effectiveTier({ code: form.code.trim(), tier: 0 })}）。最高有效档整档生效。抵扣与减免的 0 表示不赠送。`
                  : `Tier 0 uses the code default (currently ${effectiveTier({ code: form.code.trim(), tier: 0 })}). The highest active plan applies in full. Zero means no credits or discount.`}</p>
              </div>
              {invalidBenefits && <p className="field-error" role="alert">{isZh ? '等级与免费数量须为非负整数，租金减免范围为 0 至 99.99%。' : 'Use non-negative whole tiers and counts. Discount range is 0–99.99%.'}</p>}
              {warnings.map(w => <p className="my-2 break-words text-xs leading-5 text-[var(--warn)]" role="status" key={`${w.higher}-${w.lower}`}>
                {isZh ? `高档 ${w.higher} 的以下权益低于 ${w.lower}` : `${w.higher} has lower benefits than ${w.lower}`} · {w.fields.map(key => benefitLabel(key, text, !isZh)).join(isZh ? '、' : ', ')}
              </p>)}
              {formErrors.prices && <span className="field-error" role="alert">{formErrors.prices}</span>}
              <details className="my-3 border-y border-[var(--border)] py-3" open>
                <summary className="cursor-pointer text-sm font-medium">
                  {text.admin.plans.purchaseLimits}<InfoTip text={text.admin.plans.purchaseLimitsHint} />
                </summary>
                <div className="mt-3 grid gap-3 sm:grid-cols-2">
                  {PURCHASE_QUOTA_KEYS.map(key => {
                    const value = quotaDraft && Object.hasOwn(quotaDraft, key) ? quotaDraft[key] : 0;
                    const valid = validQuotaValue(value);
                    return <label className="grid min-w-0 gap-1" key={key}>
                      <span className="text-[var(--muted)]">{benefitLabel(key, text, !isZh)}</span>
                      <input className="input" inputMode="numeric" disabled={!quotaDraft}
                        value={typeof value === 'number' || typeof value === 'string' ? String(value) : ''}
                        aria-invalid={!valid || undefined}
                        onChange={event => {
                          const raw = event.target.value;
                          const value = parseNonNegativeInt(raw);
                          setForm({ ...form, quota_json: JSON.stringify({ ...quotaDraft, [key]: value ?? raw }, null, 2) });
                        }} />
                    </label>;
                  })}
                </div>
              </details>
              <label className="grid gap-1">
                <span className="text-[var(--muted)]">{text.admin.plans.fieldQuotaJson}</span>
                <span className="text-xs leading-5 text-[var(--muted)]">{text.admin.plans.quotaJsonHint}</span>
                <textarea
                  className="input-textarea"
                  rows={8}
                  spellCheck={false}
                  value={form.quota_json}
                  aria-invalid={quotaValues == null || undefined}
                  onChange={(event) => setForm({ ...form, quota_json: event.target.value })}
                />
                {quotaValues == null && <span className="field-error" role="alert">{text.admin.plans.quotaJsonInvalid}</span>}
              </label>
            </fieldset>
            <div className="modal-footer">
              <Button variant="secondary" type="button" onClick={() => setForm(null)} disabled={save.isPending}>
                {text.common.cancel}
              </Button>
              <Button
                variant="primary"
                type="submit"
                loading={save.isPending}
                disabled={
                  save.isPending
                  || Boolean(invalidBenefits)
                  || !form.code.trim()
                  || form.code.trim().length > 40
                  || yuanInputToCents(form.price_monthly_cents) == null
                  || yuanInputToCents(form.price_quarterly_cents) == null
                  || yuanInputToCents(form.price_yearly_cents) == null
                  || parseNonNegativeInt(form.sort_order) == null
                  || quotaValues == null
                }
              >
                {form.id == null ? text.admin.plans.create : text.admin.plans.save}
              </Button>
            </div>
          </>
        )}
      </DialogShell>
    </AdminPageFrame>
  );
}
