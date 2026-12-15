import { useMemo, useState } from 'react';
import type { FormEvent } from 'react';
import { useMutation, useQuery, useQueryClient } from '@tanstack/react-query';
import { Copy, Download, Plus, RefreshCw, SearchX, Ticket, X } from 'lucide-react';
import { toast } from 'sonner';
import type { PlanDTO } from '../../../api';
import { api, quotaDimensionLabelKey } from '../../../api';
import { QUOTA_DIMENSION_KEYS } from '../../../lib/quotaDimensions';
import {
  ConfirmModal,
  DataTable,
  DateTimePicker,
  DialogShell,
  IconButton,
  InfoTip,
  PaginationControls,
  SelectDropdown,
  SegmentedTabs
} from '../../../components/shared';
import type { DataTableColumn, DataTableRow } from '../../../components/shared';
import { Button, Input } from '../../../components/ui';
import { copy } from '../../../lib/clipboard';
import { relativeTime } from '../../../lib/display';
import { queryKeys } from '../../../lib/queryKeys';
import { useText } from '../../../locales';
import { useAppStore } from '../../../store';
import { createAdminCDKs, listAdminCDKs, voidAdminCDK } from '../../cdk/api';
import type { AdminCDKCreatedDTO, CDKCodeType, CreateCDKPayload } from '../../cdk/types';
import { AdminPageFrame } from '../components/AdminPageFrame';
import '../../../styles/automation.css';

const PAGE_SIZE = 20;
const QUOTA_DIMENSIONS = QUOTA_DIMENSION_KEYS;

type TypeFilter = '' | CDKCodeType;
type StatusFilter = '' | 'active' | 'void';
type StorageUnit = 'B' | 'MB' | 'GB';

function unitMultiplier(unit: StorageUnit) {
  if (unit === 'GB') return 1024 * 1024 * 1024;
  if (unit === 'MB') return 1024 * 1024;
  return 1;
}

function downloadCodesTxt(items: AdminCDKCreatedDTO[]) {
  const content = items.map((item) => item.code).join('\n') + '\n';
  const blob = new Blob([content], { type: 'text/plain;charset=utf-8' });
  const url = URL.createObjectURL(blob);
  const anchor = document.createElement('a');
  anchor.href = url;
  const stamp = new Date().toISOString().replace(/[-:TZ.]/g, '').slice(0, 14);
  anchor.download = `jovemail-cdks-${stamp}.txt`;
  document.body.appendChild(anchor);
  anchor.click();
  anchor.remove();
  URL.revokeObjectURL(url);
}

export function AdminCdkPage() {
  const text = useText();
  const isZh = useAppStore((state) => state.language) === 'zh-CN';
  const queryClient = useQueryClient();
  const [page, setPage] = useState(1);
  const [typeFilter, setTypeFilter] = useState<TypeFilter>('');
  const [statusFilter, setStatusFilter] = useState<StatusFilter>('');
  const [issueOpen, setIssueOpen] = useState(false);
  const [voiding, setVoiding] = useState<number | null>(null);

  const list = useQuery({
    queryKey: queryKeys.admin.cdks(typeFilter, statusFilter, page, PAGE_SIZE),
    queryFn: () => listAdminCDKs(page, PAGE_SIZE, typeFilter, statusFilter)
  });

  const voidCode = useMutation({
    mutationFn: (id: number) => voidAdminCDK(id),
    onSuccess: () => {
      toast.success(text.adminCdk.voided);
      setVoiding(null);
      queryClient.invalidateQueries({ queryKey: queryKeys.admin.cdksRoot });
    },
    onError: (error: Error) => toast.error(error.message)
  });

  const typeBadge = (type: string) => {
    if (type === 'balance') return <span className="status-pill status-ok">{text.adminCdk.typeBalance}</span>;
    if (type === 'plan') return <span className="status-pill status-warn">{text.adminCdk.typePlan}</span>;
    if (type === 'addon') return <span className="status-pill">{text.adminCdk.typeAddon}</span>;
    return <span className="status-pill">{type}</span>;
  };

  const statusBadge = (status: string) => {
    if (status === 'void') return <span className="status-pill status-bad">{text.adminCdk.statusVoid}</span>;
    return <span className="status-pill status-ok">{text.adminCdk.statusActive}</span>;
  };

  const columns: DataTableColumn[] = [
    { key: 'prefix', header: text.adminCdk.colPrefix, minWidth: '12rem' },
    { key: 'type', header: text.adminCdk.colType, width: '7rem' },
    { key: 'status', header: text.adminCdk.colStatus, width: '7rem' },
    { key: 'uses', header: text.adminCdk.colUses, align: 'right', width: '9.5rem' },
    { key: 'batch', header: text.adminCdk.colBatch, width: '8rem' },
    { key: 'expires', header: text.adminCdk.colExpires, width: '9rem' },
    { key: 'created', header: text.adminCdk.colCreated, align: 'right', width: '9rem' },
    { key: 'actions', role: 'actions', header: text.adminCdk.colAction, align: 'right', width: '7rem' }
  ];

  const rows: DataTableRow[] = (list.data?.items || []).map((row) => {
    const ratio = row.max_uses > 0 ? Math.min(100, Math.round((row.redeem_count / row.max_uses) * 100)) : 0;
    return {
      key: row.id,
      cells: [
        <code key="prefix">{row.prefix}</code>,
        <span key="type">{typeBadge(row.type)}</span>,
        <span key="status">{statusBadge(row.status)}</span>,
        <span className="ops-cdk-progress" key="uses">
          <span className="ops-cdk-bar" aria-hidden="true">
            <span className="ops-cdk-bar-fill" style={{ width: `${ratio}%` }} />
          </span>
          <span>{row.redeem_count} / {row.max_uses}</span>
        </span>,
        row.batch ? <span key="batch" className="mail-inline-chip">{row.batch}</span> : '—',
        row.expires_at ? relativeTime(row.expires_at) : text.adminCdk.never,
        relativeTime(row.created_at),
        row.status === 'void' ? (
          '—'
        ) : (
          <button
            className="btn-ghost"
            type="button"
            onClick={() => setVoiding(row.id)}
            aria-label={text.adminCdk.void}
          >
            {text.adminCdk.void}
          </button>
        )
      ]
    };
  });

  const hasActiveFilter = typeFilter !== '' || statusFilter !== '';
  const resetFilter = () => {
    setTypeFilter('');
    setStatusFilter('');
    setPage(1);
  };

  return (
    <AdminPageFrame title={text.page['admin-cdk']}>
      <div className="admin-ledger-stack" id="admin-cdks">
        <div className="console-list-toolbar" role="toolbar" aria-label={text.page['admin-cdk']}>
          <div className="console-list-toolbar-row">
            <div className="console-list-toolbar-left">
              <SegmentedTabs
                value={typeFilter}
                items={[
                  { value: '', label: text.adminCdk.filterAll },
                  { value: 'balance', label: text.adminCdk.typeBalance },
                  { value: 'plan', label: text.adminCdk.typePlan },
                  { value: 'addon', label: text.adminCdk.typeAddon }
                ]}
                onValueChange={(value) => {
                  setTypeFilter(value as TypeFilter);
                  setPage(1);
                }}
                ariaLabel={text.adminCdk.type}
                size="sm"
              />
              <SegmentedTabs
                value={statusFilter}
                items={[
                  { value: '', label: text.adminCdk.filterAll },
                  { value: 'active', label: text.adminCdk.statusActive },
                  { value: 'void', label: text.adminCdk.statusVoid }
                ]}
                onValueChange={(value) => {
                  setStatusFilter(value as StatusFilter);
                  setPage(1);
                }}
                ariaLabel={text.adminCdk.status}
                size="sm"
              />
            </div>
            <div className="console-list-toolbar-right">
              <div className="console-list-toolbar-utils">
                <span className="admin-toolbar-stat-chip">
                  <span>{isZh ? `共 ${list.data?.total ?? 0} 个兑换码` : `${list.data?.total ?? 0} codes`}</span>
                </span>
                <InfoTip wide text={text.adminCdk.desc} />
                <IconButton
                  title={text.common.refresh}
                  onClick={() => list.refetch()}
                  disabled={list.isFetching}
                  className={list.isFetching ? 'is-pending' : ''}
                >
                  <RefreshCw size={15} />
                </IconButton>
              </div>
              <div className="console-list-toolbar-actions">
                <Button variant="primary" size="sm" leadingIcon={<Plus size={15} />} onClick={() => setIssueOpen(true)}>
                  {text.adminCdk.issue}
                </Button>
              </div>
            </div>
          </div>
        </div>

        <div className="console-list-table-box">
          <DataTable
            ariaLabel={text.page['admin-cdk']}
            density="compact"
            emptyLabel={text.adminCdk.empty}
            emptyTone={hasActiveFilter ? 'neutral' : 'accent'}
            emptyIcon={hasActiveFilter ? <SearchX size={18} strokeWidth={1.65} /> : <Ticket size={18} strokeWidth={1.65} />}
            emptyDescription={
              hasActiveFilter
                ? (isZh ? '当前类型或状态筛选下没有匹配的兑换码。' : 'No redeem codes match the current type or status filter.')
                : text.adminCdk.desc
            }
            emptyAction={
              hasActiveFilter ? (
                <button className="btn-ghost" type="button" onClick={resetFilter}>
                  {text.common.reset}
                </button>
              ) : undefined
            }
            loading={list.isLoading}
            loadingLabel={text.common.loading}
            error={list.isError}
            errorLabel={list.error instanceof Error ? list.error.message : text.adminCdk.empty}
            retryLabel={text.common.retry}
            onRetry={() => list.refetch()}
            retryPending={list.isFetching}
            columns={columns}
            rows={rows}
          />
        </div>

        <div className="console-list-pager-bar">
          <PaginationControls
            page={list.data?.page || page}
            totalPages={list.data?.total_pages || 1}
            totalItems={list.data?.total}
            onPageChange={setPage}
          />
        </div>
      </div>

      <IssueCDKDialog
        open={issueOpen}
        onClose={() => setIssueOpen(false)}
        onCreated={() => queryClient.invalidateQueries({ queryKey: queryKeys.admin.cdksRoot })}
      />
      <ConfirmModal
        open={voiding != null}
        title={text.adminCdk.voidTitle}
        description={text.adminCdk.voidDesc}
        confirmText={text.adminCdk.void}
        cancelText={text.common.cancel}
        danger
        confirmLoading={voidCode.isPending}
        onConfirm={() => {
          if (voiding != null) voidCode.mutate(voiding);
        }}
        onCancel={() => setVoiding(null)}
      />
    </AdminPageFrame>
  );
}

function IssueCDKDialog({
  open,
  onClose,
  onCreated
}: {
  open: boolean;
  onClose: () => void;
  onCreated: () => void;
}) {
  const text = useText();
  const [type, setType] = useState<CDKCodeType>('balance');
  const [cents, setCents] = useState('100');
  const [planID, setPlanID] = useState('');
  const [durationDays, setDurationDays] = useState('30');
  const [dimension, setDimension] = useState('storage_bytes');
  const [extra, setExtra] = useState('100');
  const [storageUnit, setStorageUnit] = useState<StorageUnit>('MB');
  const [deadlineHours, setDeadlineHours] = useState('24');
  const [maxUses, setMaxUses] = useState('100');
  const [count, setCount] = useState('1');
  const [batch, setBatch] = useState('');
  const [expiresNever, setExpiresNever] = useState(true);
  const [expiresAt, setExpiresAt] = useState('');
  const [created, setCreated] = useState<AdminCDKCreatedDTO[]>([]);
  const [copiedIndex, setCopiedIndex] = useState<number | null>(null);

  const plans = useQuery({
    queryKey: queryKeys.admin.plansRoot,
    queryFn: () => api<{ plans: PlanDTO[] }>('/api/admin/plans'),
    enabled: open,
    staleTime: 60_000
  });

  const planOptions = useMemo(
    () => (plans.data?.plans || []).filter((plan) => plan.is_active),
    [plans.data]
  );

  const isStorageDimension = dimension === 'storage_bytes';
  const resolvedExtraBytes = useMemo(() => {
    const raw = Number(extra);
    if (!Number.isFinite(raw) || raw <= 0) return 0;
    return isStorageDimension ? Math.round(raw * unitMultiplier(storageUnit)) : Math.trunc(raw);
  }, [extra, isStorageDimension, storageUnit]);

  const yuanHint = useMemo(() => {
    const value = Number(cents);
    if (!Number.isInteger(value) || value < 1) return '';
    return text.adminCdk.amountYuanHint.replace('{yuan}', (value / 100).toFixed(2));
  }, [cents, text.adminCdk.amountYuanHint]);

  const resetForm = () => {
    setType('balance');
    setCents('100');
    setPlanID('');
    setDurationDays('30');
    setDimension('storage_bytes');
    setExtra('100');
    setStorageUnit('MB');
    setDeadlineHours('24');
    setMaxUses('100');
    setCount('1');
    setBatch('');
    setExpiresNever(true);
    setExpiresAt('');
    setCreated([]);
    setCopiedIndex(null);
  };

  const handleClose = () => {
    resetForm();
    onClose();
  };

  const buildPayload = (): CreateCDKPayload => {
    const uses = Number(maxUses);
    const howMany = Number(count);
    if (!Number.isInteger(uses) || uses < 1) throw new Error(text.adminCdk.payloadInvalid);
    if (!Number.isInteger(howMany) || howMany < 1 || howMany > 50) throw new Error(text.adminCdk.payloadInvalid);
    let payload: Record<string, unknown>;
    if (type === 'balance') {
      const value = Number(cents);
      if (!Number.isInteger(value) || value < 1) throw new Error(text.adminCdk.payloadInvalid);
      payload = { cents: value };
    } else if (type === 'plan') {
      const id = Number(planID);
      const days = Number(durationDays);
      if (!Number.isInteger(id) || id < 1 || !Number.isInteger(days) || days < 0) {
        throw new Error(text.adminCdk.payloadInvalid);
      }
      payload = { plan_id: id, duration_days: days };
    } else {
      const extraValue = resolvedExtraBytes;
      const hours = Number(deadlineHours);
      if (!quotaDimensionLabelKey(dimension) || !Number.isInteger(extraValue) || extraValue < 1 || !Number.isInteger(hours) || hours < 1) {
        throw new Error(text.adminCdk.payloadInvalid);
      }
      payload = { dimension, extra: extraValue, deadline_hours: hours };
    }
    const body: CreateCDKPayload = {
      type,
      payload,
      max_uses: uses,
      count: howMany
    };
    if (batch.trim()) body.batch = batch.trim();
    if (!expiresNever) {
      const date = new Date(expiresAt);
      if (!expiresAt || Number.isNaN(date.getTime())) throw new Error(text.adminCdk.payloadInvalid);
      body.expires_at = date.toISOString();
    }
    return body;
  };

  const issue = useMutation({
    mutationFn: () => createAdminCDKs(buildPayload()),
    onSuccess: (data) => {
      setCreated(data.items || []);
      setCopiedIndex(null);
      toast.success(text.adminCdk.created.replace('{count}', String(data.items?.length || 0)));
      onCreated();
    },
    onError: (error: Error) => toast.error(error.message)
  });

  const submit = (event: FormEvent) => {
    event.preventDefault();
    if (issue.isPending) return;
    try {
      buildPayload();
    } catch (error) {
      toast.error(error instanceof Error ? error.message : text.adminCdk.payloadInvalid);
      return;
    }
    issue.mutate();
  };

  if (!open) return null;

  return (
    <DialogShell
      open={open}
      className="modal-panel"
      titleId="issue-cdk-title"
      descriptionId="issue-cdk-desc"
      onClose={handleClose}
    >
      <div className="modal-header">
        <div>
          <h2 id="issue-cdk-title">{created.length > 0 ? text.adminCdk.createdTitle : text.adminCdk.issueTitle}</h2>
          <p id="issue-cdk-desc">{created.length > 0 ? text.adminCdk.createdHint : text.adminCdk.issueDesc}</p>
        </div>
        <IconButton title={text.common.close} onClick={handleClose}>
          <X size={16} />
        </IconButton>
      </div>
      {created.length > 0 ? (
        <div className="grid gap-3">
          {created.length > 1 ? (
            <div className="flex flex-wrap items-center gap-2">
              <Button
                variant="secondary"
                size="sm"
                type="button"
                leadingIcon={<Copy size={14} />}
                onClick={(event) => {
                  const all = created.map((item) => item.code).join('\n');
                  void copy(all, {
                    event,
                    toastMessage: text.adminCdk.copiedAll.replace('{count}', String(created.length))
                  });
                }}
              >
                {text.adminCdk.copyAll.replace('{count}', String(created.length))}
              </Button>
              <Button
                variant="secondary"
                size="sm"
                type="button"
                leadingIcon={<Download size={14} />}
                onClick={() => downloadCodesTxt(created)}
              >
                {text.adminCdk.downloadTxt}
              </Button>
            </div>
          ) : null}
          <div className="grid max-h-80 gap-2.5 overflow-y-auto pr-1">
            {created.map((item, index) => (
              <div key={item.id} className="created-key-copy">
                <span>
                  <b>{item.prefix}</b>
                  <small>{typeLabelFor(item.type, text)}</small>
                </span>
                <Button
                  variant="secondary"
                  type="button"
                  leadingIcon={<Copy size={15} />}
                  onClick={(event) => {
                    void copy(item.code, {
                      celebrate: true,
                      event,
                      label: text.adminCdk.copied,
                      toastMessage: text.adminCdk.copied
                    }).then((ok) => {
                      if (ok) setCopiedIndex(index);
                    });
                  }}
                >
                  {copiedIndex === index ? text.adminCdk.copied : text.adminCdk.copyCode}
                </Button>
                <Input
                  className="created-key-value"
                  value={item.code}
                  readOnly
                  autoComplete="off"
                  spellCheck={false}
                  aria-label={text.adminCdk.copyCode}
                  onFocus={(event) => event.currentTarget.select()}
                  onClick={(event) => event.currentTarget.select()}
                />
              </div>
            ))}
          </div>
          <div className="confirm-modal-actions">
            <Button variant="primary" type="button" onClick={handleClose}>
              {text.common.close}
            </Button>
          </div>
        </div>
      ) : (
        <form className="grid gap-3" onSubmit={submit}>
          <label className="grid gap-1 text-sm">
            <span>{text.adminCdk.type}</span>
            <SelectDropdown
              value={type}
              onChange={(value) => setType(value as CDKCodeType)}
              ariaLabel={text.adminCdk.type}
              options={[
                { value: 'balance', label: text.adminCdk.typeBalance },
                { value: 'plan', label: text.adminCdk.typePlan },
                { value: 'addon', label: text.adminCdk.typeAddon }
              ]}
            />
          </label>
          {type === 'balance' ? (
            <label className="grid gap-1 text-sm">
              <span>{text.adminCdk.cents}</span>
              <Input type="number" min="1" step="1" value={cents} onChange={(event) => setCents(event.target.value)} required />
              {yuanHint ? <span className="text-xs text-[var(--muted)] tabular-nums">{yuanHint}</span> : null}
            </label>
          ) : null}
          {type === 'plan' ? (
            <>
              <label className="grid gap-1 text-sm">
                <span>{text.adminCdk.plan}</span>
                <SelectDropdown
                  value={planID}
                  onChange={setPlanID}
                  ariaLabel={text.adminCdk.plan}
                  placeholder={text.adminCdk.plan}
                  options={planOptions.map((plan) => ({
                    value: String(plan.id),
                    label: plan.name || plan.code
                  }))}
                />
              </label>
              <label className="grid gap-1 text-sm">
                <span>{text.adminCdk.durationDays}</span>
                <Input type="number" min="0" step="1" value={durationDays} onChange={(event) => setDurationDays(event.target.value)} required />
              </label>
            </>
          ) : null}
          {type === 'addon' ? (
            <>
              <label className="grid gap-1 text-sm">
                <span>{text.adminCdk.dimension}</span>
                <SelectDropdown
                  value={dimension}
                  onChange={(nextDim) => {
                    setDimension(nextDim);
                    if (nextDim === 'storage_bytes') {
                      setStorageUnit('MB');
                      setExtra('100');
                    } else {
                      setExtra('10');
                    }
                  }}
                  ariaLabel={text.adminCdk.dimension}
                  options={QUOTA_DIMENSIONS.map((name) => {
                    const key = quotaDimensionLabelKey(name);
                    return { value: name, label: key ? text.pricing.dimension[key] : name };
                  })}
                />
              </label>
              <div className="grid gap-1 text-sm">
                <span>{text.adminCdk.extra}</span>
                <div className={isStorageDimension ? 'grid grid-cols-[minmax(0,1fr)_auto] gap-2' : ''}>
                  <Input
                    type="number"
                    min="1"
                    step={isStorageDimension && storageUnit !== 'B' ? 'any' : '1'}
                    value={extra}
                    onChange={(event) => setExtra(event.target.value)}
                    required
                  />
                  {isStorageDimension ? (
                    <SelectDropdown
                      ariaLabel={text.adminCdk.extra}
                      value={storageUnit}
                      onChange={(value) => setStorageUnit(value as StorageUnit)}
                      options={[
                        { value: 'MB', label: text.adminCdk.unitMB },
                        { value: 'GB', label: text.adminCdk.unitGB },
                        { value: 'B', label: text.adminCdk.unitBytes }
                      ]}
                    />
                  ) : null}
                </div>
                {isStorageDimension && resolvedExtraBytes > 0 ? (
                  <span className="text-xs text-[var(--muted)] tabular-nums">
                    {text.adminCdk.bytesPreview.replace('{bytes}', resolvedExtraBytes.toLocaleString())}
                  </span>
                ) : null}
              </div>
              <label className="grid gap-1 text-sm">
                <span>{text.adminCdk.deadlineHours}</span>
                <Input type="number" min="1" step="1" value={deadlineHours} onChange={(event) => setDeadlineHours(event.target.value)} required />
              </label>
            </>
          ) : null}
          <div className="grid grid-cols-2 gap-2.5">
            <label className="grid gap-1 text-sm">
              <span>{text.adminCdk.maxUses}</span>
              <Input type="number" min="1" step="1" value={maxUses} onChange={(event) => setMaxUses(event.target.value)} required />
            </label>
            <label className="grid gap-1 text-sm">
              <span>{text.adminCdk.count}</span>
              <Input type="number" min="1" max="50" step="1" value={count} onChange={(event) => setCount(event.target.value)} required />
            </label>
          </div>
          <label className="grid gap-1 text-sm">
            <span>{text.adminCdk.batch}</span>
            <Input value={batch} onChange={(event) => setBatch(event.target.value)} />
          </label>
          <div className="api-key-limit-grid">
            <label className="grid gap-1 text-sm">
              <span>{text.adminCdk.expiresAt}</span>
              <DateTimePicker
                value={expiresAt}
                disabled={expiresNever}
                onChange={setExpiresAt}
                ariaLabel={text.adminCdk.expiresAt}
                required={!expiresNever}
              />
            </label>
            <SegmentedTabs
              variant="solid"
              size="sm"
              fullWidth
              value={expiresNever ? 'never' : 'expires'}
              ariaLabel={text.adminCdk.expiresAt}
              items={[
                { value: 'expires', label: text.adminCdk.expires },
                { value: 'never', label: text.adminCdk.never }
              ]}
              onValueChange={(next) => {
                const never = next === 'never';
                setExpiresNever(never);
                if (never) setExpiresAt('');
              }}
            />
          </div>
          <div className="confirm-modal-actions">
            <Button variant="secondary" type="button" onClick={handleClose} disabled={issue.isPending}>
              {text.common.cancel}
            </Button>
            <Button variant="primary" type="submit" loading={issue.isPending}>
              {text.adminCdk.issue}
            </Button>
          </div>
        </form>
      )}
    </DialogShell>
  );
}

function typeLabelFor(type: string, text: ReturnType<typeof useText>) {
  if (type === 'balance') return text.adminCdk.typeBalance;
  if (type === 'plan') return text.adminCdk.typePlan;
  if (type === 'addon') return text.adminCdk.typeAddon;
  return type;
}
