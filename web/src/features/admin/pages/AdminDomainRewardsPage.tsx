import { useEffect, useMemo, useState } from 'react';
import { keepPreviousData, useMutation, useQuery, useQueryClient } from '@tanstack/react-query';
import {
  Award,
  ReceiptText,
  RefreshCw,
  Search,
  SearchX,
  SlidersHorizontal,
  Unlock,
  X,
} from 'lucide-react';
import { toast } from 'sonner';
import {
  ConfirmModal,
  DataTable,
  DataTableViewOptions,
  IconButton,
  InfoTip,
  PaginationControls,
  SegmentedTabs,
  SelectDropdown,
} from '../../../components/shared';
import type { DataTableColumn, DataTableRow } from '../../../components/shared';
import { Button, Input } from '../../../components/ui';
import { queryKeys } from '../../../lib/queryKeys';
import { useText } from '../../../locales';
import { useAppStore } from '../../../store';
import {
  fetchDonateRewardSettings,
  listAdminDonateLedgers,
  saveDonateRewardSettings,
  unblockDonateUser,
} from '../../donate/api';
import { awardText, type DonateRewardSettings } from '../../donate/types';
import { DonationSettingsForm } from '../../donate/DonationSettingsForm';
import { useDirtyNavigationGuard } from '../../../hooks/useDirtyNavigationGuard';
import '../../../styles/automation.css';
import '../../../styles/console-hub.css';
import '../../../styles/admin.css';
import '../../../styles/admin-rewards.css';

const PAGE_SIZE = 20;
type RewardsTab = 'config' | 'ledgers';
type StatusFilter = 'all' | 'active' | 'exited_mx' | 'exited_admin' | 'exited_user';

export function AdminDomainRewardsPage({
  initialTab = 'config',
}: {
  initialTab?: RewardsTab;
} = {}) {
  const text = useText();
  const isZh = useAppStore((state) => state.language) === 'zh-CN';
  const queryClient = useQueryClient();
  const [activeTab, setActiveTab] = useState<RewardsTab>(initialTab);
  useEffect(() => {
    setActiveTab(initialTab);
  }, [initialTab]);
  const [status, setStatus] = useState<StatusFilter>('all');
  const [q, setQ] = useState('');
  const [page, setPage] = useState(1);
  const [draft, setDraft] = useState<DonateRewardSettings | null>(null);
  useDirtyNavigationGuard(Boolean(draft), text.oauth.unsaved_desc);
  const releaseHint = isZh
    ? '解除该账号所有仍有效的捐赠违规记录，保留历史。'
    : 'Release all active donation violations for this account. History is retained.';
  const [unblockId, setUnblockId] = useState('');
  const [pendingUnblockId, setPendingUnblockId] = useState<number | null>(null);
  // 控制奖励账本 7 列表格的显隐列
  const [hiddenColumnKeys, setHiddenColumnKeys] = useState<string[]>([]);

  const settings = useQuery({
    queryKey: queryKeys.admin.donateSettings,
    queryFn: fetchDonateRewardSettings,
    staleTime: 30_000,
  });

  const ledgers = useQuery({
    queryKey: queryKeys.admin.donateLedgers(status, q, page, PAGE_SIZE),
    queryFn: () => {
      const params = new URLSearchParams({ page: String(page), per_page: String(PAGE_SIZE) });
      if (status !== 'all') params.set('status', status);
      if (q.trim()) params.set('q', q.trim());
      return listAdminDonateLedgers(params);
    },
    placeholderData: keepPreviousData,
  });

  const save = useMutation({
    mutationFn: (data: DonateRewardSettings) => saveDonateRewardSettings(data),
    onSuccess: (data) => {
      toast.success(text.adminDomainRewards.saved);
      queryClient.setQueryData(queryKeys.admin.donateSettings, data);
      setDraft(null);
      void queryClient.invalidateQueries({ queryKey: queryKeys.donate.me });
    },
    onError: (error) => toast.error(error instanceof Error ? error.message : String(error)),
  });
  const config = draft ?? settings.data;
  const handleDraftChange = (
    next: DonateRewardSettings | ((current: DonateRewardSettings) => DonateRewardSettings)
  ) => {
    setDraft((prev) => {
      const base = prev ?? settings.data;
      if (!base) return prev;
      return typeof next === 'function' ? next(base) : next;
    });
  };

  const unblock = useMutation({
    mutationFn: (id: number) => unblockDonateUser(id),
    onSuccess: () => {
      toast.success(text.adminDomainRewards.unblocked);
      setPendingUnblockId(null);
      setUnblockId('');
      void queryClient.invalidateQueries({ queryKey: queryKeys.donate.me });
      queryClient.invalidateQueries({ queryKey: queryKeys.admin.donateLedgersRoot });
    },
    onError: (error) => toast.error(error instanceof Error ? error.message : String(error)),
  });

  const statusBadge = (value: string) => {
    if (value === 'active')
      return <span className="status-pill status-ok">{text.adminDomainRewards.statusActive}</span>;
    if (value === 'exited_mx')
      return <span className="status-pill status-bad">{text.adminDomainRewards.statusMx}</span>;
    if (value === 'exited_admin')
      return <span className="status-pill status-warn">{text.adminDomainRewards.statusAdmin}</span>;
    if (value === 'exited_user')
      return <span className="status-pill">{text.adminDomainRewards.statusUser}</span>;
    return <span className="status-pill">{value}</span>;
  };

  const statusOptions = [
    { value: 'all', label: text.adminDomainRewards.statusAll },
    { value: 'active', label: text.adminDomainRewards.statusActive },
    { value: 'exited_mx', label: text.adminDomainRewards.statusMx },
    { value: 'exited_admin', label: text.adminDomainRewards.statusAdmin },
    { value: 'exited_user', label: text.adminDomainRewards.statusUser },
  ];

  // 映射后端入池档位枚举值到本地化文案（与 AdminSiteDomainsPage 保持一致）
  const stageLabel = (stage?: string) => {
    if (stage === 'junior') return <span className="mail-inline-chip">{text.donate.stageJunior}</span>;
    if (stage === 'middle') return <span className="mail-inline-chip">{text.donate.stageMiddle}</span>;
    if (stage === 'senior') return <span className="mail-inline-chip">{text.donate.stageSenior}</span>;
    return <span className="text-xs text-[var(--muted)]">{stage || '—'}</span>;
  };

  const columns = useMemo<DataTableColumn[]>(() => [
    { key: 'user', header: text.adminDomainRewards.colUser, width: '6.5rem' },
    { key: 'domain', header: text.adminDomainRewards.colDomain, minWidth: '12rem', hideable: false },
    { key: 'stage', header: isZh ? '入池档位' : 'Entry level', width: '6.5rem' },
    { key: 'days', header: isZh ? '锁定奖励' : 'Locked reward', minWidth: '12rem' },
    { key: 'draws', header: isZh ? '违规状态' : 'Violation', minWidth: '11rem' },
    { key: 'status', header: text.adminDomainRewards.colStatus, width: '8rem' },
    {
      key: 'actions',
      role: 'actions',
      header: text.adminDomainRewards.colAction,
      align: 'right',
      width: '7rem',
      hideable: false,
    },
  ], [isZh, text]);

  const rows: DataTableRow[] = (ledgers.data?.items || []).map((row) => ({
    key: row.id,
    cells: [
      <span key="user" className="font-mono text-xs">
        #{row.user_id}
      </span>,
      <span key="domain" className="font-medium">
        {row.domain}
      </span>,
      <span key="stage">{stageLabel(row.stage)}</span>,
      <span key="days" className="tabular-nums">
        {row.reward_eligible ? awardText(row, isZh) : '—'}{' '}
        {row.granted_at
          ? isZh
            ? '已发放'
            : 'Granted'
          : row.qualified_at && row.reward_eligible
            ? isZh
              ? '待发放'
              : 'Pending'
            : null}
      </span>,
      <span key="draws" className="tabular-nums">
        {row.violation ? (
          <>
            {row.violation.reason === 'exited_mx'
              ? isZh
                ? '逾期'
                : 'MX'
              : isZh
                ? '提前撤回'
                : 'Early exit'}{' '}
            ·{' '}
            {row.violation.released_at
              ? isZh
                ? '已解除'
                : 'Released'
              : isZh
                ? '到期 '
                : 'Expires '}
            {new Date(row.violation.released_at ?? row.violation.expires_at).toLocaleString()}
          </>
        ) : (
          '—'
        )}
      </span>,
      <span key="status">
        {row.status === 'active' && row.suspended_at ? (
          <span className="status-pill status-warn">{isZh ? '暂停供应' : 'Paused'}</span>
        ) : (
          statusBadge(row.status)
        )}
      </span>,
      row.violation && !row.violation.released_at && row.user_id ? (
        <Button
          key="unblock"
          type="button"
          variant="ghost"
          size="sm"
          leadingIcon={<Unlock size={13} aria-hidden="true" />}
          onClick={() => setPendingUnblockId(row.user_id ?? null)}
        >
          {text.adminDomainRewards.unblock}
        </Button>
      ) : (
        <span key="none" className="text-xs text-[var(--muted)]">
          —
        </span>
      ),
    ],
  }));

  const triggerManualUnblock = () => {
    const id = Number(unblockId);
    if (id > 0) setPendingUnblockId(id);
  };

  const ledgerItems = ledgers.data?.items ?? [];
  const totalLedgers = ledgers.data?.total ?? ledgerItems.length;
  // 按账本状态计算只读统计胶囊数值（冷静/待入账、已入账、已退池）
  const coolingLedgers = ledgerItems.filter(
    (row) => row.status === 'active' && !row.granted_at
  ).length;
  const grantedLedgers = ledgerItems.filter((row) => Boolean(row.granted_at)).length;
  const exitedLedgers = ledgerItems.filter((row) => row.status !== 'active').length;
  const hasActiveLedgerFilter = status !== 'all' || Boolean(q.trim());
  const resetLedgerFilter = () => {
    setStatus('all');
    setQ('');
    setPage(1);
  };

  return (
    <div className="admin-page grid gap-4 rewards-page">
      {/* 精简双 Tab 顶栏（移除装饰图标框，保持纯净文字主标题） */}
      <header className="rewards-hub-bar">
        <div className="rewards-hub-title">
          <h1>
            {activeTab === 'config'
              ? text.adminDomainRewards.settings
              : text.adminDomainRewards.ledgers}
          </h1>
        </div>
        <div className="rewards-hub-tabs">
          <SegmentedTabs
            size="sm"
            value={activeTab}
            ariaLabel={text.page['admin-domain-rewards']}
            items={[
              {
                value: 'config',
                label: text.adminDomainRewards.settings,
                icon: <SlidersHorizontal size={14} aria-hidden="true" />,
              },
              {
                value: 'ledgers',
                label: text.adminDomainRewards.ledgers,
                icon: <ReceiptText size={14} aria-hidden="true" />,
              },
            ]}
            onValueChange={(value) => setActiveTab(value as RewardsTab)}
          />
        </div>
      </header>

      {activeTab === 'config' ? (
        config ? (
          <DonationSettingsForm
            value={config}
            change={handleDraftChange}
            pending={save.isPending}
            dirty={!!draft}
            save={() => save.mutate(config)}
            reset={() => {
              setDraft(null);
              void settings.refetch();
            }}
          />
        ) : (
          <div className="panel rewards-config-fallback">
            <Button
              type="button"
              variant="secondary"
              size="sm"
              loading={settings.isFetching}
              onClick={() => void settings.refetch()}
              disabled={settings.isFetching}
            >
              {settings.isError ? text.common.refresh : text.common.loading}
            </Button>
          </div>
        )
      ) : (
        <div className="admin-ledger-stack">
          <div
            className="console-list-toolbar rewards-ledger-toolbar"
            role="toolbar"
            aria-label={text.adminDomainRewards.ledgers}
          >
            {/* Row 1：左侧搜索 + 紧凑状态下拉 + 动态重置；右侧内联用户解封操作 + InfoTip */}
            <div className="console-list-toolbar-row rewards-ledger-toolbar-row">
              <div className="console-list-toolbar-left">
                <label className="table-toolbar-search console-list-toolbar-search">
                  <Search size={15} className="table-toolbar-search-icon" aria-hidden="true" />
                  <input
                    type="search"
                    value={q}
                    onChange={(event) => {
                      setQ(event.target.value);
                      setPage(1);
                    }}
                    placeholder={text.adminSiteDomains.search}
                    aria-label={text.adminSiteDomains.search}
                  />
                  {q ? (
                    <button
                      type="button"
                      className="table-toolbar-search-clear"
                      onClick={() => {
                        setQ('');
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
                  className={`rewards-status-select ${status !== 'all' ? 'is-active' : ''}`}
                  value={status}
                  options={statusOptions}
                  ariaLabel={text.adminDomainRewards.colStatus}
                  onChange={(value) => {
                    setStatus(value as StatusFilter);
                    setPage(1);
                  }}
                />
                {hasActiveLedgerFilter ? (
                  <button
                    type="button"
                    className="rewards-toolbar-reset"
                    onClick={resetLedgerFilter}
                  >
                    {text.common.reset}
                  </button>
                ) : null}
              </div>

              <div className="console-list-toolbar-right rewards-unblock-cluster">
                <Input
                  id="rewards-unblock-uid"
                  controlSize="sm"
                  className="rewards-unblock-input"
                  placeholder={text.adminDomainRewards.userId}
                  aria-label={text.adminDomainRewards.unblockSection}
                  value={unblockId}
                  onChange={(event) => setUnblockId(event.target.value)}
                  onKeyDown={(event) => {
                    if (event.key === 'Enter') {
                      event.preventDefault();
                      triggerManualUnblock();
                    }
                  }}
                />
                <Button
                  type="button"
                  variant="secondary"
                  size="sm"
                  className="rewards-unblock-btn"
                  leadingIcon={<Unlock size={13} aria-hidden="true" />}
                  disabled={!(Number(unblockId) > 0)}
                  onClick={triggerManualUnblock}
                >
                  {text.adminDomainRewards.unblock}
                </Button>
                <InfoTip wide text={releaseHint} label={text.adminDomainRewards.unblockSection} />
              </div>
            </div>

            {/* Row 2（无横向分割线）：左侧只读彩色竖条统计胶囊，右侧 28px 同高视图与刷新维护簇 */}
            <div className="rewards-toolbar-stats-row">
              <div className="rewards-stat-pills" aria-label={isZh ? '账本统计' : 'Ledger stats'}>
                <span className="rewards-stat-pill">
                  <span className="rewards-stat-bar is-neutral" aria-hidden="true" />
                  <span>{isZh ? '全部账本' : 'All ledgers'}</span>
                  <span className="rewards-stat-value">{totalLedgers}</span>
                </span>
                <span className="rewards-stat-pill">
                  <span className="rewards-stat-bar is-warn" aria-hidden="true" />
                  <span>{isZh ? '冷却中' : 'Cooling'}</span>
                  <span className="rewards-stat-value">{coolingLedgers}</span>
                </span>
                <span className="rewards-stat-pill">
                  <span className="rewards-stat-bar is-good" aria-hidden="true" />
                  <span>{isZh ? '已入账' : 'Granted'}</span>
                  <span className="rewards-stat-value">{grantedLedgers}</span>
                </span>
                <span className="rewards-stat-pill">
                  <span className="rewards-stat-bar is-bad" aria-hidden="true" />
                  <span>{isZh ? '已退池' : 'Exited'}</span>
                  <span className="rewards-stat-value">{exitedLedgers}</span>
                </span>
              </div>

              <div className="rewards-toolbar-maint">
                <DataTableViewOptions
                  size="sm"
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
                  onClick={() => ledgers.refetch()}
                  disabled={ledgers.isFetching}
                  className={ledgers.isFetching ? 'is-pending' : ''}
                >
                  <RefreshCw size={14} />
                </IconButton>
              </div>
            </div>
          </div>

          <div className="console-list-table-box">
            <DataTable
              ariaLabel={text.adminDomainRewards.ledgers}
              density="compact"
              emptyLabel={text.adminDomainRewards.empty}
              emptyTone={hasActiveLedgerFilter ? 'neutral' : 'accent'}
              emptyIcon={
                hasActiveLedgerFilter ? (
                  <SearchX size={18} strokeWidth={1.65} />
                ) : (
                  <Award size={18} strokeWidth={1.65} />
                )
              }
              emptyDescription={
                hasActiveLedgerFilter
                  ? isZh
                    ? '当前搜索或状态筛选下没有匹配的奖励账本。'
                    : 'No reward ledgers match the current search or status filter.'
                  : isZh
                    ? '暂无捐赠记录'
                    : 'No donations yet'
              }
              emptyAction={
                hasActiveLedgerFilter ? (
                  <Button variant="ghost" size="sm" type="button" onClick={resetLedgerFilter}>
                    {text.common.reset}
                  </Button>
                ) : undefined
              }
              loading={ledgers.isLoading}
              loadingLabel={text.common.loading}
              error={ledgers.isError}
              errorLabel={text.adminDomainRewards.empty}
              retryLabel={text.common.retry}
              onRetry={() => ledgers.refetch()}
              retryPending={ledgers.isFetching}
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
              page={ledgers.data?.page || page}
              totalPages={ledgers.data?.total_pages || 1}
              totalItems={ledgers.data?.total}
              onPageChange={setPage}
            />
          </div>
        </div>
      )}

      <ConfirmModal
        open={pendingUnblockId != null}
        title={text.adminDomainRewards.unblockTitle}
        description={`#${pendingUnblockId} · ${releaseHint}`}
        confirmText={text.adminDomainRewards.unblock}
        cancelText={text.common.cancel}
        confirmLoading={unblock.isPending}
        onConfirm={() => {
          if (pendingUnblockId != null && pendingUnblockId > 0) unblock.mutate(pendingUnblockId);
        }}
        onCancel={() => setPendingUnblockId(null)}
      />
    </div>
  );
}
