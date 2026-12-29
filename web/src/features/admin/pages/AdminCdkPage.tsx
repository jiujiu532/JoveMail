import { useMemo, useState } from 'react';
import type { FormEvent } from 'react';
import { keepPreviousData, useMutation, useQuery, useQueryClient } from '@tanstack/react-query';
import { Copy, Download, Plus, RefreshCw, SearchX, Ticket, X } from 'lucide-react';
import { toast } from 'sonner';
import type { PlanDTO } from '../../../api';
import { ApiError, api } from '../../../api';
import {
  ConfirmModal,
  DataTable,
  DataTableViewOptions,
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

type TypeFilter = '' | CDKCodeType;
type StatusFilter = '' | 'active' | 'void';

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
  // 控制兑换码列表的可见列配置
  const [hiddenColumnKeys, setHiddenColumnKeys] = useState<string[]>([]);

  const list = useQuery({
    queryKey: queryKeys.admin.cdks(typeFilter, statusFilter, page, PAGE_SIZE),
    queryFn: () => listAdminCDKs(page, PAGE_SIZE, typeFilter, statusFilter),
    placeholderData: keepPreviousData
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
    return <span className="status-pill">{text.adminCdk.typeLegacy}</span>;
  };

  const statusBadge = (status: string) => {
    if (status === 'void') return <span className="status-pill status-bad">{text.adminCdk.statusVoid}</span>;
    return <span className="status-pill status-ok">{text.adminCdk.statusActive}</span>;
  };

  const columns = useMemo<DataTableColumn[]>(() => [
    { key: 'prefix', header: text.adminCdk.colPrefix, minWidth: '12rem', hideable: false },
    { key: 'type', header: text.adminCdk.colType, width: '7rem' },
    { key: 'status', header: text.adminCdk.colStatus, width: '7rem' },
    { key: 'uses', header: text.adminCdk.colUses, align: 'right', width: '9.5rem' },
    { key: 'batch', header: text.adminCdk.colBatch, width: '8rem' },
    { key: 'expires', header: text.adminCdk.colExpires, width: '9rem' },
    { key: 'created', header: text.adminCdk.colCreated, align: 'right', width: '9rem' },
    { key: 'actions', role: 'actions', header: text.adminCdk.colAction, align: 'right', width: '7rem', hideable: false }
  ], [text]);

  const items = list.data?.items || [];
  const cdkTotal = list.data?.total ?? 0;
  const activeCount = items.filter((item) => item.status === 'active').length;
  const voidCount = items.filter((item) => item.status === 'void').length;
  const exhaustedCount = items.filter((item) => item.status === 'active' && item.max_uses > 0 && item.redeem_count >= item.max_uses).length;

  const rows: DataTableRow[] = items.map((row) => {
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
        <div className="console-list-toolbar is-quadrant" role="toolbar" aria-label={text.page['admin-cdk']}>
          {/* Row 1：左侧类型与状态筛选 + 动态重置 | 右侧生成兑换码主操作 */}
          <div className="console-list-toolbar-row">
            <div className="console-list-toolbar-left">
              <SelectDropdown
                size="sm"
                className={typeFilter !== '' ? 'console-toolbar-select is-active' : 'console-toolbar-select'}
                value={typeFilter}
                options={[
                  { value: '', label: isZh ? `${text.adminCdk.type}：${text.adminCdk.filterAll}` : `${text.adminCdk.type}: ${text.adminCdk.filterAll}` },
                  { value: 'balance', label: text.adminCdk.typeBalance },
                  { value: 'plan', label: text.adminCdk.typePlan }
                ]}
                onChange={(value) => {
                  setTypeFilter(value as TypeFilter);
                  setPage(1);
                }}
                ariaLabel={text.adminCdk.type}
              />
              <SelectDropdown
                size="sm"
                className={statusFilter !== '' ? 'console-toolbar-select is-active' : 'console-toolbar-select'}
                value={statusFilter}
                options={[
                  { value: '', label: isZh ? `${text.adminCdk.status}：${text.adminCdk.filterAll}` : `${text.adminCdk.status}: ${text.adminCdk.filterAll}` },
                  { value: 'active', label: text.adminCdk.statusActive },
                  { value: 'void', label: text.adminCdk.statusVoid }
                ]}
                onChange={(value) => {
                  setStatusFilter(value as StatusFilter);
                  setPage(1);
                }}
                ariaLabel={text.adminCdk.status}
              />
              {hasActiveFilter ? (
                <button type="button" className="console-toolbar-reset" onClick={resetFilter}>
                  {text.common.reset}
                </button>
              ) : null}
            </div>
            <div className="console-list-toolbar-right">
              <div className="console-list-toolbar-actions">
                <Button variant="primary" size="sm" leadingIcon={<Plus size={15} />} onClick={() => setIssueOpen(true)}>
                  {text.adminCdk.issue}
                </Button>
              </div>
            </div>
          </div>

          {/* Row 2：左侧 28px 只读彩色竖条统计胶囊 + 提示 | 右侧 28px 表格维护控件 */}
          <div className="external-toolbar-row-secondary">
            <div className="external-stat-pills" aria-label={isZh ? '兑换码统计摘要' : 'Redeem code summary'}>
              <span className="external-stat-pill">
                <span className="external-stat-bar is-neutral" aria-hidden="true" />
                <span>{isZh ? '总兑换码' : 'Total'}</span>
                <strong className="external-stat-value">{cdkTotal}</strong>
              </span>
              <span className="external-stat-pill">
                <span className="external-stat-bar is-good" aria-hidden="true" />
                <span>{isZh ? '有效' : 'Active'}</span>
                <strong className="external-stat-value">{activeCount}</strong>
              </span>
              <span className="external-stat-pill">
                <span className="external-stat-bar is-bad" aria-hidden="true" />
                <span>{isZh ? '已作废' : 'Void'}</span>
                <strong className="external-stat-value">{voidCount}</strong>
              </span>
              <span className="external-stat-pill">
                <span className="external-stat-bar is-warn" aria-hidden="true" />
                <span>{isZh ? '已用完' : 'Exhausted'}</span>
                <strong className="external-stat-value">{exhaustedCount}</strong>
              </span>
              <InfoTip wide text={text.adminCdk.desc} />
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
                onClick={() => list.refetch()}
                disabled={list.isFetching}
                className={list.isFetching ? 'is-pending' : ''}
              >
                <RefreshCw size={14} />
              </IconButton>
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
            hiddenColumnKeys={hiddenColumnKeys}
            onHiddenColumnKeysChange={setHiddenColumnKeys}
            hiddenLabel={text.common.noColumnsSelected}
            showAllColumnsLabel={text.common.showAllColumns}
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
  const isZh = useAppStore((state) => state.language) === 'zh-CN';
  const queryClient = useQueryClient();
  const [type, setType] = useState<CDKCodeType>('balance');
  const [cents, setCents] = useState('100');
  const [planID, setPlanID] = useState('');
  const [durationDays, setDurationDays] = useState('30');
  const [maxUses, setMaxUses] = useState('100');
  const [count, setCount] = useState('1');
  const [batch, setBatch] = useState('');
  const [expiresNever, setExpiresNever] = useState(true);
  const [expiresAt, setExpiresAt] = useState('');
  const [created, setCreated] = useState<AdminCDKCreatedDTO[]>([]);
  const [copiedIndex, setCopiedIndex] = useState<number | null>(null);
  const [conflictNotice, setConflictNotice] = useState<string | null>(null);

  const plans = useQuery({
    queryKey: queryKeys.admin.plansRoot,
    queryFn: () => api<{ plans: PlanDTO[] }>('/api/admin/plans'),
    enabled: open,
    staleTime: 60_000
  });

  const planOptions = useMemo(
    () => (plans.data?.plans || []).filter((plan) => plan.is_active && plan.code !== 'free'),
    [plans.data]
  );

  const selectedPlan = useMemo(
    () => planOptions.find((plan) => String(plan.id) === planID) ?? null,
    [planID, planOptions]
  );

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
    setMaxUses('100');
    setCount('1');
    setBatch('');
    setExpiresNever(true);
    setExpiresAt('');
    setCreated([]);
    setCopiedIndex(null);
    setConflictNotice(null);
  };

  const buildPayload = (): CreateCDKPayload => {
    const uses = Number(maxUses);
    const howMany = Number(count);
    if (!Number.isInteger(uses) || uses < 1) throw new Error(text.adminCdk.payloadInvalid);
    if (!Number.isInteger(howMany) || howMany < 1 || howMany > 50) throw new Error(text.adminCdk.payloadInvalid);
    let payload: Record<string, unknown>;
    let expectedBenefitId: number | undefined;
    if (type === 'balance') {
      const value = Number(cents);
      if (!Number.isInteger(value) || value < 1) throw new Error(text.adminCdk.payloadInvalid);
      payload = { cents: value };
    } else {
      const id = Number(planID);
      const days = Number(durationDays);
      if (!Number.isInteger(id) || id < 1 || !Number.isInteger(days) || days < 0) {
        throw new Error(text.adminCdk.payloadInvalid);
      }
      payload = { plan_id: id, duration_days: days };
      if (selectedPlan?.current_benefit_id != null && selectedPlan.current_benefit_id > 0) {
        expectedBenefitId = selectedPlan.current_benefit_id;
      }
    }
    const body: CreateCDKPayload = {
      type,
      payload,
      max_uses: uses,
      count: howMany
    };
    if (expectedBenefitId !== undefined) body.expected_benefit_id = expectedBenefitId;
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
      setConflictNotice(null);
      toast.success(text.adminCdk.created.replace('{count}', String(data.items?.length || 0)));
      onCreated();
    },
    onError: (error: Error) => {
      if (error instanceof ApiError && error.status === 409) {
        void queryClient.invalidateQueries({ queryKey: queryKeys.admin.plansRoot });
        void queryClient.invalidateQueries({ queryKey: queryKeys.plans });
        const message = isZh
          ? '套餐权益版本已更新，已刷新最新套餐列表，请核对版本后重新确认签发。'
          : 'Plan benefit version changed. Plans were refreshed; review the version and confirm again.';
        setConflictNotice(message);
        toast.error(message);
        return;
      }
      toast.error(error.message);
    }
  });

  const handleClose = () => {
    if (issue.isPending) return;
    resetForm();
    onClose();
  };

  const submit = (event: FormEvent) => {
    event.preventDefault();
    if (issue.isPending || (type === 'plan' && plans.isFetching)) return;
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
      closeOnBackdrop={!issue.isPending && created.length === 0}
      closeOnEscape={!issue.isPending && created.length === 0}
      onClose={handleClose}
    >
      <div className="modal-header">
        <div>
          <h2 id="issue-cdk-title">{created.length > 0 ? text.adminCdk.createdTitle : text.adminCdk.issueTitle}</h2>
          <p id="issue-cdk-desc">{created.length > 0 ? text.adminCdk.createdHint : text.adminCdk.issueDesc}</p>
        </div>
        <IconButton title={text.common.close} onClick={handleClose} disabled={issue.isPending}>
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
          <div className="grid gap-1 text-sm">
            <span>{text.adminCdk.type}</span>
            <SegmentedTabs
              variant="solid"
              size="sm"
              fullWidth
              value={type}
              ariaLabel={text.adminCdk.type}
              items={[
                { value: 'balance', label: text.adminCdk.typeBalance },
                { value: 'plan', label: text.adminCdk.typePlan }
              ]}
              onValueChange={(value) => {
                setType(value as CDKCodeType);
                setConflictNotice(null);
              }}
            />
          </div>
          {type === 'balance' ? (
            <label className="grid gap-1 text-sm">
              <span>{text.adminCdk.cents}</span>
              <Input type="number" min="1" step="1" value={cents} onChange={(event) => setCents(event.target.value)} required />
              {yuanHint ? <span className="text-xs text-[var(--muted)] tabular-nums">{yuanHint}</span> : null}
            </label>
          ) : (
            <>
              <label className="grid gap-1 text-sm">
                <span>{text.adminCdk.plan}</span>
                <SelectDropdown
                  value={planID}
                  onChange={(value) => {
                    setPlanID(value);
                    setConflictNotice(null);
                  }}
                  ariaLabel={text.adminCdk.plan}
                  placeholder={text.adminCdk.plan}
                  options={planOptions.map((plan) => ({
                    value: String(plan.id),
                    label: plan.current_benefit_version_no != null
                      ? `${plan.name || plan.code} · V${plan.current_benefit_version_no}`
                      : (plan.name || plan.code)
                  }))}
                />
                {selectedPlan?.current_benefit_id != null ? (
                  <span className="text-xs text-[var(--muted)] tabular-nums">
                    {isZh
                      ? `待锁定权益版本：${selectedPlan.current_benefit_version_no != null ? `V${selectedPlan.current_benefit_version_no} · ` : ''}#${selectedPlan.current_benefit_id}`
                      : `Locked benefit version: ${selectedPlan.current_benefit_version_no != null ? `V${selectedPlan.current_benefit_version_no} · ` : ''}#${selectedPlan.current_benefit_id}`}
                  </span>
                ) : null}
              </label>
              <label className="grid gap-1 text-sm">
                <span>{text.adminCdk.durationDays}</span>
                <Input type="number" min="0" step="1" value={durationDays} onChange={(event) => setDurationDays(event.target.value)} required />
              </label>
            </>
          )}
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
          {conflictNotice ? <p role="alert" className="field-error m-0">{conflictNotice}</p> : null}
          <div className="confirm-modal-actions">
            <Button variant="secondary" type="button" onClick={handleClose} disabled={issue.isPending}>
              {text.common.cancel}
            </Button>
            <Button variant="primary" type="submit" loading={issue.isPending} disabled={type === 'plan' && plans.isFetching}>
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
  return text.adminCdk.typeLegacy;
}
