import { useEffect, useMemo, useState } from 'react';
import type { FormEvent } from 'react';
import { useMutation, useQuery, useQueryClient } from '@tanstack/react-query';
import {
  AlertTriangle,
  History,
  Layers,
  Plus,
  RefreshCw,
  SearchX,
  SquarePen,
  X,
} from 'lucide-react';
import { toast } from 'sonner';
import type { PlanQuotaValues } from '../../../api';
import { api, patchJSON, postJSON } from '../../../api';
import {
  ConfigHistoryDrawer,
  ConfirmModal,
  DEFAULT_STANDARD_PAGE_SIZE,
  DataTable,
  DataTableViewOptions,
  DataWorkbenchToolbar,
  DateTimeRangePicker,
  DialogShell,
  IconButton,
  InfoTip,
  PaginationControls,
  STANDARD_PAGE_SIZE_OPTIONS,
  SelectDropdown,
} from '../../../components/shared';
import type {
  ConfigHistoryDetailItem,
  ConfigHistorySummaryItem,
  DataTableColumn,
  DataTableRow,
  DataWorkbenchStatItem,
} from '../../../components/shared';
import { Button, Switch } from '../../../components/ui';
import type { SettingsConflictDiff, SettingsConflictState } from '../../../hooks';
import { useDirtyNavigationGuard } from '../../../hooks/useDirtyNavigationGuard';
import { useSessionUser } from '../../../hooks/useSessionUser';
import { useTableUrlState } from '../../../hooks/useTableUrlState';
import { useTableViewPreferences } from '../../../hooks/useTableViewPreferences';
import { planSaveErrorMessage } from '../../../lib/billingErrors';
import { isVersionConflictError } from '../../../lib/openapiClient';
import { queryKeys } from '../../../lib/queryKeys';
import { isQuotaDimensionKey } from '../../../lib/quotaDimensions';
import { matchesTimeRange } from '../../../lib/timeRange';
import { useText } from '../../../locales';
import { useAppStore } from '../../../store';
import {
  parseCents as yuanInputToCents,
  yuan as centsToYuanInput,
  wholeNumber as parseNonNegativeInt,
  type BillingPlan,
} from '../../billing/contracts';
import { benefitLabel, effectiveTier, reducedBenefits } from '../../billing/planBenefits';
import { AdminPageFrame } from '../components/AdminPageFrame';
import '../../../styles/automation.css';
import '../../../styles/data-workspace.css';

type PlanStatusFilter = 'all' | 'active' | 'inactive';

type AdminPlanFilters = {
  status: PlanStatusFilter;
};

const STATUS_FILTERS: readonly PlanStatusFilter[] = ['all', 'active', 'inactive'];
const DEFAULT_PLAN_FILTERS: AdminPlanFilters = { status: 'all' };
const PLAN_FILTER_OPTIONS = { status: STATUS_FILTERS } as const;

export type PlanSafeSnapshot = {
  code: string;
  name: string;
  tagline: string;
  sort_order: number;
  is_active: boolean;
  featured: boolean;
  listed: boolean;
  price_monthly_cents: number;
  price_quarterly_cents: number;
  price_yearly_cents: number;
  duration_days: number;
  tier: number;
  domain_free_monthly: number;
  rental_discount_bps: number;
  quota_json: string;
};

type VersionedBillingPlan = BillingPlan & { version: number };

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
  'mailboxes_total',
  'domain_mailbox_daily',
  'domain_mailbox_batch',
  'advanced_lease_total',
  'advanced_lease_daily',
  'advanced_lease_batch',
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
  quota_json: '{\n  "mailboxes_total": 10,\n  "api_call_daily": 200\n}',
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
  quota_json: plan.quota_json,
});

function formFromSnapshot(
  snapshot: PlanSafeSnapshot,
  baseline: BillingPlan
): PlanFormState {
  let formattedQuota = snapshot.quota_json;
  const parsed = parseQuotaDraft(snapshot.quota_json);
  if (parsed) {
    formattedQuota = JSON.stringify(parsed, null, 2);
  }
  return {
    id: baseline.id,
    // 载入历史快照仅填充草稿，必须保留当前线上基线的版本号用于 expected_version 并发校验。
    version: baseline.version ?? 1,
    code: snapshot.code || baseline.code,
    name: snapshot.name ?? '',
    tagline: snapshot.tagline ?? '',
    sort_order: String(snapshot.sort_order ?? 0),
    is_active: Boolean(snapshot.is_active),
    featured: Boolean(snapshot.featured),
    listed: snapshot.listed !== false,
    price_monthly_cents: centsToYuanInput(snapshot.price_monthly_cents ?? 0),
    price_quarterly_cents: centsToYuanInput(snapshot.price_quarterly_cents ?? 0),
    price_yearly_cents: centsToYuanInput(snapshot.price_yearly_cents ?? 0),
    duration_days: String(snapshot.duration_days ?? 0),
    tier: String(snapshot.tier ?? 0),
    domain_free_monthly: String(snapshot.domain_free_monthly ?? 0),
    discountPercent: centsToYuanInput(snapshot.rental_discount_bps ?? 0),
    quota_json: formattedQuota,
  };
}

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
  return Object.entries(draft).every(
    ([key, value]) => isQuotaDimensionKey(key) && validQuotaValue(value)
  );
}

function canonicalQuotaString(raw: string): string {
  const parsed = parseQuotaDraft(raw);
  if (!parsed) return raw.trim();
  const sorted: Record<string, unknown> = {};
  for (const key of Object.keys(parsed).sort()) {
    sorted[key] = parsed[key];
  }
  return JSON.stringify(sorted);
}

function canonicalPlanFormSignature(form: PlanFormState): string {
  const normCents = (raw: string) => {
    const parsed = yuanInputToCents(raw);
    return parsed !== null ? parsed : `invalid:${raw.trim()}`;
  };
  const normInt = (raw: string) => {
    const parsed = parseNonNegativeInt(raw);
    return parsed !== null ? parsed : `invalid:${raw.trim()}`;
  };
  return JSON.stringify({
    code: form.code.trim(),
    name: form.name.trim(),
    tagline: form.tagline.trim(),
    sort_order: normInt(form.sort_order),
    is_active: form.is_active,
    featured: form.featured,
    listed: form.listed,
    price_monthly_cents: normCents(form.price_monthly_cents),
    price_quarterly_cents: normCents(form.price_quarterly_cents),
    price_yearly_cents: normCents(form.price_yearly_cents),
    duration_days: normInt(form.duration_days),
    tier: normInt(form.tier),
    domain_free_monthly: normInt(form.domain_free_monthly),
    rental_discount_bps: normCents(form.discountPercent),
    quota_json: canonicalQuotaString(form.quota_json),
  });
}

function quotaSummaryLabel(plan: BillingPlan, text: ReturnType<typeof useText>) {
  const draft = parseQuotaDraft(plan.quota_json);
  return draft
    ? text.admin.plans.quotaSummary.replace('{count}', String(Object.keys(draft).length))
    : '-';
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
      className={
        enabled ? 'status-pill status-ok' : 'status-pill bg-[var(--soft)] text-[var(--muted)]'
      }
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
    quota_json: JSON.stringify(quota),
  };
}

function formatPlanFieldLabel(
  field: string,
  text: ReturnType<typeof useText>,
  isZh: boolean
): string {
  if (field.startsWith('quota.')) {
    const dim = field.slice('quota.'.length);
    return `${isZh ? '配额' : 'Quota'} · ${benefitLabel(dim, text, !isZh)}`;
  }
  const labels: Record<string, [string, string]> = {
    code: ['套餐标识', 'Code'],
    name: ['显示名', 'Name'],
    tagline: ['定价卡短句', 'Tagline'],
    sort_order: ['排序值', 'Sort order'],
    is_active: ['在售状态', 'Active'],
    featured: ['推荐档', 'Featured'],
    listed: ['公开上架', 'Listed'],
    price_monthly_cents: ['月价', 'Monthly price'],
    price_quarterly_cents: ['季价', 'Quarterly price'],
    price_yearly_cents: ['年价', 'Yearly price'],
    duration_days: ['有效期（天）', 'Duration (days)'],
    tier: ['会员等级', 'Membership tier'],
    domain_free_monthly: ['每月免费公共建箱', 'Free public mailboxes / mo'],
    rental_discount_bps: ['高级邮箱租金减免', 'Rental discount'],
    quota_json: ['配额明细 JSON', 'Quota JSON'],
  };
  const found = labels[field];
  return found ? (isZh ? found[0] : found[1]) : field;
}

function formatPlanFieldValue(field: string, value: unknown, isZh: boolean): string {
  if (value === undefined || value === null || value === '') return '—';
  if (
    (field === 'price_monthly_cents' ||
      field === 'price_quarterly_cents' ||
      field === 'price_yearly_cents') &&
    typeof value === 'number' &&
    Number.isFinite(value)
  ) {
    return `¥${centsToYuanInput(value)}`;
  }
  if (field === 'rental_discount_bps' && typeof value === 'number' && Number.isFinite(value)) {
    return `${centsToYuanInput(value)}%`;
  }
  if (typeof value === 'boolean') {
    return value ? (isZh ? '是' : 'Yes') : isZh ? '否' : 'No';
  }
  if (typeof value === 'number' || typeof value === 'string') return String(value);
  try {
    return JSON.stringify(value);
  } catch {
    return String(value);
  }
}

function computePlanConflictDiffs(latest: BillingPlan, form: PlanFormState): SettingsConflictDiff[] {
  const diffs: SettingsConflictDiff[] = [];
  const latestForm = formFromPlan(latest);
  const compareNumericCents = (
    field: 'price_monthly_cents' | 'price_quarterly_cents' | 'price_yearly_cents',
    latestVal: number,
    draftRaw: string
  ) => {
    const draftCents = yuanInputToCents(draftRaw);
    if (draftCents !== latestVal) {
      diffs.push({
        field,
        latestValue: latestVal,
        draftValue: draftCents !== null ? draftCents : draftRaw,
      });
    }
  };
  const compareText = (
    field: 'name' | 'tagline',
    latestVal: string,
    draftVal: string
  ) => {
    if (latestVal.trim() !== draftVal.trim()) {
      diffs.push({ field, latestValue: latestVal, draftValue: draftVal.trim() });
    }
  };
  const compareInt = (
    field: 'sort_order' | 'tier' | 'domain_free_monthly' | 'duration_days',
    latestVal: number,
    draftRaw: string
  ) => {
    const draftInt = parseNonNegativeInt(draftRaw);
    if (draftInt !== latestVal) {
      diffs.push({
        field,
        latestValue: latestVal,
        draftValue: draftInt !== null ? draftInt : draftRaw,
      });
    }
  };
  const compareBool = (
    field: 'is_active' | 'featured' | 'listed',
    latestVal: boolean,
    draftVal: boolean
  ) => {
    if (latestVal !== draftVal) {
      diffs.push({ field, latestValue: latestVal, draftValue: draftVal });
    }
  };

  compareText('name', latest.name || '', form.name);
  compareText('tagline', latest.tagline || '', form.tagline);
  compareInt('sort_order', latest.sort_order, form.sort_order);
  compareBool('is_active', latest.is_active, form.is_active);
  compareBool('listed', latest.listed !== false, form.listed);
  compareBool('featured', Boolean(latest.featured), form.featured);
  compareNumericCents('price_monthly_cents', latest.price_monthly_cents, form.price_monthly_cents);
  compareNumericCents(
    'price_quarterly_cents',
    latest.price_quarterly_cents,
    form.price_quarterly_cents
  );
  compareNumericCents('price_yearly_cents', latest.price_yearly_cents, form.price_yearly_cents);
  compareInt('tier', latest.tier, form.tier);
  compareInt('domain_free_monthly', latest.domain_free_monthly, form.domain_free_monthly);

  const draftDiscount = yuanInputToCents(form.discountPercent);
  if (draftDiscount !== latest.rental_discount_bps) {
    diffs.push({
      field: 'rental_discount_bps',
      latestValue: latest.rental_discount_bps,
      draftValue: draftDiscount !== null ? draftDiscount : form.discountPercent,
    });
  }

  if (canonicalQuotaString(latestForm.quota_json) !== canonicalQuotaString(form.quota_json)) {
    const latestQuota = parseQuotaDraft(latest.quota_json);
    const draftQuota = parseQuotaDraft(form.quota_json);
    if (latestQuota && draftQuota) {
      const keys = Array.from(
        new Set([...Object.keys(latestQuota), ...Object.keys(draftQuota)])
      ).sort();
      for (const key of keys) {
        if (latestQuota[key] !== draftQuota[key]) {
          diffs.push({
            field: `quota.${key}`,
            latestValue: latestQuota[key],
            draftValue: draftQuota[key],
          });
        }
      }
    } else {
      diffs.push({
        field: 'quota_json',
        latestValue: latest.quota_json,
        draftValue: form.quota_json,
      });
    }
  }
  return diffs;
}

export function AdminPlansPage() {
  const text = useText();
  const isZh = useAppStore((state) => state.language) === 'zh-CN';
  const queryClient = useQueryClient();
  const user = useSessionUser();

  const urlState = useTableUrlState<AdminPlanFilters>({
    defaultPageSize: DEFAULT_STANDARD_PAGE_SIZE,
    pageSizeOptions: STANDARD_PAGE_SIZE_OPTIONS,
    searchParam: 'q',
    defaultFilters: DEFAULT_PLAN_FILTERS,
    filterOptions: PLAN_FILTER_OPTIONS,
    createdFromParam: 'created_from',
    createdBeforeParam: 'created_before',
  });

  const statusFilter = urlState.filters.status;
  const [resetVersion, setResetVersion] = useState(0);

  const [form, setForm] = useState<PlanFormState | null>(null);
  const [editBaseline, setEditBaseline] = useState<BillingPlan | null>(null);
  const [restoredFromVersion, setRestoredFromVersion] = useState<number | null>(null);
  const [conflict, setConflict] = useState<SettingsConflictState<VersionedBillingPlan> | null>(null);
  const [formErrors, setFormErrors] = useState<PlanFormErrors>({});
  const [confirmDiscardOpen, setConfirmDiscardOpen] = useState(false);

  const [historyPlanId, setHistoryPlanId] = useState<number | null>(null);
  const [selectedHistoryVersion, setSelectedHistoryVersion] = useState<number | null>(null);

  const plans = useQuery({
    queryKey: queryKeys.admin.plansRoot,
    queryFn: () => api<{ plans: BillingPlan[] }>('/api/admin/plans'),
  });

  const allPlans = useMemo(() => plans.data?.plans || [], [plans.data]);

  const filteredPlans = useMemo(() => {
    const keyword = urlState.search.trim().toLowerCase();
    return allPlans.filter((plan) => {
      if (statusFilter === 'active' && !plan.is_active) return false;
      if (statusFilter === 'inactive' && plan.is_active) return false;
      if (urlState.timeRange) {
        if (!plan.created_at || !matchesTimeRange(plan.created_at, urlState.timeRange)) {
          return false;
        }
      }
      if (!keyword) return true;
      return (
        plan.code.toLowerCase().includes(keyword) ||
        (plan.name || '').toLowerCase().includes(keyword) ||
        (plan.tagline || '').toLowerCase().includes(keyword)
      );
    });
  }, [allPlans, statusFilter, urlState.search, urlState.timeRange]);

  const activePlanCount = allPlans.filter((plan) => plan.is_active).length;
  const inactivePlanCount = allPlans.length - activePlanCount;
  const listedPlanCount = allPlans.filter((plan) => plan.listed !== false).length;
  const hasActiveFilter =
    Boolean(urlState.search.trim()) ||
    statusFilter !== 'all' ||
    Boolean(urlState.timeRange) ||
    urlState.missingSearchKeyword ||
    urlState.queryScopeDegraded;

  const resetPlanFilter = () => {
    urlState.resetAll({ keepPageSize: true });
    setResetVersion((v) => v + 1);
  };

  const { page: urlPage, clampPage } = urlState;
  const totalPages = Math.max(1, Math.ceil(filteredPlans.length / urlState.pageSize));
  const effectivePage = Math.min(urlPage, totalPages);
  const pagedPlans = filteredPlans.slice(
    (effectivePage - 1) * urlState.pageSize,
    effectivePage * urlState.pageSize
  );

  useEffect(() => {
    if (plans.data && urlPage > totalPages) {
      clampPage(totalPages);
    }
  }, [clampPage, plans.data, totalPages, urlPage]);

  const historyPlan = useMemo<BillingPlan | null>(() => {
    if (historyPlanId == null) return null;
    const fromList = allPlans.find((item) => item.id === historyPlanId);
    if (fromList) return fromList;
    if (editBaseline && editBaseline.id === historyPlanId) return editBaseline;
    return null;
  }, [allPlans, editBaseline, historyPlanId]);

  const planHistoryList = useQuery({
    queryKey: queryKeys.admin.planHistoryRoot(historyPlanId ?? 0),
    queryFn: ({ signal }) =>
      api<{ items: ConfigHistorySummaryItem[] }>(`/api/admin/plans/${historyPlanId}/history`, {
        signal,
      }),
    enabled: historyPlanId != null,
    staleTime: 10_000,
  });

  const historyItems = useMemo(
    () => planHistoryList.data?.items ?? [],
    [planHistoryList.data]
  );

  useEffect(() => {
    if (historyPlanId == null) return;
    if (historyItems.length === 0) return;
    if (
      selectedHistoryVersion == null ||
      !historyItems.some((item) => item.version === selectedHistoryVersion)
    ) {
      setSelectedHistoryVersion(historyItems[0].version);
    }
  }, [historyItems, historyPlanId, selectedHistoryVersion]);

  const planHistoryDetail = useQuery({
    queryKey: queryKeys.admin.planHistoryVersion(historyPlanId ?? 0, selectedHistoryVersion),
    queryFn: ({ signal }) =>
      api<ConfigHistoryDetailItem<PlanSafeSnapshot>>(
        `/api/admin/plans/${historyPlanId}/history/${selectedHistoryVersion}`,
        { signal }
      ),
    enabled: historyPlanId != null && selectedHistoryVersion != null,
    staleTime: 30_000,
  });

  const isFormDirty = useMemo(() => {
    if (!form) return false;
    if (form.id != null && editBaseline != null) {
      const changed =
        canonicalPlanFormSignature(form) !==
        canonicalPlanFormSignature(formFromPlan(editBaseline));
      return changed || restoredFromVersion != null;
    }
    return canonicalPlanFormSignature(form) !== canonicalPlanFormSignature(emptyForm());
  }, [editBaseline, form, restoredFromVersion]);

  const discount = form && yuanInputToCents(form.discountPercent);
  const invalidBenefits =
    form &&
    (parseNonNegativeInt(form.tier) == null ||
      parseNonNegativeInt(form.domain_free_monthly) == null ||
      discount == null ||
      discount >= 10000);
  const quotaDraft = form && parseQuotaDraft(form.quota_json);
  const quotaValues = quotaDraft && validPlanQuota(quotaDraft) ? quotaDraft : null;
  const warnings =
    form?.code.trim() && !invalidBenefits && quotaValues
      ? reducedBenefits({ ...buildPlanPayload(form, quotaValues), id: form.id ?? 0 }, allPlans)
      : [];

  const syncPlanIntoCache = (savedPlan: BillingPlan) => {
    queryClient.setQueryData<{ plans: BillingPlan[] }>(queryKeys.admin.plansRoot, (current) => {
      if (!current) return { plans: [savedPlan] };
      const exists = current.plans.some((item) => item.id === savedPlan.id);
      return {
        plans: exists
          ? current.plans.map((item) => (item.id === savedPlan.id ? savedPlan : item))
          : [...current.plans, savedPlan],
      };
    });
  };

  const closeFormImmediate = () => {
    setForm(null);
    setEditBaseline(null);
    setRestoredFromVersion(null);
    setConflict(null);
    setFormErrors({});
    setConfirmDiscardOpen(false);
  };

  const mutationKey = ['admin-plan-save'];
  const save = useMutation({
    mutationKey,
    mutationFn: (payload: {
      form: PlanFormState;
      expectedVersion: number;
      restoredFrom: number | null;
      body: ReturnType<typeof buildPlanPayload>;
    }) =>
      payload.form.id == null
        ? postJSON<BillingPlan>('/api/admin/plans', payload.body)
        : patchJSON<BillingPlan>(`/api/admin/plans/${payload.form.id}`, {
            ...payload.body,
            expected_version: payload.expectedVersion,
            ...(payload.restoredFrom != null
              ? { restored_from_version: payload.restoredFrom }
              : {}),
          }),
    onSuccess: (savedPlan) => {
      toast.success(text.admin.plans.saveSuccess);
      // 立即同步回写新 version 到套餐列表缓存，避免连续打开编辑弹窗命中旧版本导致 409。
      syncPlanIntoCache(savedPlan);
      closeFormImmediate();
      void queryClient.invalidateQueries({ queryKey: queryKeys.admin.plansRoot });
      void queryClient.invalidateQueries({ queryKey: queryKeys.plans });
      void queryClient.invalidateQueries({ queryKey: queryKeys.admin.planHistoryRoot(savedPlan.id) });
      void queryClient.invalidateQueries({ queryKey: queryKeys.billing.balanceRoot });
      void queryClient.invalidateQueries({ queryKey: queryKeys.quotaUsage });
    },
    onError: (error, variables) => {
      if (isVersionConflictError<BillingPlan>(error)) {
        const latest: VersionedBillingPlan = {
          ...error.data.latest,
          version:
            typeof error.data.latest.version === 'number' && error.data.latest.version > 0
              ? error.data.latest.version
              : error.data.current_version,
        };
        const diffs = computePlanConflictDiffs(latest, variables.form);
        setConflict({
          currentVersion: error.data.current_version,
          latest,
          diffs,
          message: error.message,
        });
        toast.error(planSaveErrorMessage(error, text));
        return;
      }
      toast.error(planSaveErrorMessage(error, text));
    },
  });

  useDirtyNavigationGuard(
    isFormDirty && !save.isPending,
    isZh ? '套餐表单存在未保存更改，确定离开吗？' : 'Discard unsaved plan changes?'
  );

  const openCreate = () => {
    setFormErrors({});
    setEditBaseline(null);
    setRestoredFromVersion(null);
    setConflict(null);
    setForm(emptyForm());
  };

  const openEdit = (plan: BillingPlan) => {
    setFormErrors({});
    setEditBaseline(plan);
    setRestoredFromVersion(null);
    setConflict(null);
    setForm(formFromPlan(plan));
  };

  const openHistory = (plan: BillingPlan) => {
    setHistoryPlanId(plan.id);
    setSelectedHistoryVersion(null);
  };

  const requestCloseForm = () => {
    if (save.isPending) return;
    if (isFormDirty) {
      setConfirmDiscardOpen(true);
      return;
    }
    closeFormImmediate();
  };

  const handleLoadHistoricalDraft = (snapshot: PlanSafeSnapshot, fromVersion: number) => {
    if (!historyPlan) return;
    const targetBaseline =
      editBaseline && editBaseline.id === historyPlan.id ? editBaseline : historyPlan;
    const nextDraft = formFromSnapshot(snapshot, targetBaseline);
    setEditBaseline(targetBaseline);
    setForm(nextDraft);
    setFormErrors({});
    setConflict(null);
    setRestoredFromVersion(fromVersion);
    toast.success(
      isZh
        ? `已将历史版本 v${fromVersion} 载入草稿，核对后手动保存才会生效。`
        : `Loaded v${fromVersion} into draft. Review and save manually to publish.`
    );
  };

  const handleReloadLatestConflict = () => {
    if (!conflict) return;
    const latest = conflict.latest;
    syncPlanIntoCache(latest);
    setEditBaseline(latest);
    setForm(formFromPlan(latest));
    setRestoredFromVersion(null);
    setConflict(null);
    setFormErrors({});
    void queryClient.invalidateQueries({ queryKey: queryKeys.admin.planHistoryRoot(latest.id) });
  };

  const handleRebaseLatestConflict = () => {
    if (!conflict) return;
    const latest = conflict.latest;
    const nextVersion = latest.version ?? conflict.currentVersion;
    syncPlanIntoCache(latest);
    setEditBaseline({ ...latest, version: nextVersion });
    setForm((current) => (current ? { ...current, version: nextVersion } : current));
    setConflict(null);
    void queryClient.invalidateQueries({ queryKey: queryKeys.admin.planHistoryRoot(latest.id) });
  };

  const submitForm = (event: FormEvent) => {
    event.preventDefault();
    if (queryClient.isMutating({ mutationKey })) return;
    if (!form || save.isPending || invalidBenefits || conflict) return;
    const errors: PlanFormErrors = {};
    const code = form.code.trim();
    if (!code || code.length > 40) errors.code = text.admin.plans.codeRequired;
    const priceFields = [
      form.price_monthly_cents,
      form.price_quarterly_cents,
      form.price_yearly_cents,
    ];
    if (priceFields.some((value) => yuanInputToCents(value) == null)) {
      errors.prices = text.admin.plans.priceInvalid;
    }
    if (parseNonNegativeInt(form.sort_order) == null) {
      errors.prices = text.admin.plans.priceInvalid;
    }
    setFormErrors(errors);
    if (Object.keys(errors).length > 0 || quotaValues == null) return;
    save.mutate({
      form,
      expectedVersion: editBaseline?.version ?? form.version ?? 1,
      restoredFrom: restoredFromVersion,
      body: buildPlanPayload(form, quotaValues),
    });
  };

  const columns = useMemo<DataTableColumn[]>(
    () => [
      { key: 'code', header: text.admin.plans.fieldCode, minWidth: '8.5rem', hideable: false },
      { key: 'name', header: text.admin.plans.fieldName, minWidth: '13rem', hideable: false },
      { key: 'sort', header: text.admin.plans.fieldSort, align: 'right', width: '5.5rem' },
      {
        key: 'monthly',
        header: text.admin.plans.fieldPriceMonthly,
        align: 'right',
        width: '8.5rem',
      },
      {
        key: 'yearly',
        header: text.admin.plans.fieldPriceYearly,
        align: 'right',
        width: '8.5rem',
      },
      { key: 'active', header: text.admin.plans.fieldActive, align: 'center', width: '6.5rem' },
      { key: 'listed', header: text.admin.plans.fieldListed, align: 'center', width: '7rem' },
      { key: 'quota', header: text.admin.plans.fieldQuota, width: '8.5rem' },
      {
        key: 'actions',
        role: 'actions',
        header: text.admin.orders.colAction,
        align: 'right',
        minWidth: '11rem',
        hideable: false,
      },
    ],
    [text]
  );

  const viewPrefs = useTableViewPreferences({
    tableId: 'admin-plans',
    mode: 'admin',
    userId: user?.id ?? null,
    schemaVersion: 1,
    columns,
    defaultDensity: 'compact',
  });

  const statsUnavailable = plans.isError || (plans.isLoading && !plans.data);
  const isRefreshing = plans.isFetching && !plans.isLoading && Boolean(plans.data);

  const statItems = useMemo<DataWorkbenchStatItem[]>(
    () => [
      {
        key: 'total',
        label: isZh ? '总计' : 'Total',
        value: statsUnavailable ? null : allPlans.length,
        tone: 'neutral',
      },
      {
        key: 'active',
        label: isZh ? '启用中' : 'Active',
        value: statsUnavailable ? null : activePlanCount,
        tone: 'good',
      },
      {
        key: 'inactive',
        label: isZh ? '已停用' : 'Inactive',
        value: statsUnavailable ? null : inactivePlanCount,
        tone: 'warn',
      },
      {
        key: 'listed',
        label: isZh ? '公开展示' : 'Listed',
        value: statsUnavailable ? null : listedPlanCount,
        tone: 'good',
      },
    ],
    [
      activePlanCount,
      allPlans.length,
      inactivePlanCount,
      isZh,
      listedPlanCount,
      statsUnavailable,
    ]
  );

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
        <span className="tabular-nums text-[var(--muted)]" key="sort">
          {plan.sort_order}
        </span>,
        renderPriceCell(plan.price_monthly_cents, 'monthly'),
        renderPriceCell(plan.price_yearly_cents, 'yearly', {
          isFreePlan: plan.code === 'free',
          isYearly: true,
          isZh,
        }),
        renderStatusPill(plan.is_active, text, 'active'),
        renderStatusPill(plan.listed !== false, text, 'listed'),
        quotaLabel === '-' ? (
          <span key="quota" className="text-[var(--muted)]">
            -
          </span>
        ) : (
          <span key="quota" className="mail-inline-chip tabular-nums">
            {quotaLabel}
          </span>
        ),
        <div key="actions" className="inline-flex items-center justify-end gap-1.5">
          <button
            type="button"
            className="btn-ghost"
            aria-label={`${isZh ? '版本历史' : 'History'} ${plan.name || plan.code}`}
            onClick={() => openHistory(plan)}
          >
            <History size={13} aria-hidden="true" />
            {isZh ? '版本历史' : 'History'}
          </button>
          <button
            type="button"
            className="btn-secondary"
            aria-label={`${text.admin.plans.edit} ${plan.name || plan.code}`}
            onClick={() => openEdit(plan)}
          >
            <SquarePen size={13} aria-hidden="true" />
            {text.admin.plans.edit}
          </button>
        </div>,
      ],
    };
  });

  const currentPlanVersion = editBaseline?.version ?? form?.version ?? 1;

  return (
    <AdminPageFrame title={text.page['admin-plans']}>
      <div className="admin-ledger-stack dwb-workspace" id="admin-plans">
        <DataWorkbenchToolbar
          ariaLabel={text.admin.plans.title}
          scopeNotice={{
            missingSearchKeyword: urlState.missingSearchKeyword,
            queryScopeDegraded: urlState.queryScopeDegraded,
            onConfirmBroadenedScope: urlState.confirmBroadenedScope,
          }}
          timeRange={
            <DateTimeRangePicker
              value={urlState.timeRange}
              onChange={(nextRange) => urlState.setTimeRange(nextRange)}
              ariaLabel={isZh ? '按套餐创建时间筛选' : 'Filter by plan creation time'}
            />
          }
          search={{
            value: urlState.search,
            onSubmit: (nextKeyword) => urlState.setSearch(nextKeyword),
            resetVersion,
            placeholder: isZh
              ? '搜索套餐名称、编码或短句...'
              : 'Search plan name, code, or tagline...',
            ariaLabel: isZh ? '搜索套餐' : 'Search plans',
          }}
          filters={
            <SelectDropdown
              size="sm"
              className={
                statusFilter !== 'all'
                  ? 'console-toolbar-select is-active'
                  : 'console-toolbar-select'
              }
              value={statusFilter}
              options={[
                { value: 'all', label: isZh ? '全部状态' : 'All statuses' },
                { value: 'active', label: isZh ? '启用中' : 'Active' },
                { value: 'inactive', label: isZh ? '已停用' : 'Inactive' },
              ]}
              onChange={(value) => urlState.setFilter('status', value as PlanStatusFilter)}
              ariaLabel={text.admin.plans.fieldActive}
            />
          }
          hasActiveFilters={hasActiveFilter}
          onReset={resetPlanFilter}
          resetLabel={text.common.reset}
          primaryAction={
            <Button
              variant="primary"
              size="sm"
              leadingIcon={<Plus size={15} />}
              onClick={openCreate}
            >
              {text.admin.plans.create}
            </Button>
          }
          stats={statItems}
          statsAriaLabel={isZh ? '套餐统计摘要' : 'Plan summary'}
          statsUnavailable={statsUnavailable}
          statsUnavailableLabel={isZh ? '套餐统计不可用' : 'Plan stats unavailable'}
          statsExtra={<InfoTip wide text={text.admin.plans.desc} />}
          refreshing={isRefreshing}
          viewOptions={
            <DataTableViewOptions
              size="sm"
              columns={columns}
              hiddenColumnKeys={viewPrefs.hiddenColumnKeys}
              onHiddenColumnKeysChange={viewPrefs.setHiddenColumnKeys}
              columnOrder={viewPrefs.columnOrder}
              onMoveColumn={viewPrefs.moveColumn}
              columnWidths={viewPrefs.columnWidths}
              onColumnWidthChange={viewPrefs.setColumnWidth}
              density={viewPrefs.density}
              onDensityChange={viewPrefs.setDensity}
              isCustomized={viewPrefs.isCustomized}
              onResetView={viewPrefs.resetView}
              label={text.common.view}
              menuLabel={text.common.toggleColumns}
              emptyLabel={text.common.noToggleColumns}
            />
          }
          onRefresh={() => {
            void plans.refetch();
          }}
          refreshDisabled={plans.isLoading}
          refreshLabel={text.common.refresh}
        />

        <div className="console-list-table-box">
          <DataTable
            ariaLabel={text.admin.plans.title}
            density={viewPrefs.density}
            emptyLabel={
              hasActiveFilter
                ? isZh
                  ? '没有符合条件的套餐'
                  : 'No matching plans'
                : text.admin.plans.empty
            }
            emptyTone={hasActiveFilter ? 'neutral' : 'accent'}
            emptyIcon={
              hasActiveFilter ? (
                <SearchX size={18} strokeWidth={1.65} />
              ) : (
                <Layers size={18} strokeWidth={1.65} />
              )
            }
            emptyDescription={
              hasActiveFilter
                ? isZh
                  ? '当前搜索、状态或创建时间筛选下没有匹配的套餐，可调整条件或重置。'
                  : 'No plans match the current search, status, or time range filters.'
                : text.admin.plans.desc
            }
            emptyAction={
              hasActiveFilter ? (
                <button className="btn-ghost" type="button" onClick={resetPlanFilter}>
                  {text.common.reset}
                </button>
              ) : undefined
            }
            loading={plans.isLoading}
            refreshing={isRefreshing}
            loadingLabel={text.common.loading}
            error={plans.isError}
            errorLabel={text.admin.plans.empty}
            retryLabel={text.common.retry}
            onRetry={() => {
              void plans.refetch();
            }}
            retryPending={plans.isFetching}
            columns={columns}
            columnOrder={viewPrefs.columnOrder}
            columnWidths={viewPrefs.columnWidths}
            hiddenColumnKeys={viewPrefs.hiddenColumnKeys}
            onHiddenColumnKeysChange={viewPrefs.setHiddenColumnKeys}
            hiddenLabel={text.common.noColumnsSelected}
            showAllColumnsLabel={text.common.showAllColumns}
            rows={rows}
          />
        </div>

        {/* 数据加载完成后保持分页栏展示「总计：N」与 50 / 200 / 500 档位 */}
        {plans.data && (
          <div className="console-list-pager-bar">
            <PaginationControls
              page={effectivePage}
              totalPages={totalPages}
              totalItems={filteredPlans.length}
              onPageChange={urlState.setPage}
              rowsPerPage={urlState.pageSize}
              rowsPerPageOptions={STANDARD_PAGE_SIZE_OPTIONS}
              onRowsPerPageChange={urlState.setPageSize}
              rowsPerPageLabel={text.common.rowsPerPage}
              autoClampOutOfRange
            />
          </div>
        )}
      </div>

      <DialogShell
        open={form != null}
        as="form"
        titleId="admin-plan-form-title"
        descriptionId="admin-plan-form-desc"
        closeOnEscape={!confirmDiscardOpen && historyPlanId == null}
        closeOnBackdrop={!confirmDiscardOpen && historyPlanId == null}
        onClose={requestCloseForm}
        onSubmit={submitForm}
      >
        {form && (
          <>
            <div className="modal-header">
              <div>
                <div className="flex flex-wrap items-center gap-2">
                  <h2 id="admin-plan-form-title">
                    {form.id == null ? text.admin.plans.createTitle : text.admin.plans.editTitle}
                  </h2>
                  {form.id != null ? (
                    <span
                      className="rewards-version-badge"
                      data-testid="plan-edit-version"
                      title={isZh ? '当前配置版本号' : 'Current plan version'}
                    >
                      v{currentPlanVersion}
                    </span>
                  ) : null}
                </div>
                <p id="admin-plan-form-desc">
                  {form.id == null
                    ? text.admin.plans.desc
                    : `${text.admin.plans.fieldCode}: ${form.code}`}
                </p>
              </div>
              <div className="inline-flex items-center gap-1.5">
                {form.id != null && editBaseline ? (
                  <Button
                    type="button"
                    variant="secondary"
                    size="sm"
                    leadingIcon={<History size={13} aria-hidden="true" />}
                    disabled={save.isPending}
                    onClick={() => openHistory(editBaseline)}
                  >
                    {isZh ? '版本历史' : 'History'}
                  </Button>
                ) : null}
                <IconButton
                  className="modal-close-btn"
                  title={text.common.close}
                  ariaLabel={text.common.close}
                  onClick={requestCloseForm}
                  disabled={save.isPending}
                >
                  <X size={16} aria-hidden="true" />
                </IconButton>
              </div>
            </div>

            <fieldset className="modal-body min-w-0 text-sm" disabled={save.isPending}>
              {restoredFromVersion != null ? (
                <div
                  className="mb-3 flex flex-wrap items-center justify-between gap-2 rounded-lg border border-[color-mix(in_srgb,var(--focus)_40%,var(--border))] bg-[color-mix(in_srgb,var(--focus-soft)_42%,var(--panel))] px-3 py-2 text-xs"
                  role="status"
                  data-restored-from-version={restoredFromVersion}
                >
                  <span className="inline-flex items-center gap-1.5 font-medium text-[var(--foreground)]">
                    <History size={13} aria-hidden="true" />
                    {isZh
                      ? `已载入历史版本 v${restoredFromVersion} 到当前草稿（未发布）。确认无误后手动保存，将基于基线 v${currentPlanVersion} 生成新版本。`
                      : `Loaded historical version v${restoredFromVersion} into draft (not published). Save manually to publish a new version on top of v${currentPlanVersion}.`}
                  </span>
                  {editBaseline ? (
                    <Button
                      type="button"
                      variant="ghost"
                      size="sm"
                      onClick={() => {
                        setForm(formFromPlan(editBaseline));
                        setRestoredFromVersion(null);
                        setFormErrors({});
                      }}
                    >
                      {isZh ? '恢复当前线上草稿' : 'Reset to live'}
                    </Button>
                  ) : null}
                </div>
              ) : null}

              {conflict ? (
                <div
                  className="settings-conflict-panel mb-3"
                  role="alert"
                  data-settings-conflict="true"
                >
                  <div className="settings-conflict-head">
                    <div>
                      <h3 className="settings-conflict-title">
                        <AlertTriangle size={15} aria-hidden="true" />
                        <span>
                          {isZh
                            ? `保存冲突：套餐已被其他会话更新至 v${conflict.currentVersion}`
                            : `Save conflict: plan was updated to v${conflict.currentVersion} elsewhere`}
                        </span>
                      </h3>
                      <p className="settings-conflict-desc">
                        {isZh
                          ? '您的本地草稿已完整保留且未覆盖线上更改。请核对以下差异后选择「重载最新配置」或「基于最新基线继续编辑」。'
                          : 'Your draft is preserved without overwriting live changes. Review the differences and reload latest or rebase onto the latest baseline.'}
                      </p>
                    </div>
                    <div className="settings-conflict-actions">
                      <Button
                        type="button"
                        variant="secondary"
                        size="sm"
                        leadingIcon={<RefreshCw size={13} aria-hidden="true" />}
                        onClick={handleReloadLatestConflict}
                      >
                        {isZh ? '重载最新配置' : 'Reload latest'}
                      </Button>
                      <Button
                        type="button"
                        variant="primary"
                        size="sm"
                        onClick={handleRebaseLatestConflict}
                      >
                        {isZh ? '基于最新基线继续编辑' : 'Rebase onto latest'}
                      </Button>
                    </div>
                  </div>
                  {conflict.diffs.length > 0 ? (
                    <div className="settings-conflict-diffs">
                      {conflict.diffs.map((diff) => (
                        <div key={diff.field} className="settings-conflict-diff-row">
                          <span className="settings-conflict-diff-field">
                            {formatPlanFieldLabel(diff.field, text, isZh)}
                          </span>
                          <span className="settings-conflict-diff-col">
                            <small>
                              {isZh
                                ? `线上最新 (v${conflict.currentVersion})`
                                : `Live (v${conflict.currentVersion})`}
                            </small>
                            <code>{formatPlanFieldValue(diff.field, diff.latestValue, isZh)}</code>
                          </span>
                          <span className="settings-conflict-diff-col">
                            <small>{isZh ? '当前本地草稿' : 'Local draft'}</small>
                            <code>{formatPlanFieldValue(diff.field, diff.draftValue, isZh)}</code>
                          </span>
                        </div>
                      ))}
                    </div>
                  ) : null}
                </div>
              ) : null}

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
                  {formErrors.code && (
                    <span className="field-error" role="alert">
                      {formErrors.code}
                    </span>
                  )}
                </label>
                <label className="grid gap-1">
                  <span className="text-[var(--muted)]">{text.admin.plans.fieldName}</span>
                  <input
                    className="input"
                    value={form.name}
                    onChange={(event) => setForm({ ...form, name: event.target.value })}
                  />
                </label>
                <label className="grid gap-1 sm:col-span-2">
                  <span className="text-[var(--muted)]">{text.admin.plans.fieldTagline}</span>
                  <input
                    className="input"
                    maxLength={160}
                    value={form.tagline}
                    onChange={(event) => setForm({ ...form, tagline: event.target.value })}
                  />
                  <span className="text-xs leading-5 text-[var(--muted)]">
                    {text.admin.plans.taglineHint}
                  </span>
                </label>
                <label className="grid gap-1">
                  <span className="text-[var(--muted)]">{text.admin.plans.fieldSort}</span>
                  <input
                    className="input"
                    type="number"
                    min="0"
                    step="1"
                    value={form.sort_order}
                    onChange={(event) => setForm({ ...form, sort_order: event.target.value })}
                  />
                </label>
                <label className="grid gap-1">
                  <span className="text-[var(--muted)]">{text.admin.plans.fieldPriceMonthly}</span>
                  <input
                    className="input"
                    type="number"
                    min="0"
                    step="0.01"
                    value={form.price_monthly_cents}
                    onChange={(event) =>
                      setForm({ ...form, price_monthly_cents: event.target.value })
                    }
                  />
                  <span className="text-xs leading-5 text-[var(--muted)]">
                    {text.admin.plans.priceYuanHint}
                  </span>
                </label>
                <label className="grid gap-1">
                  <span className="text-[var(--muted)]">
                    {text.admin.plans.fieldPriceQuarterly}
                  </span>
                  <input
                    className="input"
                    type="number"
                    min="0"
                    step="0.01"
                    value={form.price_quarterly_cents}
                    onChange={(event) =>
                      setForm({ ...form, price_quarterly_cents: event.target.value })
                    }
                  />
                </label>
                <label className="grid gap-1">
                  <span className="text-[var(--muted)]">{text.admin.plans.fieldPriceYearly}</span>
                  <input
                    className="input"
                    type="number"
                    min="0"
                    step="0.01"
                    value={form.price_yearly_cents}
                    onChange={(event) =>
                      setForm({ ...form, price_yearly_cents: event.target.value })
                    }
                  />
                </label>
                <div className="flex flex-col gap-2 self-end pb-1">
                  <div className="flex items-center gap-2">
                    <Switch
                      size="sm"
                      checked={form.is_active}
                      onCheckedChange={(checked) => setForm({ ...form, is_active: checked })}
                    />
                    <span>{text.admin.plans.fieldActive}</span>
                  </div>
                  <div className="flex items-center gap-2">
                    <Switch
                      size="sm"
                      checked={form.listed}
                      onCheckedChange={(checked) => setForm({ ...form, listed: checked })}
                    />
                    <span>{text.admin.plans.fieldListed}</span>
                  </div>
                  <div className="flex items-center gap-2">
                    <Switch
                      size="sm"
                      checked={form.featured}
                      onCheckedChange={(checked) => setForm({ ...form, featured: checked })}
                    />
                    <span>{text.admin.plans.fieldFeatured}</span>
                  </div>
                </div>
              </div>
              <div className="my-3 grid gap-3 border-y border-[var(--border)] py-3 sm:grid-cols-2">
                <label className="grid gap-1">
                  <span>{isZh ? '会员等级' : 'Membership tier'}</span>
                  <input
                    className="input"
                    inputMode="numeric"
                    value={form.tier}
                    disabled={form.code.trim() === 'free'}
                    onChange={(event) => setForm({ ...form, tier: event.target.value })}
                  />
                </label>
                <label className="grid gap-1">
                  <span>{isZh ? '公共域名每月免费建箱' : 'Free public addresses / month'}</span>
                  <input
                    className="input"
                    inputMode="numeric"
                    value={form.domain_free_monthly}
                    onChange={(event) =>
                      setForm({ ...form, domain_free_monthly: event.target.value })
                    }
                  />
                </label>
                <label className="grid gap-1">
                  <span>{isZh ? '高级邮箱租金减免（%）' : 'Rental discount (%)'}</span>
                  <input
                    className="input"
                    inputMode="decimal"
                    value={form.discountPercent}
                    onChange={(event) => setForm({ ...form, discountPercent: event.target.value })}
                  />
                </label>
                <p className="self-center text-xs leading-5 text-[var(--muted)]">
                  {isZh
                    ? `等级 0 按套餐代码取默认值（当前 ${effectiveTier({ code: form.code.trim(), tier: 0 })}）。最高有效档整档生效。抵扣与减免的 0 表示不赠送。`
                    : `Tier 0 uses the code default (currently ${effectiveTier({ code: form.code.trim(), tier: 0 })}). The highest active plan applies in full. Zero means no credits or discount.`}
                </p>
              </div>
              {invalidBenefits && (
                <p className="field-error" role="alert">
                  {isZh
                    ? '等级与免费数量须为非负整数，租金减免范围为 0 至 99.99%。'
                    : 'Use non-negative whole tiers and counts. Discount range is 0–99.99%.'}
                </p>
              )}
              {warnings.map((w) => (
                <p
                  className="my-2 break-words text-xs leading-5 text-[var(--warn)]"
                  role="status"
                  key={`${w.higher}-${w.lower}`}
                >
                  {isZh
                    ? `高档 ${w.higher} 的以下权益低于 ${w.lower}`
                    : `${w.higher} has lower benefits than ${w.lower}`}{' '}
                  · {w.fields.map((key) => benefitLabel(key, text, !isZh)).join(isZh ? '、' : ', ')}
                </p>
              ))}
              {formErrors.prices && (
                <span className="field-error" role="alert">
                  {formErrors.prices}
                </span>
              )}
              <details className="my-3 border-y border-[var(--border)] py-3" open>
                <summary className="cursor-pointer text-sm font-medium">
                  {text.admin.plans.purchaseLimits}
                  <InfoTip text={text.admin.plans.purchaseLimitsHint} />
                </summary>
                <div className="mt-3 grid gap-3 sm:grid-cols-2">
                  {PURCHASE_QUOTA_KEYS.map((key) => {
                    const value =
                      quotaDraft && Object.hasOwn(quotaDraft, key) ? quotaDraft[key] : 0;
                    const valid = validQuotaValue(value);
                    return (
                      <label className="grid min-w-0 gap-1" key={key}>
                        <span className="text-[var(--muted)]">
                          {benefitLabel(key, text, !isZh)}
                        </span>
                        <input
                          className="input"
                          inputMode="numeric"
                          disabled={!quotaDraft}
                          value={
                            typeof value === 'number' || typeof value === 'string'
                              ? String(value)
                              : ''
                          }
                          aria-invalid={!valid || undefined}
                          onChange={(event) => {
                            const raw = event.target.value;
                            const parsed = parseNonNegativeInt(raw);
                            setForm({
                              ...form,
                              quota_json: JSON.stringify(
                                { ...quotaDraft, [key]: parsed ?? raw },
                                null,
                                2
                              ),
                            });
                          }}
                        />
                      </label>
                    );
                  })}
                </div>
              </details>
              <label className="grid gap-1">
                <span className="text-[var(--muted)]">{text.admin.plans.fieldQuotaJson}</span>
                <span className="text-xs leading-5 text-[var(--muted)]">
                  {text.admin.plans.quotaJsonHint}
                </span>
                <textarea
                  className="input-textarea"
                  rows={8}
                  spellCheck={false}
                  value={form.quota_json}
                  aria-invalid={quotaValues == null || undefined}
                  onChange={(event) => setForm({ ...form, quota_json: event.target.value })}
                />
                {quotaValues == null && (
                  <span className="field-error" role="alert">
                    {text.admin.plans.quotaJsonInvalid}
                  </span>
                )}
              </label>
            </fieldset>

            <div className="modal-footer">
              {isFormDirty ? (
                <span className="billing-dirty-indicator">
                  {isZh ? '有未保存的更改' : 'Unsaved changes'}
                </span>
              ) : null}
              <Button
                variant="secondary"
                type="button"
                onClick={requestCloseForm}
                disabled={save.isPending}
              >
                {text.common.cancel}
              </Button>
              <Button
                variant="primary"
                type="submit"
                loading={save.isPending}
                disabled={
                  save.isPending ||
                  Boolean(conflict) ||
                  Boolean(invalidBenefits) ||
                  !form.code.trim() ||
                  form.code.trim().length > 40 ||
                  yuanInputToCents(form.price_monthly_cents) == null ||
                  yuanInputToCents(form.price_quarterly_cents) == null ||
                  yuanInputToCents(form.price_yearly_cents) == null ||
                  parseNonNegativeInt(form.sort_order) == null ||
                  quotaValues == null
                }
              >
                {form.id == null ? text.admin.plans.create : text.admin.plans.save}
              </Button>
            </div>
          </>
        )}
      </DialogShell>

      <ConfigHistoryDrawer<PlanSafeSnapshot>
        open={historyPlanId != null}
        scope="plan"
        title={
          historyPlan
            ? isZh
              ? `套餐版本历史 · ${historyPlan.name || historyPlan.code}`
              : `Plan history · ${historyPlan.name || historyPlan.code}`
            : isZh
              ? '套餐版本历史'
              : 'Plan version history'
        }
        currentVersion={historyPlan?.version ?? null}
        isDirty={Boolean(form && isFormDirty)}
        items={historyItems}
        isLoadingList={planHistoryList.isLoading || planHistoryList.isFetching}
        listError={
          planHistoryList.isError
            ? planHistoryList.error instanceof Error
              ? planHistoryList.error.message
              : String(planHistoryList.error)
            : null
        }
        onRefreshList={() => void planHistoryList.refetch()}
        selectedVersion={selectedHistoryVersion}
        onSelectVersion={setSelectedHistoryVersion}
        detail={planHistoryDetail.data ?? null}
        isLoadingDetail={planHistoryDetail.isLoading || planHistoryDetail.isFetching}
        detailError={
          planHistoryDetail.isError
            ? planHistoryDetail.error instanceof Error
              ? planHistoryDetail.error.message
              : String(planHistoryDetail.error)
            : null
        }
        formatFieldLabel={(field) => formatPlanFieldLabel(field, text, isZh)}
        formatFieldValue={(field, value) => formatPlanFieldValue(field, value, isZh)}
        onLoadDraft={handleLoadHistoricalDraft}
        onClose={() => {
          setHistoryPlanId(null);
          setSelectedHistoryVersion(null);
        }}
      />

      <ConfirmModal
        open={confirmDiscardOpen}
        title={text.oauth.unsaved_title}
        description={
          isZh ? '当前套餐草稿有未保存的更改，确定放弃并关闭吗？' : 'Discard unsaved plan changes?'
        }
        confirmText={text.oauth.discard}
        cancelText={text.common.cancel}
        danger
        onConfirm={closeFormImmediate}
        onCancel={() => setConfirmDiscardOpen(false)}
      />
    </AdminPageFrame>
  );
}
