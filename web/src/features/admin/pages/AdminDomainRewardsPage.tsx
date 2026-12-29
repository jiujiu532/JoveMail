import { useCallback, useEffect, useMemo, useRef, useState } from 'react';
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
  ConfigHistoryDrawer,
  ConfirmModal,
  DataTable,
  DataTableViewOptions,
  IconButton,
  InfoTip,
  PaginationControls,
  SegmentedTabs,
  SelectDropdown,
  SettingsSaveBar,
} from '../../../components/shared';
import type { DataTableColumn, DataTableRow } from '../../../components/shared';
import { Button, Input } from '../../../components/ui';
import { useSettingsDraft } from '../../../hooks';
import { isVersionConflictError } from '../../../lib/openapiClient';
import { queryKeys } from '../../../lib/queryKeys';
import { useText } from '../../../locales';
import { useAppStore } from '../../../store';
import {
  fetchDonateRewardSettings,
  getDonateRewardSettingsHistoryVersion,
  listAdminDonateLedgers,
  listDonateRewardSettingsHistory,
  saveDonateRewardSettings,
  unblockDonateUser,
} from '../../donate/api';
import {
  awardText,
  type DonateRewardSafeSnapshot,
  type DonateRewardSettings,
} from '../../donate/types';
import { DonationSettingsForm } from '../../donate/DonationSettingsForm';
import {
  computeDonateConflictDiffs,
  formatDonateFieldLabel,
  normalizeDonateRewardSettings,
  validateDonateRewardSettings,
} from '../../donate/settingsHelpers';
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
  const [historyOpen, setHistoryOpen] = useState(false);
  const [selectedHistoryVersion, setSelectedHistoryVersion] = useState<number | null>(null);
  const [rawNumericDrafts, setRawNumericDrafts] = useState<Record<string, string>>({});
  const conflictPanelRef = useRef<HTMLDivElement | null>(null);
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

  const normalizedBaseline = useMemo<DonateRewardSettings | null>(() => {
    if (!settings.data) return null;
    return {
      ...settings.data,
      version:
        typeof settings.data.version === 'number' && settings.data.version > 0
          ? settings.data.version
          : 1,
    };
  }, [settings.data]);

  const handleRawNumericChange = useCallback((fieldKey: string, raw: string | null) => {
    setRawNumericDrafts((prev) => {
      if (raw === null) {
        if (!(fieldKey in prev)) return prev;
        const next = { ...prev };
        delete next[fieldKey];
        return next;
      }
      return { ...prev, [fieldKey]: raw };
    });
  }, []);

  // 按前缀或全量清理表单内暂存的非法数字文本，避免切入 JSON 编辑、删行或切换奖品类型后残留旧键阻塞保存。
  const handleClearRawNumericDrafts = useCallback((prefix?: string) => {
    setRawNumericDrafts((prev) => {
      if (!prefix) {
        return Object.keys(prev).length === 0 ? prev : {};
      }
      let changed = false;
      const next: Record<string, string> = {};
      for (const [key, val] of Object.entries(prev)) {
        if (key.startsWith(prefix)) {
          changed = true;
        } else {
          next[key] = val;
        }
      }
      return changed ? next : prev;
    });
  }, []);

  const validateDraft = useCallback(
    (draft: DonateRewardSettings) => validateDonateRewardSettings(draft, isZh, rawNumericDrafts),
    [isZh, rawNumericDrafts]
  );

  const computeConflictDiffs = useCallback(
    (latest: DonateRewardSettings, draft: DonateRewardSettings) =>
      computeDonateConflictDiffs(latest, draft, isZh),
    [isZh]
  );

  // JSON 模式下具体子字段输入不在 DOM 中，定位聚焦自动回退到 JSON 编辑区避免静默无反应。
  const focusRewardsField = useCallback((fieldKey: string) => {
    if (typeof document === 'undefined') return;
    const escaped = fieldKey.replace(/\\/g, '\\\\').replace(/"/g, '\\"');
    const target =
      document.querySelector<HTMLElement>(`[data-settings-field="${escaped}"]`) ??
      document.getElementById(fieldKey) ??
      document.querySelector<HTMLElement>('[data-settings-field="machine_json"]');
    if (!target) return;
    if (typeof target.scrollIntoView === 'function') {
      target.scrollIntoView({ block: 'center', behavior: 'smooth' });
    }
    if (typeof target.focus === 'function') {
      target.focus();
    }
  }, []);

  const settingsDraft = useSettingsDraft<DonateRewardSettings>({
    baseline: normalizedBaseline,
    normalize: normalizeDonateRewardSettings,
    validate: validateDraft,
    focusField: focusRewardsField,
    computeConflictDiffs,
    hasExternalDirty: Object.keys(rawNumericDrafts).length > 0,
    unsavedMessage: text.oauth.unsaved_desc,
    onSave: async ({ draft, expectedVersion, restoredFromVersion }) => {
      return saveDonateRewardSettings({
        expected_version: expectedVersion,
        min_stay_days: draft.min_stay_days,
        commitment_days: draft.commitment_days,
        repair_days: draft.repair_days,
        violation_days: draft.violation_days,
        exit_limit: draft.exit_limit,
        machine_json: draft.machine_json,
        ...(restoredFromVersion != null ? { restored_from_version: restoredFromVersion } : {}),
      });
    },
    onSaved: (saved) => {
      setRawNumericDrafts({});
      toast.success(text.adminDomainRewards.saved);
      queryClient.setQueryData(queryKeys.admin.donateSettings, saved);
      void queryClient.invalidateQueries({ queryKey: queryKeys.admin.donateSettingsHistory });
      void queryClient.invalidateQueries({ queryKey: queryKeys.donate.me });
    },
    onBaselineSynced: (latest) => {
      setRawNumericDrafts({});
      queryClient.setQueryData(queryKeys.admin.donateSettings, latest);
      void queryClient.invalidateQueries({ queryKey: queryKeys.admin.donateSettingsHistory });
    },
    onError: (error) => {
      if (isVersionConflictError(error)) {
        toast.error(
          isZh
            ? '配置已被其他会话更新，草稿已保留，请核对最新变更。'
            : 'Settings were updated elsewhere. Your draft is preserved; review the differences.'
        );
        return;
      }
      toast.error(error instanceof Error ? error.message : String(error));
    },
  });

  const historyList = useQuery({
    queryKey: queryKeys.admin.donateSettingsHistory,
    queryFn: () => listDonateRewardSettingsHistory(),
    enabled: historyOpen,
    staleTime: 10_000,
  });

  const historyItems = useMemo(() => historyList.data?.items ?? [], [historyList.data]);

  useEffect(() => {
    if (!historyOpen) return;
    if (historyItems.length === 0) return;
    if (
      selectedHistoryVersion == null ||
      !historyItems.some((item) => item.version === selectedHistoryVersion)
    ) {
      setSelectedHistoryVersion(historyItems[0].version);
    }
  }, [historyItems, historyOpen, selectedHistoryVersion]);

  const historyDetail = useQuery({
    queryKey: queryKeys.admin.donateSettingsHistoryVersion(selectedHistoryVersion),
    queryFn: () => getDonateRewardSettingsHistoryVersion(selectedHistoryVersion as number),
    enabled: historyOpen && selectedHistoryVersion != null,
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

  const hasRawNumericDrafts = Object.keys(rawNumericDrafts).length > 0;
  const effectiveDirty = settingsDraft.isDirty || hasRawNumericDrafts;

  const handleResetDraft = () => {
    setRawNumericDrafts({});
    settingsDraft.resetDraft();
  };

  const handleLoadHistoricalDraft = (snapshot: DonateRewardSafeSnapshot, fromVersion: number) => {
    setRawNumericDrafts({});
    const currentBase = settingsDraft.baseline;
    const matchesCurrent =
      currentBase != null &&
      JSON.stringify(normalizeDonateRewardSettings({ ...currentBase, ...snapshot })) ===
        JSON.stringify(normalizeDonateRewardSettings(currentBase));
    settingsDraft.loadHistoricalDraft(snapshot, fromVersion);
    if (matchesCurrent) {
      const msg = isZh
        ? '所选版本与当前线上配置一致，无需保存。'
        : 'Selected version matches the current live settings; no save needed.';
      if (typeof toast.info === 'function') {
        toast.info(msg);
      } else {
        toast.success(msg);
      }
      return;
    }
    toast.success(
      isZh
        ? `已将版本 v${fromVersion} 载入草稿，确认后点击保存即可生成新版本。`
        : `Loaded v${fromVersion} into draft. Click save when ready to publish as a new version.`
    );
  };

  const scrollToConflictPanel = () => {
    conflictPanelRef.current?.scrollIntoView?.({ block: 'center', behavior: 'smooth' });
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
        settingsDraft.draft && settingsDraft.baseline ? (
          <>
            <DonationSettingsForm
              value={settingsDraft.draft}
              currentVersion={settingsDraft.baseline.version}
              change={settingsDraft.setDraft}
              pending={settingsDraft.isSaving}
              canSubmit={effectiveDirty && !settingsDraft.conflict}
              save={() => void settingsDraft.save()}
              fieldErrors={settingsDraft.fieldErrors}
              rawNumericDrafts={rawNumericDrafts}
              onRawNumericChange={handleRawNumericChange}
              onClearRawNumericDrafts={handleClearRawNumericDrafts}
              onClearFieldError={settingsDraft.clearFieldError}
              conflict={settingsDraft.conflict}
              conflictPanelRef={conflictPanelRef}
              onReloadLatest={() => {
                setRawNumericDrafts({});
                settingsDraft.adoptLatestAndReload();
              }}
              onRebaseLatest={settingsDraft.rebaseOntoLatest}
              onOpenHistory={() => setHistoryOpen(true)}
            />

            <SettingsSaveBar
              isDirty={effectiveDirty}
              isSaving={settingsDraft.isSaving}
              restoredFromVersion={settingsDraft.restoredFromVersion}
              conflictVersion={settingsDraft.conflict?.currentVersion ?? null}
              saveError={settingsDraft.saveError}
              saveLabel={isZh ? '保存奖励配置' : 'Save reward settings'}
              discardLabel={isZh ? '放弃更改' : 'Discard changes'}
              onDiscard={handleResetDraft}
              onSave={() => void settingsDraft.save()}
              onReloadLatest={() => {
                setRawNumericDrafts({});
                settingsDraft.adoptLatestAndReload();
              }}
              onRebaseLatest={settingsDraft.rebaseOntoLatest}
              onReviewConflict={scrollToConflictPanel}
            />

            <ConfigHistoryDrawer<DonateRewardSafeSnapshot>
              open={historyOpen}
              scope="donate_rewards"
              title={isZh ? '奖励配置版本历史' : 'Reward settings history'}
              currentVersion={settingsDraft.baseline.version}
              isDirty={effectiveDirty}
              items={historyItems}
              isLoadingList={historyList.isLoading || historyList.isFetching}
              listError={
                historyList.isError
                  ? historyList.error instanceof Error
                    ? historyList.error.message
                    : String(historyList.error)
                  : null
              }
              onRefreshList={() => void historyList.refetch()}
              selectedVersion={selectedHistoryVersion}
              onSelectVersion={setSelectedHistoryVersion}
              detail={historyDetail.data ?? null}
              isLoadingDetail={historyDetail.isLoading || historyDetail.isFetching}
              detailError={
                historyDetail.isError
                  ? historyDetail.error instanceof Error
                    ? historyDetail.error.message
                    : String(historyDetail.error)
                  : null
              }
              formatFieldLabel={(field) => formatDonateFieldLabel(field, isZh)}
              onLoadDraft={handleLoadHistoricalDraft}
              onClose={() => setHistoryOpen(false)}
            />
          </>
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
