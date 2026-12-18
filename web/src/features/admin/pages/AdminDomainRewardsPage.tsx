import { useState } from 'react';
import { useMutation, useQuery, useQueryClient } from '@tanstack/react-query';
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
  IconButton,
  InfoTip,
  PaginationControls,
  SegmentedTabs,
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

export function AdminDomainRewardsPage() {
  const text = useText();
  const isZh = useAppStore((state) => state.language) === 'zh-CN';
  const queryClient = useQueryClient();
  const [activeTab, setActiveTab] = useState<RewardsTab>('config');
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

  const columns: DataTableColumn[] = [
    { key: 'user', header: text.adminDomainRewards.colUser, width: '6.5rem' },
    { key: 'domain', header: text.adminDomainRewards.colDomain, minWidth: '12rem' },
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
    },
  ];

  const rows: DataTableRow[] = (ledgers.data?.items || []).map((row) => ({
    key: row.id,
    cells: [
      <span key="user" className="font-mono text-xs">
        #{row.user_id}
      </span>,
      <span key="domain" className="font-medium">
        {row.domain}
      </span>,
      <span key="stage" className="mail-inline-chip">
        {row.stage}
      </span>,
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
        {row.status === 'active' && row.suspended_at
          ? isZh
            ? '暂停供应'
            : 'Paused'
          : statusBadge(row.status)}
      </span>,
      row.violation && !row.violation.released_at && row.user_id ? (
        <button
          key="unblock"
          type="button"
          className="btn-ghost"
          onClick={() => setPendingUnblockId(row.user_id ?? null)}
        >
          <Unlock size={13} aria-hidden="true" />
          {text.adminDomainRewards.unblock}
        </button>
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

  // 当前激活阶段配置与实时权重汇总
  const totalLedgers = ledgers.data?.total ?? ledgers.data?.items.length ?? 0;
  const hasActiveLedgerFilter = status !== 'all' || Boolean(q.trim());
  const resetLedgerFilter = () => {
    setStatus('all');
    setQ('');
    setPage(1);
  };

  return (
    <div className="admin-page grid gap-4 rewards-page">
      {/* 与管理后台 Hub 对齐的双 Tab 顶栏 */}
      <header className="rewards-hub-bar">
        <div className="rewards-hub-title">
          <h1>
            <span className="console-hub-title-icon" aria-hidden="true">
              <Award size={17} />
            </span>
            <span>{text.page['admin-domain-rewards']}</span>
          </h1>
        </div>
        <div className="rewards-hub-tabs">
          <SegmentedTabs
            size="lg"
            value={activeTab}
            ariaLabel={text.page['admin-domain-rewards']}
            items={[
              {
                value: 'config',
                label: text.adminDomainRewards.settings,
                icon: <SlidersHorizontal size={15} aria-hidden="true" />,
              },
              {
                value: 'ledgers',
                label: text.adminDomainRewards.ledgers,
                icon: <ReceiptText size={15} aria-hidden="true" />,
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
            change={setDraft}
            pending={save.isPending}
            dirty={!!draft}
            save={() => save.mutate(config)}
            reset={() => {
              setDraft(null);
              void settings.refetch();
            }}
          />
        ) : (
          <button
            type="button"
            className="btn-ghost"
            onClick={() => void settings.refetch()}
            disabled={settings.isFetching}
          >
            {settings.isError ? text.common.refresh : '…'}
          </button>
        )
      ) : (
        <div className="admin-ledger-stack">
          <div
            className="console-list-toolbar"
            role="toolbar"
            aria-label={text.adminDomainRewards.ledgers}
          >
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
                <SegmentedTabs
                  value={status}
                  items={[
                    { value: 'all', label: text.adminDomainRewards.statusAll },
                    { value: 'active', label: text.adminDomainRewards.statusActive },
                    { value: 'exited_mx', label: text.adminDomainRewards.statusMx },
                    { value: 'exited_admin', label: text.adminDomainRewards.statusAdmin },
                    { value: 'exited_user', label: text.adminDomainRewards.statusUser },
                  ]}
                  onValueChange={(value) => {
                    setStatus(value as StatusFilter);
                    setPage(1);
                  }}
                  ariaLabel={text.adminDomainRewards.colStatus}
                  size="sm"
                />
              </div>
              <div className="console-list-toolbar-right">
                <div className="console-list-toolbar-utils">
                  <span className="admin-toolbar-stat-chip">
                    {isZh ? `共 ${totalLedgers} 条账本` : `${totalLedgers} ledgers`}
                  </span>
                  <InfoTip wide text={releaseHint} />
                  <IconButton
                    title={text.common.refresh}
                    onClick={() => ledgers.refetch()}
                    disabled={ledgers.isFetching}
                    className={ledgers.isFetching ? 'is-pending' : ''}
                  >
                    <RefreshCw size={15} />
                  </IconButton>
                </div>
              </div>
            </div>

            <div className="toolbar-selection-row rewards-unblock-row">
              <div className="toolbar-selection-left rewards-unblock-controls">
                <label htmlFor="rewards-unblock-uid" className="rewards-unblock-label">
                  {text.adminDomainRewards.unblockSection}
                </label>
                <Input
                  id="rewards-unblock-uid"
                  controlSize="sm"
                  className="rewards-unblock-input"
                  placeholder={text.adminDomainRewards.userId}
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
                  leadingIcon={<Unlock size={13} aria-hidden="true" />}
                  disabled={!(Number(unblockId) > 0)}
                  onClick={triggerManualUnblock}
                >
                  {text.adminDomainRewards.unblock}
                </Button>
              </div>
              <div className="toolbar-selection-right">
                <span className="rewards-unblock-hint">{releaseHint}</span>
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
                  <button className="btn-ghost" type="button" onClick={resetLedgerFilter}>
                    {text.common.reset}
                  </button>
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
