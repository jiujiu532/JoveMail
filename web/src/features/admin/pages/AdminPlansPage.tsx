import { useMemo, useState } from 'react';
import type { FormEvent } from 'react';
import { useMutation, useQuery, useQueryClient } from '@tanstack/react-query';
import { Plus, RefreshCw, SquarePen } from 'lucide-react';
import { toast } from 'sonner';
import type { PlanDTO, PlanQuotaValues } from '../../../api';
import { api, patchJSON, postJSON, quotaDimensionLabelKey } from '../../../api';
import { useText } from '../../../locales';
import { queryKeys } from '../../../lib/queryKeys';
import { Button, Switch } from '../../../components/ui';
import { DataTable, DialogShell, IconButton, PaginationControls } from '../../../components/shared';
import type { DataTableColumn, DataTableRow } from '../../../components/shared';
import { AdminPageFrame } from '../components/AdminPageFrame';

type PlanFormState = {
  id: number | null;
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
  quota_json: string;
};

type PlanFormErrors = Partial<Record<'code' | 'prices' | 'quota_json', string>>;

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
  quota_json: '{\n  "mailboxes_total": 10,\n  "api_call_daily": 200\n}'
});

// 价格输入层使用元（UX-4：原「分」标签与表格 ¥ 显示打架）；换算集中在两个函数。
const centsToYuanInput = (cents: number) => (cents / 100).toFixed(2);
const yuanInputToCents = (value: string): number | null => {
  const trimmed = value.trim();
  if (!/^\d+(\.\d{1,2})?$/.test(trimmed)) return null;
  return Math.round(Number(trimmed) * 100);
};

const formFromPlan = (plan: PlanDTO): PlanFormState => ({
  id: plan.id,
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

function parseNonNegativeInt(value: string): number | null {
  const trimmed = value.trim();
  if (!/^\d+$/.test(trimmed)) return null;
  return Number(trimmed);
}

// 与 internal/quota 白名单同源的合法维度键（quotaDimensionLabelKey 已逐一枚举
// 13 维，复用它避免第二份键清单）。
function isKnownQuotaDimension(key: string): boolean {
  return quotaDimensionLabelKey(key) != null;
}

// F10：键名必须落在 quota 白名单、值必须为非负整数（0=无限，负值拒绝）。
function validatePlanQuotaJSON(raw: string): PlanQuotaValues | null {
  try {
    const parsed = JSON.parse(raw) as unknown;
    if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) return null;
    const entries = Object.entries(parsed as Record<string, unknown>);
    const quota: PlanQuotaValues = {};
    for (const [key, value] of entries) {
      if (!isKnownQuotaDimension(key)) return null;
      if (typeof value !== 'number' || !Number.isInteger(value) || value < 0) return null;
      quota[key] = value;
    }
    return quota;
  } catch {
    return null;
  }
}

function quotaSummaryLabel(plan: PlanDTO, text: ReturnType<typeof useText>) {
  try {
    const parsed = JSON.parse(plan.quota_json) as unknown;
    if (parsed && typeof parsed === 'object' && !Array.isArray(parsed)) {
      return text.admin.plans.quotaSummary.replace('{count}', String(Object.keys(parsed).length));
    }
  } catch {
    // fall through
  }
  return '-';
}

function buildPlanPayload(form: PlanFormState, quota: PlanQuotaValues) {
  return {
    code: form.code.trim(),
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
  const queryClient = useQueryClient();
  const [page, setPage] = useState(1);
  const pageSize = 20;
  const [form, setForm] = useState<PlanFormState | null>(null);
  const [formErrors, setFormErrors] = useState<PlanFormErrors>({});

  const plans = useQuery({
    queryKey: queryKeys.admin.plansRoot,
    queryFn: () => api<{ plans: PlanDTO[] }>('/api/admin/plans')
  });

  const allPlans = useMemo(() => plans.data?.plans || [], [plans.data]);
  const totalPages = Math.max(1, Math.ceil(allPlans.length / pageSize));
  const pagedPlans = allPlans.slice((page - 1) * pageSize, page * pageSize);

  const save = useMutation({
    mutationFn: (payload: { form: PlanFormState; body: ReturnType<typeof buildPlanPayload> }) =>
      payload.form.id == null
        ? postJSON<PlanDTO>('/api/admin/plans', payload.body)
        : patchJSON<PlanDTO>(`/api/admin/plans/${payload.form.id}`, payload.body),
    onSuccess: () => {
      toast.success(text.admin.plans.saveSuccess);
      setForm(null);
      queryClient.invalidateQueries({ queryKey: queryKeys.admin.plansRoot });
      // 公开定价页与管理端共用同一份套餐目录。
      queryClient.invalidateQueries({ queryKey: queryKeys.plans });
    },
    onError: (error) => toast.error(error instanceof Error ? error.message : String(error))
  });

  const openCreate = () => {
    setFormErrors({});
    setForm(emptyForm());
  };

  const openEdit = (plan: PlanDTO) => {
    setFormErrors({});
    setForm(formFromPlan(plan));
  };

  const submitForm = (event: FormEvent) => {
    event.preventDefault();
    if (!form || save.isPending) return;
    const errors: PlanFormErrors = {};
    const code = form.code.trim();
    if (!code || code.length > 40) errors.code = text.admin.plans.codeRequired;
    const priceFields = [form.price_monthly_cents, form.price_quarterly_cents, form.price_yearly_cents];
    if (priceFields.some((value) => yuanInputToCents(value) == null)) {
      errors.prices = text.admin.plans.priceInvalid;
    }
    if (parseNonNegativeInt(form.sort_order) == null || parseNonNegativeInt(form.duration_days) == null) {
      errors.prices = text.admin.plans.priceInvalid;
    }
    const quota = validatePlanQuotaJSON(form.quota_json);
    if (quota == null) errors.quota_json = text.admin.plans.quotaJsonInvalid;
    setFormErrors(errors);
    if (Object.keys(errors).length > 0 || quota == null) return;
    save.mutate({ form, body: buildPlanPayload(form, quota) });
  };

  const columns: DataTableColumn[] = [
    { key: 'code', header: text.admin.plans.fieldCode, minWidth: '8rem' },
    { key: 'name', header: text.admin.plans.fieldName, minWidth: '10rem' },
    { key: 'sort', header: text.admin.plans.fieldSort, align: 'right', width: '7rem' },
    { key: 'monthly', header: text.admin.plans.fieldPriceMonthly, align: 'right', width: '10rem' },
    { key: 'yearly', header: text.admin.plans.fieldPriceYearly, align: 'right', width: '10rem' },
    { key: 'duration', header: text.admin.plans.fieldDuration, align: 'right', width: '10rem' },
    { key: 'active', header: text.admin.plans.fieldActive, align: 'center', width: '7rem' },
    { key: 'listed', header: text.admin.plans.fieldListed, align: 'center', width: '7rem' },
    { key: 'quota', header: text.admin.plans.fieldQuota, minWidth: '9rem' },
    { key: 'actions', role: 'actions', header: text.admin.orders.colAction, align: 'right', width: '6rem' }
  ];

  const rows: DataTableRow[] = pagedPlans.map((plan) => ({
    key: plan.id,
    cells: [
      <code key="code">{plan.code}</code>,
      plan.name || '-',
      <span className="tabular-nums" key="sort">{plan.sort_order}</span>,
      <span className="tabular-nums" key="monthly">¥{(plan.price_monthly_cents / 100).toFixed(2)}</span>,
      <span className="tabular-nums" key="yearly">¥{(plan.price_yearly_cents / 100).toFixed(2)}</span>,
      <span className="tabular-nums" key="duration">{plan.duration_days === 0 ? '∞' : `${plan.duration_days}d`}</span>,
      <span key="active">{plan.is_active ? text.common.enabled : text.common.disabled}</span>,
      <span key="listed">{plan.listed === false ? text.common.disabled : text.common.enabled}</span>,
      quotaSummaryLabel(plan, text),
      <IconButton key="edit" title={text.admin.plans.edit} onClick={() => openEdit(plan)}>
        <SquarePen size={14} />
      </IconButton>
    ]
  }));

  return (
    <AdminPageFrame
      title={text.page['admin-plans']}
      description={text.admin.plans.desc}
      actions={(
        <div className="flex items-center gap-2">
          <button
            className="btn-secondary"
            onClick={() => plans.refetch()}
            disabled={plans.isFetching}
            aria-label={text.common.refresh}
          >
            <RefreshCw size={16} className={plans.isFetching ? 'animate-spin' : ''} aria-hidden="true" />
            {text.common.refresh}
          </button>
          <Button variant="primary" leadingIcon={<Plus size={16} />} onClick={openCreate}>
            {text.admin.plans.create}
          </Button>
        </div>
      )}
    >
      <section className="panel p-4 text-sm text-[var(--muted)]">
        {text.adminPlaceholders.planeHint}
      </section>
      <section className="panel admin-table-panel" id="admin-plans">
        <DataTable
          ariaLabel={text.admin.plans.title}
          density="compact"
          emptyLabel={text.admin.plans.empty}
          loading={plans.isLoading}
          loadingLabel={text.common.loading}
          error={plans.isError}
          errorLabel={text.admin.plans.empty}
          retryLabel={text.common.retry}
          onRetry={() => plans.refetch()}
          retryPending={plans.isFetching}
          columns={columns}
          rows={rows}
        />
        {totalPages > 1 && (
          <PaginationControls page={page} totalPages={totalPages} onPageChange={setPage} />
        )}
      </section>

      <DialogShell
        open={form != null}
        as="form"
        titleId="admin-plan-form-title"
        descriptionId="admin-plan-form-desc"
        onClose={() => setForm(null)}
        onSubmit={submitForm}
      >
        {form && (
          <>
            <div className="modal-header">
              <div>
                <h2 id="admin-plan-form-title">{form.id == null ? text.admin.plans.createTitle : text.admin.plans.editTitle}</h2>
                <p id="admin-plan-form-desc">{form.id == null ? text.admin.plans.desc : `${text.admin.plans.fieldCode}: ${form.code}`}</p>
              </div>
            </div>
            <div className="grid gap-3 py-2 text-sm">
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
                  <span className="text-[var(--muted)]">{text.admin.plans.fieldDuration}</span>
                  <input className="input" type="number" min="0" step="1" value={form.duration_days} onChange={(event) => setForm({ ...form, duration_days: event.target.value })} />
                  <span className="text-xs leading-5 text-[var(--muted)]">{text.admin.plans.durationHint}</span>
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
                    <Switch checked={form.is_active} onCheckedChange={(checked) => setForm({ ...form, is_active: checked })} />
                    <span>{text.admin.plans.fieldActive}</span>
                  </div>
                  <div className="flex items-center gap-2">
                    <Switch checked={form.listed} onCheckedChange={(checked) => setForm({ ...form, listed: checked })} />
                    <span>{text.admin.plans.fieldListed}</span>
                  </div>
                  <div className="flex items-center gap-2">
                    <Switch checked={form.featured} onCheckedChange={(checked) => setForm({ ...form, featured: checked })} />
                    <span>{text.admin.plans.fieldFeatured}</span>
                  </div>
                </div>
              </div>
              {formErrors.prices && <span className="field-error" role="alert">{formErrors.prices}</span>}
              <label className="grid gap-1">
                <span className="text-[var(--muted)]">{text.admin.plans.fieldQuotaJson}</span>
                <textarea
                  className="input-textarea"
                  rows={8}
                  spellCheck={false}
                  value={form.quota_json}
                  aria-invalid={formErrors.quota_json ? true : undefined}
                  onChange={(event) => setForm({ ...form, quota_json: event.target.value })}
                />
                {formErrors.quota_json && <span className="field-error" role="alert">{formErrors.quota_json}</span>}
              </label>
            </div>
            <div className="confirm-modal-actions">
              <Button variant="secondary" type="button" onClick={() => setForm(null)} disabled={save.isPending}>
                {text.common.cancel}
              </Button>
              <Button
                variant="primary"
                type="submit"
                loading={save.isPending}
                disabled={!form.code.trim()}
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
