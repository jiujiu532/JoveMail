import { useEffect, useMemo, useRef, useState } from 'react';
import { useMutation, useQuery, useQueryClient } from '@tanstack/react-query';
import {
  AlertTriangle,
  ArrowDown,
  ArrowRight,
  ArrowUp,
  Check,
  Copy,
  Gift,
  Globe2,
  SearchX,
  Sparkles,
  X,
} from 'lucide-react';
import { toast } from 'sonner';
import { ApiError, type User } from '../api';
import {
  ConfirmModal,
  DEFAULT_STANDARD_PAGE_SIZE,
  DataTable,
  DataTableViewOptions,
  DataWorkbenchToolbar,
  DateTimeRangePicker,
  EmptyState,
  InfoTip,
  PaginationControls,
  STANDARD_PAGE_SIZE_OPTIONS,
  SelectDropdown,
  useWorkbenchCopy,
  type DataTableColumn,
  type DataTableRow,
  type DataTableSortState,
  type DataWorkbenchStatItem,
} from '../components/shared';
import { Button, PageHeader, Panel } from '../components/ui';
import { useTableUrlState } from '../hooks/useTableUrlState';
import { useTableViewPreferences } from '../hooks/useTableViewPreferences';
import { copy as copyText } from '../lib/clipboard';
import { notifySuccess } from '../lib/feedback';
import { queryKeys } from '../lib/queryKeys';
import { useText } from '../locales';
import { useAppStore } from '../store';
import { requestId } from '../features/billing/contracts';
import {
  appDonationsRootKey,
  drawDonateReward,
  fetchAppDonations,
  fetchDonateMe,
  leavePoolDomain,
} from '../features/donate/api';
import { useDonateCopy } from '../features/donate/copy';
import { DonatePrizeGuideDialog } from '../features/donate/DonatePrizeGuideDialog';
import { DonateSlotMachine } from '../features/donate/DonateSlotMachine';
import {
  awardText,
  parseMachineJSON,
  prizeName,
  prizeOdds,
  withdrawalDescription,
  type DonateLedger,
  type Prize,
} from '../features/donate/types';
import { invalidateDomainQueries } from './domainPageUtils';
import '../styles/admin.css';
import '../styles/data-workspace.css';
import '../features/donate/donate.css';

type StatusFilter = 'all' | 'active' | 'exited_user' | 'exited_mx' | 'exited_admin';
type EventFilter = 'all' | 'cooling' | 'qualified' | 'granted' | 'paused' | 'exited';
type SortKey = 'created_at' | 'eligible_from' | 'reward_cents' | 'status' | 'id';

type AppDonationFilters = {
  status: StatusFilter;
  event: EventFilter;
  donation_id: string;
  domain_id: string;
};

const DEFAULT_FILTERS: AppDonationFilters = {
  status: 'all',
  event: 'all',
  donation_id: '',
  domain_id: '',
};

const FILTER_OPTIONS = {
  status: ['all', 'active', 'exited_user', 'exited_mx', 'exited_admin'] as const,
  event: ['all', 'cooling', 'qualified', 'granted', 'paused', 'exited'] as const,
};

const POSITIVE_INT_OR_EMPTY = (value: string) => value === '' || /^[1-9]\d*$/.test(value);

const FILTER_VALIDATORS = {
  donation_id: POSITIVE_INT_OR_EMPTY,
  domain_id: POSITIVE_INT_OR_EMPTY,
};

const SORT_KEYS: readonly SortKey[] = [
  'created_at',
  'eligible_from',
  'reward_cents',
  'status',
  'id',
];

const COLUMN_TO_SORT: Record<string, SortKey> = {
  status: 'status',
  reward: 'reward_cents',
  eligible: 'eligible_from',
  created: 'created_at',
};

const SORT_TO_COLUMN: Record<SortKey, string> = {
  created_at: 'created',
  eligible_from: 'eligible',
  reward_cents: 'reward',
  status: 'status',
  id: 'created',
};

function formatDateTime(value: string | null | undefined, locale: string) {
  if (!value) return '—';
  const d = new Date(value);
  if (Number.isNaN(d.getTime())) return '—';
  return d.toLocaleString(locale, { hour12: false });
}

function renderDonationStatusCell(
  ledger: DonateLedger,
  copy: ReturnType<typeof useDonateCopy>['copy']
) {
  const poolBadge =
    ledger.status === 'active' ? (
      <span className="status-pill status-ok">{copy.statusActive}</span>
    ) : ledger.status === 'exited_mx' ? (
      <span className="status-pill status-bad">{copy.statusExitedMx}</span>
    ) : ledger.status === 'exited_admin' ? (
      <span className="status-pill status-warn">{copy.statusExitedAdmin}</span>
    ) : (
      <span className="status-pill">{copy.statusExitedUser}</span>
    );

  let eventPill: React.ReactNode = null;
  if (ledger.status === 'active') {
    if (ledger.paused_at) {
      eventPill = <span className="status-pill status-warn">{copy.eventPaused}</span>;
    } else if (ledger.suspended_at) {
      eventPill = <span className="status-pill status-warn">{copy.eventSuspended}</span>;
    } else if (ledger.qualified_at) {
      eventPill =
        ledger.granted_at || !ledger.reward_eligible ? (
          <span className="status-pill status-ok">{copy.eventGranted}</span>
        ) : (
          <span className="status-pill status-ok">{copy.eventPendingGrant}</span>
        );
    } else {
      eventPill = <span className="status-pill">{copy.eventCooling}</span>;
    }
  } else if (ledger.reward_eligible && ledger.qualified_at) {
    eventPill = ledger.granted_at ? (
      <span className="status-pill status-ok">{copy.eventGranted}</span>
    ) : (
      <span className="status-pill status-warn">{copy.eventPendingGrant}</span>
    );
  }

  return (
    <div className="flex flex-wrap items-center gap-1.5">
      {poolBadge}
      {eventPill}
    </div>
  );
}

function renderDonationTimelineCell(
  ledger: DonateLedger,
  copy: ReturnType<typeof useDonateCopy>['copy'],
  locale: string
) {
  if (ledger.exited_at) {
    return (
      <span className="text-xs text-[var(--muted)] tabular-nums">
        {copy.exitedAt(formatDateTime(ledger.exited_at, locale))}
      </span>
    );
  }
  if (ledger.paused_at && ledger.repair_until) {
    return (
      <span className="text-xs text-[var(--warn)] tabular-nums">
        {copy.repairUntil(formatDateTime(ledger.repair_until, locale))}
      </span>
    );
  }
  return (
    <div className="grid gap-0.5 text-xs tabular-nums">
      <span className="text-[var(--foreground)]">
        {ledger.qualified_at
          ? copy.qualifiedAt(formatDateTime(ledger.qualified_at, locale))
          : copy.eligibleFrom(formatDateTime(ledger.eligible_from, locale))}
      </span>
      {ledger.commit_until ? (
        <span className="text-[var(--muted)]">
          {copy.commitUntil(formatDateTime(ledger.commit_until, locale))}
        </span>
      ) : null}
    </div>
  );
}

export function DonationsPage({ user }: { user: User }) {
  return <DonationsWorkspace key={user.id} user={user} />;
}

function DonationsWorkspace({ user }: { user: User }) {
  const { zh, copy } = useDonateCopy();
  const text = useText();
  const workbenchCopy = useWorkbenchCopy();
  const language = useAppStore((s) => s.language);
  const queryClient = useQueryClient();

  const [guideOpen, setGuideOpen] = useState(false);
  const [copiedMx, setCopiedMx] = useState(false);
  const [leaveTarget, setLeaveTarget] = useState<DonateLedger | null>(null);
  const [resetVersion, setResetVersion] = useState(0);
  const feedbackOriginRef = useRef<HTMLElement | null>(null);

  const urlState = useTableUrlState<AppDonationFilters>({
    defaultPageSize: DEFAULT_STANDARD_PAGE_SIZE,
    pageSizeOptions: STANDARD_PAGE_SIZE_OPTIONS,
    searchParam: 'q',
    defaultFilters: DEFAULT_FILTERS,
    filterOptions: FILTER_OPTIONS,
    filterValidators: FILTER_VALIDATORS,
    createdFromParam: 'created_from',
    createdBeforeParam: 'created_before',
    sortParam: 'sort',
    directionParam: 'direction',
    defaultSort: 'created_at',
    defaultDirection: 'desc',
    sortOptions: SORT_KEYS,
  });

  const sortKey: SortKey = SORT_KEYS.includes(urlState.sort as SortKey)
    ? (urlState.sort as SortKey)
    : 'created_at';

  const donateMe = useQuery({
    queryKey: queryKeys.donate.me,
    queryFn: ({ signal }) => fetchDonateMe({ signal }),
    retry: false,
    staleTime: 30_000,
  });

  const donations = useQuery({
    queryKey: [
      ...appDonationsRootKey,
      user.id,
      urlState.filters.status,
      urlState.filters.event,
      urlState.filters.donation_id,
      urlState.filters.domain_id,
      urlState.search,
      urlState.createdFrom,
      urlState.createdBefore,
      sortKey,
      urlState.direction,
      urlState.page,
      urlState.pageSize,
    ],
    queryFn: ({ signal }) => {
      const params = new URLSearchParams({
        page: String(urlState.page),
        per_page: String(urlState.pageSize),
        sort: sortKey,
        direction: urlState.direction,
      });
      if (urlState.filters.status !== 'all') params.set('status', urlState.filters.status);
      if (urlState.filters.event !== 'all') params.set('event', urlState.filters.event);
      if (urlState.filters.donation_id) params.set('donation_id', urlState.filters.donation_id);
      if (urlState.filters.domain_id) params.set('domain_id', urlState.filters.domain_id);
      if (urlState.search.trim()) params.set('q', urlState.search.trim());
      if (urlState.createdFrom) params.set('created_from', urlState.createdFrom);
      if (urlState.createdBefore) params.set('created_before', urlState.createdBefore);
      return fetchAppDonations(params, { signal });
    },
    retry: false,
  });

  useEffect(() => {
    if (donations.isFetching || donations.isError || !donations.data) return;
    const lastValidPage = Math.max(1, donations.data.total_pages || 1);
    if (urlState.page > lastValidPage) {
      urlState.clampPage(lastValidPage);
    }
  }, [donations.data, donations.isError, donations.isFetching, urlState]);

  const me = donateMe.data;
  const machine = me ? parseMachineJSON(me.machine_json) : null;
  const account = me?.account;
  const prizes = useMemo(() => prizeOdds(machine?.prizes ?? [], zh), [machine?.prizes, zh]);

  // 抽奖 request_id 幂等保护：同一意图失败重试复用相同 request_id，确认成功后轮换。
  const pendingDrawRequestIdRef = useRef<string | null>(null);
  const pendingDrawLastIdRef = useRef<number>(me?.last_draw?.draw_id ?? 0);

  const drawMutation = useMutation({
    mutationFn: (reqId: string) => drawDonateReward(reqId),
    retry: false,
    onSuccess: (data) => {
      pendingDrawRequestIdRef.current = null;
      pendingDrawLastIdRef.current = Math.max(pendingDrawLastIdRef.current, data.draw_id ?? 0);
    },
    onError: () => {
      toast.error(copy.drawCheckError);
    },
    onSettled: () => {
      void queryClient.invalidateQueries({ queryKey: queryKeys.donate.me });
      void queryClient.invalidateQueries({ queryKey: appDonationsRootKey });
      void queryClient.invalidateQueries({ queryKey: queryKeys.billing.balanceRoot });
      void queryClient.invalidateQueries({ queryKey: queryKeys.quotaUsage });
    },
  });

  useEffect(() => {
    const latestDrawId = me?.last_draw?.draw_id ?? 0;
    if (!drawMutation.isPending && latestDrawId > pendingDrawLastIdRef.current) {
      pendingDrawRequestIdRef.current = null;
      pendingDrawLastIdRef.current = latestDrawId;
    }
  }, [drawMutation.isPending, me?.last_draw?.draw_id]);

  const handleDraw = () => {
    if (drawMutation.isPending) return;
    const reqId = pendingDrawRequestIdRef.current ?? requestId();
    pendingDrawRequestIdRef.current = reqId;
    pendingDrawLastIdRef.current = Math.max(
      pendingDrawLastIdRef.current,
      me?.last_draw?.draw_id ?? 0
    );
    drawMutation.mutate(reqId);
  };

  const leaveMutation = useMutation({
    mutationFn: ({ domainId, ledgerId }: { domainId: number; ledgerId: number }) =>
      leavePoolDomain(domainId, ledgerId),
    retry: false,
    onSuccess: () => {
      invalidateDomainQueries(queryClient);
      void queryClient.invalidateQueries({ queryKey: appDonationsRootKey });
      notifySuccess(text.donate.left, { origin: feedbackOriginRef.current });
      setLeaveTarget(null);
      feedbackOriginRef.current = null;
    },
    onError: (error) => {
      feedbackOriginRef.current = null;
      if (error instanceof ApiError && error.httpStatus === 409) {
        setLeaveTarget(null);
        invalidateDomainQueries(queryClient);
        void queryClient.invalidateQueries({ queryKey: appDonationsRootKey });
        toast.error(copy.leaveConflict);
        return;
      }
      toast.error(error instanceof Error ? error.message : String(error));
    },
  });

  const handleCopyMx = async () => {
    if (!me?.dns?.mx?.value) return;
    const ok = await copyText(me.dns.mx.value);
    if (!ok) return;
    setCopiedMx(true);
    window.setTimeout(() => setCopiedMx(false), 1600);
  };

  const goToMyDomains = () => {
    useAppStore.getState().navigatePath('/app/domains');
  };

  const nextLevel =
    account && machine ? machine.levels.find((level) => level.days > account.growth_days) : undefined;
  const daysToNext =
    nextLevel && account ? Math.max(0, nextLevel.days - account.growth_days) : null;

  let lastPrizeLabel = '';
  if (me?.last_draw) {
    try {
      const parsed: Prize = JSON.parse(me.last_draw.payload_json);
      lastPrizeLabel = prizeName(parsed, zh);
    } catch {
      lastPrizeLabel = '';
    }
  }

  const columns = useMemo<DataTableColumn[]>(
    () => [
      {
        key: 'domain',
        header: copy.colDomain,
        viewLabel: copy.colDomain,
        minWidth: '14rem',
        hideable: false,
        mobileTitle: true,
      },
      {
        key: 'status',
        header: copy.colStatus,
        viewLabel: copy.colStatus,
        sortLabel: copy.colStatus,
        minWidth: '11rem',
        sortable: true,
        mobileBadge: true,
      },
      {
        key: 'reward',
        header: copy.colReward,
        viewLabel: copy.colReward,
        sortLabel: copy.colReward,
        minWidth: '12rem',
        sortable: true,
        mobilePriority: 1,
      },
      {
        key: 'eligible',
        header: copy.colEligible,
        viewLabel: copy.colEligible,
        sortLabel: copy.colEligible,
        minWidth: '12rem',
        sortable: true,
        mobilePriority: 2,
      },
      {
        key: 'created',
        header: copy.colCreated,
        viewLabel: copy.colCreated,
        sortLabel: copy.colCreated,
        minWidth: '10.5rem',
        sortable: true,
        mobilePriority: 3,
      },
      {
        key: 'actions',
        role: 'actions',
        header: copy.colActions,
        viewLabel: copy.colActions,
        align: 'right',
        width: '9rem',
        hideable: false,
      },
    ],
    [copy]
  );

  const viewPrefs = useTableViewPreferences({
    tableId: 'app-donations',
    mode: 'workspace',
    userId: user.id,
    columns,
  });

  const focusedDonationId = urlState.filters.donation_id;
  const focusedDomainId = urlState.filters.domain_id;
  const hasFocus = Boolean(focusedDonationId || focusedDomainId);

  const hasActiveFilters =
    urlState.filters.status !== 'all' ||
    urlState.filters.event !== 'all' ||
    hasFocus ||
    Boolean(urlState.search.trim()) ||
    Boolean(urlState.timeRange) ||
    urlState.missingSearchKeyword ||
    urlState.queryScopeDegraded;

  const handleResetAll = () => {
    setResetVersion((v) => v + 1);
    urlState.resetAll({ keepPageSize: true });
  };

  const handleClearFocus = () => {
    urlState.setFilters((prev) => ({
      ...prev,
      donation_id: '',
      domain_id: '',
    }));
  };

  const sortState: DataTableSortState = {
    key: SORT_TO_COLUMN[sortKey] ?? 'created',
    direction: urlState.direction,
  };

  const handleTableSortChange = (next: DataTableSortState) => {
    const mapped = COLUMN_TO_SORT[next.key];
    if (!mapped) return;
    urlState.setSort(mapped, next.direction, { resetPage: true });
  };

  const summary = donations.data?.summary;
  const statsUnavailable = donations.isLoading || donations.isError;
  const statsItems = useMemo<DataWorkbenchStatItem[]>(
    () => [
      { key: 'total', label: copy.statTotal, value: summary?.total, tone: 'neutral' },
      { key: 'active', label: copy.statActive, value: summary?.active, tone: 'good' },
      { key: 'cooling', label: copy.statCooling, value: summary?.cooling, tone: 'primary' },
      { key: 'qualified', label: copy.statQualified, value: summary?.qualified, tone: 'primary' },
      { key: 'granted', label: copy.statGranted, value: summary?.granted, tone: 'good' },
      { key: 'paused', label: copy.statPaused, value: summary?.paused, tone: 'warn' },
      { key: 'exited', label: copy.statExited, value: summary?.exited, tone: 'neutral' },
    ],
    [copy, summary]
  );

  const items = useMemo(() => donations.data?.items ?? [], [donations.data?.items]);
  const totalItems = donations.data?.total;
  const totalPages = Math.max(1, donations.data?.total_pages ?? 1);

  const rows = useMemo<DataTableRow[]>(
    () =>
      items.map((ledger) => {
        const isFocused =
          (focusedDonationId && String(ledger.id) === focusedDonationId) ||
          (focusedDomainId && ledger.domain_id != null && String(ledger.domain_id) === focusedDomainId);
        const canLeave = ledger.status === 'active' && Boolean(ledger.domain_id);
        return {
          key: ledger.id,
          selected: Boolean(isFocused),
          cells: [
            <div
              className="grid gap-0.5"
              data-donation-ledger={ledger.id}
              data-donation-focused={isFocused ? 'true' : undefined}
            >
              <div className="flex flex-wrap items-center gap-1.5">
                <strong className="font-mono text-xs font-semibold text-[var(--foreground)]">
                  {ledger.domain}
                </strong>
                <span className="font-mono text-xs text-[var(--muted)]">#{ledger.id}</span>
                {ledger.stage ? (
                  <span className="mail-inline-chip">{ledger.stage}</span>
                ) : null}
                {!ledger.reward_eligible ? (
                  <span className="donate-ledger-tag">{copy.growthOnly}</span>
                ) : null}
              </div>
            </div>,
            renderDonationStatusCell(ledger, copy),
            <span className="text-xs tabular-nums text-[var(--foreground)]">
              {ledger.reward_eligible ? awardText(ledger, zh) : copy.growthOnlyDetail}
            </span>,
            renderDonationTimelineCell(ledger, copy, language),
            <span className="font-mono text-xs tabular-nums text-[var(--muted)]">
              {formatDateTime(ledger.created_at, language)}
            </span>,
            canLeave ? (
              <Button
                type="button"
                variant="ghost"
                size="sm"
                className="donate-ledger-leave-btn"
                disabled={leaveMutation.isPending}
                onClick={(event) => {
                  feedbackOriginRef.current = event.currentTarget;
                  setLeaveTarget(ledger);
                }}
              >
                {text.donate.leavePool}
              </Button>
            ) : (
              <span className="text-xs text-[var(--muted)]">—</span>
            ),
          ],
        };
      }),
    [copy, focusedDomainId, focusedDonationId, items, language, leaveMutation.isPending, text.donate.leavePool, zh]
  );

  const meUnavailable = donateMe.isLoading || donateMe.isError || !account;

  return (
    <div className="admin-table-page grid min-w-0 content-start gap-4">
      <PageHeader
        title={copy.pageTitle}
        hint={copy.pageHint}
        actions={
          <div className="flex flex-wrap items-center gap-2">
            <InfoTip wide text={copy.rulesTip} label={copy.rulesAriaLabel} />
            <button
              type="button"
              className="donate-guide-trigger"
              onClick={() => setGuideOpen(true)}
            >
              <Gift size={14} aria-hidden="true" />
              {text.donate.prizeGuide}
            </button>
          </div>
        }
      />

      {/* 账号成长概览 + 违规状态 + 统一奖池抽奖区 */}
      <Panel className="grid min-w-0 gap-3.5">
        <div className="donate-growth-header">
          <div className="donate-growth-header-main">
            <h2>{copy.growthHeading}</h2>
          </div>
        </div>

        <div className="donate-summary-grid" aria-label={copy.growthHeading}>
          <div className="donate-stat-card" data-donate-kpi="level">
            <span className="donate-stat-label">{copy.kpiLevel}</span>
            <div className="donate-stat-value-row">
              <strong className="donate-stat-value">{meUnavailable ? '—' : account.stage}</strong>
              {!meUnavailable ? (
                <span className="donate-stat-factor">×{account.factor_bps / 10000}</span>
              ) : null}
            </div>
            <span className="donate-stat-sub">
              {meUnavailable
                ? '—'
                : daysToNext != null && nextLevel
                  ? copy.kpiDaysToNext(nextLevel.name, daysToNext)
                  : copy.kpiMaxTier}
            </span>
          </div>

          <div className="donate-stat-card" data-donate-kpi="growth-days">
            <span className="donate-stat-label">{copy.kpiGrowthDays}</span>
            <div className="donate-stat-value-row">
              <strong className="donate-stat-value">
                {meUnavailable ? (
                  '—'
                ) : (
                  <>
                    {account.growth_days}
                    <span className="donate-stat-unit">{copy.kpiDayUnit}</span>
                  </>
                )}
              </strong>
              {!meUnavailable ? (
                <span className={`status-pill ${account.growing ? 'status-ok' : ''}`}>
                  {account.growing ? copy.kpiAccruing : copy.kpiIdle}
                </span>
              ) : null}
            </div>
            <span className="donate-stat-sub">
              {meUnavailable
                ? '—'
                : account.bonus_days > 0
                  ? copy.kpiBonusDays(account.bonus_days)
                  : copy.kpiDailyRule}
            </span>
          </div>

          <div className="donate-stat-card" data-donate-kpi="violations">
            <span className="donate-stat-label">{copy.kpiViolations}</span>
            <div className="donate-stat-value-row">
              <strong className="donate-stat-value">
                {meUnavailable || !me ? '—' : `${me.donate_exit_count}/${me.exit_limit}`}
              </strong>
              {!meUnavailable && me ? (
                <span
                  className={`status-pill ${
                    me.donate_blocked
                      ? 'status-bad'
                      : me.donate_exit_count > 0
                        ? 'status-warn'
                        : 'status-ok'
                  }`}
                >
                  {me.donate_blocked
                    ? copy.kpiBlocked
                    : me.donate_exit_count > 0
                      ? copy.kpiHasViolations
                      : copy.kpiClear}
                </span>
              ) : null}
            </div>
            <span className="donate-stat-sub">
              {meUnavailable || !me
                ? '—'
                : me.donate_blocked
                  ? copy.kpiBlockedSub
                  : copy.kpiAllowedSub(me.exit_limit)}
            </span>
          </div>

          <div
            className={`donate-stat-card ${!meUnavailable && account.draws_available > 0 ? 'is-highlight' : ''}`}
            data-donate-kpi="draws"
          >
            <span className="donate-stat-label">{copy.kpiDraws}</span>
            <div className="donate-stat-value-row">
              <strong className="donate-stat-value">
                {meUnavailable ? '—' : account.draws_available}
              </strong>
              {!meUnavailable ? (
                <span className="donate-stat-unit">{copy.kpiDrawUnit}</span>
              ) : null}
            </div>
            <span className="donate-stat-sub">{copy.kpiDrawsSub}</span>
          </div>
        </div>

        {donateMe.isError ? (
          <EmptyState
            variant="quiet"
            tone="error"
            label={copy.meLoadError}
            action={
              <Button size="sm" variant="secondary" onClick={() => void donateMe.refetch()}>
                {text.common.retry}
              </Button>
            }
          />
        ) : me ? (
          <>
            {me.dns?.mx ? (
              <div className="donate-mx-strip">
                <div className="donate-mx-info">
                  <span className="donate-mx-badge">{copy.mxBadge}</span>
                  <span className="donate-mx-record">
                    <code>@</code> / <code>*</code> · MX {me.dns.mx.priority}{' '}
                    <code>{me.dns.mx.value}</code>
                  </span>
                </div>
                <Button
                  type="button"
                  variant="ghost"
                  size="sm"
                  className="donate-mx-copy-btn"
                  leadingIcon={
                    copiedMx ? (
                      <Check size={13} aria-hidden="true" />
                    ) : (
                      <Copy size={13} aria-hidden="true" />
                    )
                  }
                  onClick={() => void handleCopyMx()}
                >
                  {copiedMx ? copy.copied : copy.copyTarget}
                </Button>
              </div>
            ) : null}

            {me.violations.length > 0 ? (
              <div className="donate-violations-box" role="status">
                <div className="donate-violations-head">
                  <AlertTriangle size={14} aria-hidden="true" />
                  <span>{copy.violationsTitle}</span>
                </div>
                <ul className="donate-violations-list">
                  {me.violations.map((v) => (
                    <li key={v.id} className="donate-violation-item">
                      <span className="donate-violation-id">#{v.ledger_id}</span>
                      <span className="donate-violation-reason">
                        {v.reason === 'exited_mx' ? copy.violationMx : copy.violationEarly}
                      </span>
                      <span className="donate-violation-exp">
                        {copy.expiresAt} {formatDateTime(v.expires_at, language)}
                      </span>
                    </li>
                  ))}
                </ul>
              </div>
            ) : null}

            {!prizes.length ? (
              <div className="donate-empty-notice">{copy.prizeNotConfigured}</div>
            ) : account ? (
              <div className="donate-stage-area">
                <div className="donate-stage-slot-wrap">
                  <DonateSlotMachine
                    stage={account.stage}
                    label={`${account.stage} · ×${account.factor_bps / 10000}`}
                    growthDays={account.growth_days}
                    promoteAfterDays={nextLevel?.days}
                    prizes={prizes}
                    draws={account.draws_available}
                    pending={drawMutation.isPending}
                    last={
                      drawMutation.data
                        ? { ...drawMutation.data, label: prizeName(drawMutation.data.prize, zh) }
                        : null
                    }
                    onDraw={handleDraw}
                    showPrizePool={false}
                  />
                </div>
                {lastPrizeLabel && me.last_draw ? (
                  <div className="donate-last-draw-pill">
                    <Sparkles size={13} aria-hidden="true" />
                    <span className="donate-last-draw-label">
                      {copy.latestDraw} #{me.last_draw.draw_id}
                    </span>
                    <strong className="donate-last-draw-prize">{lastPrizeLabel}</strong>
                    <span className="donate-last-draw-time">
                      {formatDateTime(me.last_draw.created_at, language)}
                    </span>
                  </div>
                ) : null}
              </div>
            ) : null}
          </>
        ) : null}
      </Panel>

      {/* 定点定位提示条（来自 W06 直达 ?donation_id= 或 ?domain_id=） */}
      {hasFocus ? (
        <div
          role="status"
          data-donation-focus-banner="true"
          className="flex flex-wrap items-center justify-between gap-2 rounded-lg border border-[var(--border)] bg-[var(--soft)] px-3.5 py-2.5 text-xs"
        >
          <span className="font-medium text-[var(--foreground)]">
            {focusedDonationId
              ? copy.focusLedgerNotice(focusedDonationId)
              : copy.focusDomainNotice(focusedDomainId)}
          </span>
          <Button
            type="button"
            size="sm"
            variant="secondary"
            leadingIcon={<X size={13} aria-hidden="true" />}
            onClick={handleClearFocus}
          >
            {copy.clearFocus}
          </Button>
        </div>
      ) : null}

      {/* 本人捐赠记录 T05 数据工作台 */}
      <DataWorkbenchToolbar
        ariaLabel={copy.toolbarAriaLabel}
        scopeNotice={
          urlState.missingSearchKeyword || urlState.queryScopeDegraded
            ? {
                missingSearchKeyword: urlState.missingSearchKeyword,
                queryScopeDegraded: urlState.queryScopeDegraded,
                onConfirmBroadenedScope: urlState.confirmBroadenedScope,
              }
            : undefined
        }
        timeRange={
          <DateTimeRangePicker
            value={urlState.timeRange}
            onChange={(range) => urlState.setTimeRange(range)}
          />
        }
        search={{
          value: urlState.search,
          onSubmit: (keyword) => urlState.setSearch(keyword),
          resetVersion,
          placeholder: copy.searchPlaceholder,
          ariaLabel: copy.searchAriaLabel,
        }}
        filters={
          <>
            <SelectDropdown
              size="sm"
              className={
                urlState.filters.status !== 'all'
                  ? 'console-toolbar-select is-active'
                  : 'console-toolbar-select'
              }
              value={urlState.filters.status}
              ariaLabel={copy.statusFilterAria}
              onChange={(next) => urlState.setFilter('status', next as StatusFilter)}
              options={[...copy.statusOptions]}
            />
            <SelectDropdown
              size="sm"
              className={
                urlState.filters.event !== 'all'
                  ? 'console-toolbar-select is-active'
                  : 'console-toolbar-select'
              }
              value={urlState.filters.event}
              ariaLabel={copy.eventFilterAria}
              onChange={(next) => urlState.setFilter('event', next as EventFilter)}
              options={[...copy.eventOptions]}
            />
          </>
        }
        hasActiveFilters={hasActiveFilters}
        onReset={handleResetAll}
        primaryAction={
          <Button
            type="button"
            variant="primary"
            size="sm"
            trailingIcon={<ArrowRight size={14} aria-hidden="true" />}
            onClick={goToMyDomains}
          >
            {copy.goToDomains}
          </Button>
        }
        stats={statsItems}
        statsAriaLabel={copy.statsAria}
        statsUnavailable={statsUnavailable}
        refreshing={donations.isFetching && !donations.isLoading}
        sortControl={
          <div className="inline-flex items-center gap-1">
            <SelectDropdown
              size="sm"
              align="end"
              value={sortKey}
              ariaLabel={copy.sortAria}
              onChange={(next) => urlState.setSort(next, urlState.direction, { resetPage: true })}
              options={[...copy.sortOptions]}
            />
            <Button
              type="button"
              size="sm"
              variant="ghost"
              aria-label={
                urlState.direction === 'asc' ? copy.sortDirectionAsc : copy.sortDirectionDesc
              }
              title={urlState.direction === 'asc' ? copy.sortDirectionAsc : copy.sortDirectionDesc}
              onClick={() =>
                urlState.setSort(sortKey, urlState.direction === 'asc' ? 'desc' : 'asc', {
                  resetPage: true,
                })
              }
            >
              {urlState.direction === 'asc' ? (
                <ArrowUp size={13} aria-hidden="true" />
              ) : (
                <ArrowDown size={13} aria-hidden="true" />
              )}
            </Button>
          </div>
        }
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
            resetLabel={workbenchCopy.resetDefaultView}
          />
        }
        onRefresh={() => {
          void donations.refetch();
          void donateMe.refetch();
        }}
        refreshDisabled={donations.isFetching}
      />

      <section className="domain-table-card">
        {donations.isError ? (
          <EmptyState
            tone="error"
            label={copy.loadError}
            action={
              <Button size="sm" variant="secondary" onClick={() => void donations.refetch()}>
                {text.common.retry}
              </Button>
            }
          />
        ) : (
          <DataTable
            ariaLabel={copy.tableAria}
            columns={columns}
            hiddenColumnKeys={viewPrefs.hiddenColumnKeys}
            onHiddenColumnKeysChange={viewPrefs.setHiddenColumnKeys}
            columnOrder={viewPrefs.columnOrder}
            columnWidths={viewPrefs.columnWidths}
            density={viewPrefs.density}
            sortState={sortState}
            onSortChange={handleTableSortChange}
            loading={donations.isLoading}
            loadingLabel={text.common.loading}
            rows={rows}
            emptyIcon={
              hasActiveFilters ? (
                <SearchX size={18} strokeWidth={1.65} />
              ) : (
                <Globe2 size={18} strokeWidth={1.65} />
              )
            }
            emptyLabel={
              hasFocus
                ? copy.emptyFocusTitle
                : hasActiveFilters
                  ? copy.emptyFilteredTitle
                  : copy.emptyTitle
            }
            emptyDescription={
              hasFocus
                ? copy.emptyFocusDescription
                : hasActiveFilters
                  ? copy.emptyFilteredDescription
                  : copy.emptyDescription
            }
            emptyAction={
              hasFocus ? (
                <Button type="button" size="sm" variant="secondary" onClick={handleClearFocus}>
                  {copy.clearFocus}
                </Button>
              ) : hasActiveFilters ? (
                <Button type="button" size="sm" variant="secondary" onClick={handleResetAll}>
                  {text.common.reset}
                </Button>
              ) : (
                <Button
                  type="button"
                  size="sm"
                  variant="primary"
                  trailingIcon={<ArrowRight size={14} aria-hidden="true" />}
                  onClick={goToMyDomains}
                >
                  {copy.goToDomains}
                </Button>
              )
            }
          />
        )}
      </section>

      <div className="domain-table-pager">
        <PaginationControls
          page={urlState.page}
          totalPages={totalPages}
          totalItems={donations.isError || donations.isLoading ? undefined : totalItems}
          rowsPerPage={urlState.pageSize}
          rowsPerPageOptions={STANDARD_PAGE_SIZE_OPTIONS}
          rowsPerPageLabel={text.common.rowsPerPage}
          disabled={donations.isError || donations.isLoading}
          onPageChange={(nextPage) => urlState.setPage(nextPage)}
          onRowsPerPageChange={(nextSize) => urlState.setPageSize(nextSize)}
        />
      </div>

      <DonatePrizeGuideDialog
        open={guideOpen}
        machine={machine}
        onClose={() => setGuideOpen(false)}
      />

      <ConfirmModal
        open={leaveTarget != null}
        title={
          leaveTarget
            ? `${text.donate.leaveConfirmTitle} #${leaveTarget.id}`
            : text.donate.leaveConfirmTitle
        }
        description={withdrawalDescription(leaveTarget ?? undefined, leaveTarget?.domain ?? '', zh)}
        confirmText={text.donate.leavePool}
        cancelText={text.common.cancel}
        danger
        confirmLoading={leaveMutation.isPending}
        onConfirm={() => {
          if (!leaveTarget?.domain_id || leaveMutation.isPending) return;
          leaveMutation.mutate({ domainId: leaveTarget.domain_id, ledgerId: leaveTarget.id });
        }}
        onCancel={() => setLeaveTarget(null)}
      />
    </div>
  );
}
