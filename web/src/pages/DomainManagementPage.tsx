import { useMemo, useRef, useState } from 'react';
import { useMutation, useQuery, useQueryClient } from '@tanstack/react-query';
import { AlertTriangle, Clock3, Gift, Globe2, Loader2, Plus, RefreshCw, Sprout, Trash2, X } from 'lucide-react';
import { toast } from 'sonner';
import type { Domain, User, UserOnboardingStatus } from '../api';
import { api, patchJSON, postJSON } from '../api';
import type { DomainCheckResult } from '../types';
import { useText } from '../locales';
import type { Language } from '../store';
import { useAppStore } from '../store';
import { notifySuccess, runDeleteEffect } from '../lib/feedback';
import { queryKeys } from '../lib/queryKeys';
import { boolBadge, domainModeLabel, formatDomainExpiry } from '../lib/display';
import { ConfirmModal, DataTable, DataTableToolbar, DataTableViewOptions, EmptyState, IconButton, InfoTip, PaginationControls, SegmentedTabs } from '../components/shared';
import type { DataTableColumn, DataTableSortState } from '../components/shared';
import { donateDomain, drawDonateReward, fetchDonateMe, leavePoolDomain } from '../features/donate/api';
import { DonatePrizeGuideDialog } from '../features/donate/DonatePrizeGuideDialog';
import { DonateSlotMachine } from '../features/donate/DonateSlotMachine';
import type { DonateDrawResult } from '../features/donate/types';
import { parseMachineJSON } from '../features/donate/types';
import { AddDomainDialog } from './AddDomainDialog';
import { formatRelativeTime, invalidateDomainQueries, isCheckReady, localizedCheckMessage, pendingDeleteAt } from './domainPageUtils';
import type { InstallStatus } from '../api';
import '../styles/admin.css';
import '../styles/domains.css';
import '../features/donate/donate.css';

const DOMAIN_PAGE_SIZE_OPTIONS = [10, 20, 50];
const DONATE_PAGE_SIZE_OPTIONS = [8, 16, 24];

export function DomainManagementPage({ user }: { user: User }) {
  const queryClient = useQueryClient();
  const text = useText();
  const language = useAppStore((state) => state.language);
  const setPage = useAppStore((state) => state.setPage);
  const [addOpen, setAddOpen] = useState(false);
  const [confirmDeleteId, setConfirmDeleteId] = useState<number | null>(null);
  const [managedHiddenColumns, setManagedHiddenColumns] = useState<string[]>([]);
  const [waitingHiddenColumns, setWaitingHiddenColumns] = useState<string[]>([]);
  const [inactiveHiddenColumns, setInactiveHiddenColumns] = useState<string[]>([]);
  const [managedSortState, setManagedSortState] = useState<DataTableSortState | null>(null);
  const [waitingSortState, setWaitingSortState] = useState<DataTableSortState | null>(null);
  const [inactiveSortState, setInactiveSortState] = useState<DataTableSortState | null>(null);
  const [managedPage, setManagedPage] = useState(1);
  const [managedPageSize, setManagedPageSize] = useState(10);
  const [waitingPage, setWaitingPage] = useState(1);
  const [waitingPageSize, setWaitingPageSize] = useState(10);
  const [inactivePage, setInactivePage] = useState(1);
  const [inactivePageSize, setInactivePageSize] = useState(10);
  const [donatePage, setDonatePage] = useState(1);
  const [donatePageSize, setDonatePageSize] = useState(8);
  const [pendingModeDomainIds, setPendingModeDomainIds] = useState<number[]>([]);
  const [pendingPoolId, setPendingPoolId] = useState<number | null>(null);
  const [donateTarget, setDonateTarget] = useState<Domain | null>(null);
  const [leaveTarget, setLeaveTarget] = useState<Domain | null>(null);
  const [prizeGuideOpen, setPrizeGuideOpen] = useState(false);
  const [lastDraw, setLastDraw] = useState<Record<number, DonateDrawResult>>({});
  const feedbackOriginRef = useRef<HTMLElement | null>(null);
  const domains = useQuery({ queryKey: queryKeys.domains.all, queryFn: () => api<Domain[]>('/api/domains'), retry: false, staleTime: 30_000 });
  const donateMe = useQuery({ queryKey: queryKeys.donate.me, queryFn: fetchDonateMe, retry: false, staleTime: 30_000 });
  // UX-10：本地化 MX 检查提示需要 expected_mx（填进模板 [[mx]]）。
  const installStatus = useQuery({
    queryKey: ['install-status'],
    queryFn: () => api<InstallStatus>('/api/install/status'),
    retry: false,
    staleTime: 60_000
  });
  const mxTarget = (installStatus.data?.config?.expected_mx || 'mail.example.com').replace(/\.$/, '');
  const onboarding = useQuery({
    queryKey: ['user-onboarding', user.id],
    queryFn: () => api<UserOnboardingStatus>('/api/user/onboarding'),
    enabled: true,
    retry: false,
    staleTime: 30_000
  });
  const addDomainInitialMode: Domain['mode'] = onboarding.data?.required && onboarding.data.next_step === 'domain'
    ? 'public'
    : 'private';
  const managedDomains = (domains.data || []).filter(isReadyDomain);
  const waitingDomains = (domains.data || []).filter((domain) => isWaitingDomain(domain) && canDeleteWaitingDomain(domain, user));
  const inactiveDomains = (domains.data || []).filter((domain) => !domain.active && domain.owner_id === user.id);
  const managedColumns = useMemo<DataTableColumn[]>(() => [
    { key: 'domain', header: text.domains.domain, viewLabel: text.domains.domain, sortLabel: text.domains.domain, minWidth: '14rem', hideable: false, sortable: true, mobileTitle: true },
    { key: 'effective', header: text.domains.effective, viewLabel: text.domains.effective, align: 'center', width: '8rem', mobileBadge: true },
    { key: 'mode', header: text.domains.mode, viewLabel: text.domains.mode, align: 'center', width: '10rem', mobilePriority: 1 },
    { key: 'pool', header: text.donate.pool, viewLabel: text.donate.pool, align: 'center', width: '11rem', mobilePriority: 2 },
    { key: 'expiry', header: text.domains.expiry, viewLabel: text.domains.expiry, sortLabel: text.domains.expiry, width: '8rem', sortable: true, mobilePriority: 3 },
    { key: 'mail', header: text.domains.mail, viewLabel: text.domains.mail, sortLabel: text.domains.mail, align: 'right', width: '6rem', sortable: true, mobilePriority: 4 },
  ], [text]);
  const waitingColumns = useMemo<DataTableColumn[]>(() => [
    { key: 'domain', header: text.domains.domain, viewLabel: text.domains.domain, sortLabel: text.domains.domain, minWidth: '14rem', hideable: false, sortable: true, mobileTitle: true },
    { key: 'status', header: text.domains.status, viewLabel: text.domains.status, sortLabel: text.domains.status, align: 'center', width: '12rem', sortable: true, mobileBadge: true },
    { key: 'mode', header: text.domains.mode, viewLabel: text.domains.mode, width: '8rem', mobileSubtitle: true },
    { key: 'autoDelete', header: text.domains.autoDelete, viewLabel: text.domains.autoDelete, sortLabel: text.domains.autoDelete, minWidth: '12rem', sortable: true, mobilePriority: 1 },
    { key: 'actions', role: 'actions', header: text.domains.actions, viewLabel: text.domains.actions, align: 'right', minWidth: '13rem', hideable: false },
  ], [text]);
  const inactiveColumns = useMemo<DataTableColumn[]>(() => [
    { key: 'domain', header: text.domains.domain, viewLabel: text.domains.domain, sortLabel: text.domains.domain, minWidth: '14rem', hideable: false, sortable: true, mobileTitle: true },
    { key: 'status', header: text.domains.status, viewLabel: text.domains.status, align: 'center', width: '8rem', mobileBadge: true },
    { key: 'mode', header: text.domains.mode, viewLabel: text.domains.mode, width: '8rem', mobileSubtitle: true },
    { key: 'expiry', header: text.domains.expiry, viewLabel: text.domains.expiry, sortLabel: text.domains.expiry, width: '8rem', sortable: true, mobilePriority: 1 },
    { key: 'actions', role: 'actions', header: text.domains.actions, viewLabel: text.domains.actions, align: 'right', width: '9rem', hideable: false },
  ], [text]);
  const sortedManagedDomains = useMemo(
    () => sortDomains(managedDomains, managedSortState, {
      domain: (domain) => domain.domain,
      expiry: (domain) => dateValue(domain.domain_expires_at),
      mail: (domain) => domain.message_count ?? 0,
    }),
    [managedDomains, managedSortState]
  );
  const sortedWaitingDomains = useMemo(
    () => sortDomains(waitingDomains, waitingSortState, {
      domain: (domain) => domain.domain,
      status: (domain) => waitingStatusRank(domain),
      autoDelete: (domain) => dateValue(pendingDeleteAt(domain)),
    }),
    [waitingDomains, waitingSortState]
  );
  const sortedInactiveDomains = useMemo(
    () => sortDomains(inactiveDomains, inactiveSortState, {
      domain: (domain) => domain.domain,
      expiry: (domain) => dateValue(domain.domain_expires_at),
    }),
    [inactiveDomains, inactiveSortState]
  );

  // 客户端分页切片：数据量增长时稳定受控，不撑爆页面高度
  const managedTotalPages = Math.max(1, Math.ceil(sortedManagedDomains.length / managedPageSize));
  const safeManagedPage = Math.min(managedPage, managedTotalPages);
  const pagedManagedDomains = useMemo(
    () => sortedManagedDomains.slice((safeManagedPage - 1) * managedPageSize, safeManagedPage * managedPageSize),
    [sortedManagedDomains, safeManagedPage, managedPageSize]
  );

  const waitingTotalPages = Math.max(1, Math.ceil(sortedWaitingDomains.length / waitingPageSize));
  const safeWaitingPage = Math.min(waitingPage, waitingTotalPages);
  const pagedWaitingDomains = useMemo(
    () => sortedWaitingDomains.slice((safeWaitingPage - 1) * waitingPageSize, safeWaitingPage * waitingPageSize),
    [sortedWaitingDomains, safeWaitingPage, waitingPageSize]
  );

  const inactiveTotalPages = Math.max(1, Math.ceil(sortedInactiveDomains.length / inactivePageSize));
  const safeInactivePage = Math.min(inactivePage, inactiveTotalPages);
  const pagedInactiveDomains = useMemo(
    () => sortedInactiveDomains.slice((safeInactivePage - 1) * inactivePageSize, safeInactivePage * inactivePageSize),
    [sortedInactiveDomains, safeInactivePage, inactivePageSize]
  );

  const donateLedgers = useMemo(() => donateMe.data?.ledgers || [], [donateMe.data?.ledgers]);
  const donateTotalPages = Math.max(1, Math.ceil(donateLedgers.length / donatePageSize));
  const safeDonatePage = Math.min(donatePage, donateTotalPages);
  const pagedDonateLedgers = useMemo(
    () => donateLedgers.slice((safeDonatePage - 1) * donatePageSize, safeDonatePage * donatePageSize),
    [donateLedgers, safeDonatePage, donatePageSize]
  );
  const totalAvailableDraws = useMemo(
    () => donateLedgers.reduce((sum, item) => sum + Math.max(0, item.draws_available || 0), 0),
    [donateLedgers]
  );

  const refreshAllDomains = useMutation({
    mutationFn: async () => {
      const targets = managedDomains.map((domain) => domain.domain);
      const results: PromiseSettledResult<DomainCheckResult>[] = [];
      const batchSize = 5;
      for (let i = 0; i < targets.length; i += batchSize) {
        const batch = targets.slice(i, i + batchSize);
        const batchResults = await Promise.allSettled(
          batch.map((domain) => postJSON<DomainCheckResult>('/api/domains/check-mx', { domain }))
        );
        results.push(...batchResults);
      }
      const rejected = results.filter((result) => result.status === 'rejected').length;
      const failed = results.filter((result) => result.status === 'rejected' || (result.status === 'fulfilled' && !isCheckReady(result.value))).length;
      if (targets.length > 0 && rejected === targets.length) {
        const firstFailure = results.find((result) => result.status === 'rejected');
        if (firstFailure?.status === 'rejected' && firstFailure.reason instanceof Error) {
          throw firstFailure.reason;
        }
        throw new Error(text.domains.refreshFailed);
      }
      return { total: targets.length, failed, success: targets.length - failed };
    },
    onSuccess: ({ total, failed, success }) => {
      invalidateDomainQueries(queryClient);
      if (total === 0) {
        notifySuccess(text.domains.refreshNone, { origin: feedbackOriginRef.current });
      } else if (failed > 0) {
        toast.error(text.domains.refreshPartial.replace('{success}', String(success)).replace('{total}', String(total)));
      } else {
        notifySuccess(text.domains.refreshAllDone.replace('{total}', String(total)), { origin: feedbackOriginRef.current });
      }
      feedbackOriginRef.current = null;
    },
    onError: (error) => {
      feedbackOriginRef.current = null;
      toast.error(error.message);
    }
  });
  const updateDomain = useMutation({
    mutationFn: ({ id, mode }: { id: number; mode: Domain['mode'] }) => patchJSON(`/api/domains/${id}`, { mode }),
    onSuccess: () => {
      invalidateDomainQueries(queryClient);
      notifySuccess(text.domains.domainUpdated, { origin: feedbackOriginRef.current });
      feedbackOriginRef.current = null;
    },
    onError: (error) => {
      feedbackOriginRef.current = null;
      toast.error(error.message);
    }
  });
  const updateDomainMode = async (domain: Domain, mode: Domain['mode'], origin: HTMLElement | null) => {
    if (pendingModeDomainIds.includes(domain.id)) return;
    if (domain.pool_membership === 'in' && mode === 'private') {
      toast.error(text.donate.leaveBeforePrivate);
      return;
    }
    feedbackOriginRef.current = origin;
    setPendingModeDomainIds((current) => current.includes(domain.id) ? current : [...current, domain.id]);
    try {
      await updateDomain.mutateAsync({ id: domain.id, mode });
    } catch {
      // Mutation handlers own feedback.
    } finally {
      setPendingModeDomainIds((current) => current.filter((id) => id !== domain.id));
    }
  };
  const donateMutation = useMutation({
    mutationFn: (id: number) => donateDomain(id),
    onSuccess: () => {
      invalidateDomainQueries(queryClient);
      notifySuccess(text.donate.donated, { origin: feedbackOriginRef.current });
      setDonateTarget(null);
      feedbackOriginRef.current = null;
    },
    onError: (error) => {
      feedbackOriginRef.current = null;
      toast.error(error instanceof Error ? error.message : String(error));
    }
  });
  const leaveMutation = useMutation({
    mutationFn: (id: number) => leavePoolDomain(id),
    onSuccess: () => {
      invalidateDomainQueries(queryClient);
      notifySuccess(text.donate.left, { origin: feedbackOriginRef.current });
      setLeaveTarget(null);
      feedbackOriginRef.current = null;
    },
    onError: (error) => {
      feedbackOriginRef.current = null;
      toast.error(error instanceof Error ? error.message : String(error));
    }
  });
  const drawMutation = useMutation({
    mutationFn: (ledgerId: number) => drawDonateReward(ledgerId),
    onSuccess: (result, ledgerId) => {
      setLastDraw((current) => ({ ...current, [ledgerId]: result }));
      queryClient.invalidateQueries({ queryKey: queryKeys.donate.me });
      notifySuccess(text.donate.drawOk.replace('{label}', result.label || result.prize_kind));
    },
    onError: (error) => toast.error(error instanceof Error ? error.message : String(error))
  });
  const donateBlocked = Boolean(donateMe.data?.donate_blocked);
  const machine = parseMachineJSON(donateMe.data?.machine_json || '');
  const checkWaitingMX = useMutation({
    mutationFn: (domain: string) => postJSON<DomainCheckResult>('/api/domains/check-mx', { domain }),
    onSuccess: (result) => {
      invalidateDomainQueries(queryClient);
      const message = localizedCheckMessage(result, mxTarget);
      if (isCheckReady(result)) {
        notifySuccess(message, { origin: feedbackOriginRef.current });
      } else {
        toast.error(message);
      }
      feedbackOriginRef.current = null;
    },
    onError: (error) => {
      feedbackOriginRef.current = null;
      toast.error(error.message);
    }
  });
  const deleteWaitingDomain = useMutation({
    mutationFn: (domain: Domain) => api(`/api/domains/${domain.id}`, { method: 'DELETE' }),
    onError: (error) => {
      toast.error(error.message);
    }
  });
  const reactivateDomain = useMutation({
    mutationFn: (domain: Domain) => patchJSON(`/api/domains/${domain.id}`, { active: true }),
    onSuccess: () => {
      invalidateDomainQueries(queryClient);
      queryClient.invalidateQueries({ queryKey: queryKeys.admin.stats });
      queryClient.invalidateQueries({ queryKey: queryKeys.admin.domainHealthRoot });
      notifySuccess(text.domains.reactivated, { origin: feedbackOriginRef.current });
      feedbackOriginRef.current = null;
    },
    onError: (error) => {
      feedbackOriginRef.current = null;
      toast.error(error.message);
    }
  });
  return (
    <>
      <div className="admin-table-page domain-management-page">
        <div className="admin-table-page-header">
          <div className="admin-table-page-title">
            <h1>{text.domains.manageTitle}</h1>
          </div>
          <div className="admin-table-page-actions domain-management-actions">
            {user.role === 'admin' ? (
              <button className="btn-secondary" type="button" onClick={() => setPage('dns-providers')}>
                {text.domains.openDnsProviders}
              </button>
            ) : null}
            <button className="btn-primary" data-onboarding-target="add-domain" onClick={() => setAddOpen(true)}>
              <Plus size={16} />
              {text.domains.addButton}
            </button>
            <IconButton title={text.domains.refreshAll} onClick={(event) => {
              feedbackOriginRef.current = event.currentTarget;
              refreshAllDomains.mutate();
            }} disabled={refreshAllDomains.isPending || !managedDomains.length} className={refreshAllDomains.isPending ? 'is-pending' : ''}>
              <RefreshCw size={16} />
            </IconButton>
          </div>
        </div>

        <section className="panel admin-table-panel">
          <DataTableToolbar
            className="table-open-toolbar"
            viewOptions={(
              <DataTableViewOptions
                columns={managedColumns}
                hiddenColumnKeys={managedHiddenColumns}
                onHiddenColumnKeysChange={setManagedHiddenColumns}
                label={text.common.view}
                menuLabel={text.common.toggleColumns}
                resetLabel={text.common.reset}
              />
            )}
          >
            <div className="admin-table-toolbar-copy domain-section-copy">
              <h2>{text.domains.manageTitle}</h2>
              <span className="domain-section-count">{managedDomains.length} {text.domains.domain}</span>
            </div>
          </DataTableToolbar>
        {domains.isLoading ? (
          <EmptyState
            label={text.domains.domainListLoading}
            tone="neutral"
            icon={<Loader2 size={18} className="animate-spin" />}
          />
        ) : domains.isError ? (
          <EmptyState label={text.domains.domainsError} tone="error" />
        ) : (
          <>
          <DataTable
            ariaLabel={text.domains.manageTitle}
            columns={managedColumns}
            hiddenColumnKeys={managedHiddenColumns}
            onHiddenColumnKeysChange={setManagedHiddenColumns}
            sortState={managedSortState}
            onSortChange={(nextSort) => {
              setManagedSortState(nextSort);
              setManagedPage(1);
            }}
            rows={pagedManagedDomains.map((domain) => {
              const canEdit = domain.owner_id === user.id;
              const modeBusy = pendingModeDomainIds.includes(domain.id);
              const inPool = domain.pool_membership === 'in';
              const poolBusy = pendingPoolId === domain.id;
              return {
                key: domain.id,
                cells: [
                  <span className="domain-name-cell font-medium" style={{ display: 'inline-block', maxWidth: '100%' }}>{domain.domain}</span>,
                  domainHealthBadge(domain, text),
                  <SegmentedTabs
                    variant="solid"
                    size="xs"
                    value={domain.mode === 'public' ? 'public' : 'private'}
                    ariaLabel={text.domains.mode}
                    disabled={!canEdit || modeBusy}
                    busy={modeBusy}
                    items={[
                      { value: 'private', label: text.domains.modePrivate, disabled: inPool },
                      { value: 'public', label: text.domains.modePublic }
                    ]}
                    onValueChange={(nextMode, origin) => {
                      if (domain.mode === nextMode || modeBusy) return;
                      void updateDomainMode(domain, nextMode, origin ?? null);
                    }}
                  />,
                  <SegmentedTabs
                    variant="solid"
                    size="xs"
                    value={inPool ? 'in' : 'out'}
                    ariaLabel={text.donate.pool}
                    disabled={!canEdit || poolBusy}
                    busy={poolBusy}
                    items={[
                      { value: 'out', label: text.donate.keepPrivate },
                      {
                        value: 'in',
                        label: inPool ? text.donate.inPool : text.donate.donateIn,
                        disabled: !inPool && donateBlocked,
                        title: donateBlocked ? text.donate.blockedHint : undefined
                      }
                    ]}
                    onValueChange={(nextPool) => {
                      if (nextPool === 'out') {
                        if (!inPool) return;
                        setLeaveTarget(domain);
                      } else {
                        if (inPool || donateBlocked) return;
                        setDonateTarget(domain);
                      }
                    }}
                  />,
                  formatDomainExpiry(domain.domain_expires_at, language),
                  domain.message_count ?? 0,
                ],
              };
            })}
            emptyLabel={text.domains.noDomains}
            emptyIcon={<Globe2 size={18} strokeWidth={1.65} />}
            emptyDescription={
              language === 'zh-CN'
                ? '点击上方按钮绑定域名并完成 MX 解析后，即可开始收信。'
                : 'Click the button above to add a domain and complete MX verification.'
            }
          />
          <PaginationControls
            page={safeManagedPage}
            totalPages={managedTotalPages}
            totalItems={sortedManagedDomains.length}
            onPageChange={setManagedPage}
            rowsPerPage={managedPageSize}
            rowsPerPageOptions={DOMAIN_PAGE_SIZE_OPTIONS}
            onRowsPerPageChange={(nextSize) => {
              setManagedPageSize(nextSize);
              setManagedPage(1);
            }}
            rowsPerPageLabel={text.common.rowsPerPage}
          />
          </>
        )}
        </section>
      {!domains.isLoading && !domains.isError && waitingDomains.length > 0 && (
        <section className="panel admin-table-panel domain-waiting-panel">
          <DataTableToolbar
            className="table-open-toolbar"
            viewOptions={(
              <DataTableViewOptions
                columns={waitingColumns}
                hiddenColumnKeys={waitingHiddenColumns}
                onHiddenColumnKeysChange={setWaitingHiddenColumns}
                label={text.common.view}
                menuLabel={text.common.toggleColumns}
                resetLabel={text.common.reset}
              />
            )}
          >
            <div className="admin-table-toolbar-copy">
              <h2 className="page-title-with-tip">
                <span>{text.domains.waitingTitle}</span>
                <InfoTip wide text={text.domains.waitingDesc} />
              </h2>
            </div>
          </DataTableToolbar>
          <DataTable
            ariaLabel={text.domains.waitingTitle}
            columns={waitingColumns}
            hiddenColumnKeys={waitingHiddenColumns}
            onHiddenColumnKeysChange={setWaitingHiddenColumns}
            sortState={waitingSortState}
            onSortChange={(nextSort) => {
              setWaitingSortState(nextSort);
              setWaitingPage(1);
            }}
            rows={pagedWaitingDomains.map((domain) => {
              const isConfirming = confirmDeleteId === domain.id;
              const busy = checkWaitingMX.isPending || deleteWaitingDomain.isPending;
              const pendingDelete = pendingDeleteAt(domain);
              const protectedByVerification = Boolean(domain.first_verified_at);
              return {
                key: domain.id,
                cells: [
                  <span className="domain-name-cell font-medium" style={{ display: 'inline-block', maxWidth: '100%' }}>{domain.domain}</span>,
                  <span className={`status-pill domain-status-tooltip-wrap ${domain.mx_verified ? 'status-warn' : 'status-bad'}`}>
                    {domain.mx_verified ? <Clock3 size={13} /> : <X size={13} />}
                    {protectedByVerification ? text.domains.dnsIssue : (domain.mx_verified ? text.domains.randomSubdomainNotReady : text.domains.mxNotReady)}
                    <InfoTip text={domainStatusInfo(domain)} />
                  </span>,
                  domainModeLabel(domain.mode, language),
                  <span>
                    {pendingDelete ? formatAutoDeleteTime(domain, text.domains.aboutToDelete) : text.domains.dnsIssueNeedsAction}
                    {pendingDelete && <InfoTip text={formatDateTime(pendingDelete, language)} />}
                  </span>,
                  <div className="table-actions">
                    <button className="btn-ghost" onClick={(event) => {
                      feedbackOriginRef.current = event.currentTarget;
                      checkWaitingMX.mutate(domain.domain);
                    }} disabled={busy}>
                      {text.domains.recheck}
                    </button>
                    {isConfirming ? (
                      <>
                        <button className="btn-ghost" onClick={() => setConfirmDeleteId(null)} disabled={deleteWaitingDomain.isPending}>
                          {text.common.cancel}
                        </button>
                        <button className="btn-ghost" aria-label={text.domains.deleteConfirm} onClick={async (e) => {
                          const row = (e.currentTarget as HTMLElement).closest('tr, .data-table-mobile-card') as HTMLElement | null;
                          try {
                            await deleteWaitingDomain.mutateAsync(domain);
                            await runDeleteEffect(row);
                            setConfirmDeleteId(null);
                            invalidateDomainQueries(queryClient);
                            queryClient.invalidateQueries({ queryKey: queryKeys.admin.stats });
                            queryClient.invalidateQueries({ queryKey: queryKeys.admin.domainHealthRoot });
                            notifySuccess(text.domains.domainDeleted, { burst: false });
                          } catch {
                            // Error toast is handled by the mutation.
                          }
                        }} disabled={deleteWaitingDomain.isPending}>
                          <Trash2 size={14} />
                          {text.domains.deleteConfirm}
                        </button>
                      </>
                    ) : (
                      <button className="btn-ghost" onClick={() => setConfirmDeleteId(domain.id)} disabled={busy}>
                        <Trash2 size={14} />
                        {text.domains.deleteDomain}
                      </button>
                    )}
                  </div>,
                ],
              };
            })}
          />
          <PaginationControls
            page={safeWaitingPage}
            totalPages={waitingTotalPages}
            totalItems={sortedWaitingDomains.length}
            onPageChange={setWaitingPage}
            rowsPerPage={waitingPageSize}
            rowsPerPageOptions={DOMAIN_PAGE_SIZE_OPTIONS}
            onRowsPerPageChange={(nextSize) => {
              setWaitingPageSize(nextSize);
              setWaitingPage(1);
            }}
            rowsPerPageLabel={text.common.rowsPerPage}
          />
        </section>
      )}
      {!domains.isLoading && !domains.isError && inactiveDomains.length > 0 && (
        <section className="panel admin-table-panel">
          <DataTableToolbar
            className="table-open-toolbar"
            viewOptions={(
              <DataTableViewOptions
                columns={inactiveColumns}
                hiddenColumnKeys={inactiveHiddenColumns}
                onHiddenColumnKeysChange={setInactiveHiddenColumns}
                label={text.common.view}
                menuLabel={text.common.toggleColumns}
                resetLabel={text.common.reset}
              />
            )}
          >
            <div className="admin-table-toolbar-copy">
              <h2 className="page-title-with-tip">
                <span>{text.domains.inactiveTitle}</span>
                <InfoTip wide text={text.domains.inactiveDesc} />
              </h2>
            </div>
          </DataTableToolbar>
          <DataTable
            ariaLabel={text.domains.inactiveTitle}
            columns={inactiveColumns}
            hiddenColumnKeys={inactiveHiddenColumns}
            onHiddenColumnKeysChange={setInactiveHiddenColumns}
            sortState={inactiveSortState}
            onSortChange={(nextSort) => {
              setInactiveSortState(nextSort);
              setInactivePage(1);
            }}
            rows={pagedInactiveDomains.map((domain) => ({
              key: domain.id,
              cells: [
                <span className="domain-name-cell font-medium" style={{ display: 'inline-block', maxWidth: '100%' }}>{domain.domain}</span>,
                <span className="status-pill status-bad">
                  <X size={13} />
                  {text.domains.inactive}
                </span>,
                domainModeLabel(domain.mode, language),
                formatDomainExpiry(domain.domain_expires_at, language),
                <button
                  className="btn-ghost"
                  onClick={(event) => {
                    feedbackOriginRef.current = event.currentTarget;
                    reactivateDomain.mutate(domain);
                  }}
                  disabled={reactivateDomain.isPending}
                >
                  <RefreshCw size={14} />
                  {text.domains.reactivate}
                </button>,
              ],
            }))}
          />
          <PaginationControls
            page={safeInactivePage}
            totalPages={inactiveTotalPages}
            totalItems={sortedInactiveDomains.length}
            onPageChange={setInactivePage}
            rowsPerPage={inactivePageSize}
            rowsPerPageOptions={DOMAIN_PAGE_SIZE_OPTIONS}
            onRowsPerPageChange={(nextSize) => {
              setInactivePageSize(nextSize);
              setInactivePage(1);
            }}
            rowsPerPageLabel={text.common.rowsPerPage}
          />
        </section>
      )}
      <section className="panel admin-table-panel donate-growth-panel">
        <div className="donate-growth-header">
          <div className="donate-growth-header-main">
            <h2>{text.donate.growthTitle}</h2>
            <p className="donate-growth-meta">
              <span>{donateBlocked ? text.donate.blockedHint : text.donate.minStay.replace('{days}', String(donateMe.data?.min_stay_days ?? 7))}</span>
              <span className="donate-meta-sep" aria-hidden="true" />
              <span>
                {text.donate.exitCount
                  .replace('{count}', String(donateMe.data?.donate_exit_count ?? 0))
                  .replace('{limit}', String(donateMe.data?.exit_limit ?? 3))}
              </span>
            </p>
          </div>
          <div className="donate-growth-header-right">
            <button
              type="button"
              className="donate-guide-trigger"
              onClick={() => setPrizeGuideOpen(true)}
            >
              <Gift size={13} aria-hidden="true" />
              <span>{text.donate.prizeGuide}</span>
            </button>
            {donateLedgers.length > 0 ? (
              <div className="donate-growth-summary" aria-label={text.donate.growthTitle}>
                <span className="donate-summary-item">
                  {donateLedgers.length} {text.domains.domain}
                </span>
                <span className="donate-meta-sep" aria-hidden="true" />
                <span className={`donate-summary-item ${totalAvailableDraws > 0 ? 'is-active' : ''}`}>
                  {text.donate.drawsLeft.replace('{count}', String(totalAvailableDraws))}
                </span>
              </div>
            ) : null}
          </div>
        </div>
        {donateLedgers.length === 0 ? (
          <EmptyState
            label={text.donate.growthEmpty}
            icon={<Sprout size={18} strokeWidth={1.65} />}
            compact
          />
        ) : (
          <>
            <div className="donate-growth">
              {pagedDonateLedgers.map((ledger) => {
                const stage = machine[ledger.stage];
                return (
                  <DonateSlotMachine
                    key={ledger.id}
                    stage={ledger.stage}
                    theme={stage?.style?.theme}
                    domain={ledger.domain}
                    label={stage?.style?.label || stageLabel(ledger.stage, text)}
                    growthDays={ledger.growth_days}
                    promoteAfterDays={stage?.promote_after_days}
                    drawEveryDays={stage?.draw_every_days}
                    eligibleFrom={ledger.eligible_from}
                    prizes={stage?.prizes}
                    draws={ledger.draws_available}
                    pending={drawMutation.isPending}
                    last={lastDraw[ledger.id] || null}
                    showPrizePool={false}
                    onDraw={() => drawMutation.mutate(ledger.id)}
                  />
                );
              })}
            </div>
            <PaginationControls
              className="donate-growth-pagination"
              page={safeDonatePage}
              totalPages={donateTotalPages}
              totalItems={donateLedgers.length}
              onPageChange={setDonatePage}
              rowsPerPage={donatePageSize}
              rowsPerPageOptions={DONATE_PAGE_SIZE_OPTIONS}
              onRowsPerPageChange={(nextSize) => {
                setDonatePageSize(nextSize);
                setDonatePage(1);
              }}
              rowsPerPageLabel={text.common.rowsPerPage}
            />
          </>
        )}
      </section>
      </div>
      <DonatePrizeGuideDialog
        open={prizeGuideOpen}
        machine={machine}
        minStayDays={donateMe.data?.min_stay_days ?? 7}
        onClose={() => setPrizeGuideOpen(false)}
      />
      <AddDomainDialog open={addOpen} initialMode={addDomainInitialMode} onClose={() => setAddOpen(false)} />
      <ConfirmModal
        open={donateTarget != null}
        title={text.donate.donateConfirmTitle}
        description={text.donate.donateConfirmDesc}
        confirmText={text.donate.donateIn}
        cancelText={text.common.cancel}
        confirmLoading={donateMutation.isPending}
        onConfirm={() => {
          if (!donateTarget) return;
          setPendingPoolId(donateTarget.id);
          donateMutation.mutate(donateTarget.id, {
            onSettled: () => setPendingPoolId(null)
          });
        }}
        onCancel={() => setDonateTarget(null)}
      />
      <ConfirmModal
        open={leaveTarget != null}
        title={text.donate.leaveConfirmTitle}
        description={text.donate.leaveConfirmDesc}
        confirmText={text.donate.leavePool}
        cancelText={text.common.cancel}
        danger
        confirmLoading={leaveMutation.isPending}
        onConfirm={() => {
          if (!leaveTarget) return;
          setPendingPoolId(leaveTarget.id);
          leaveMutation.mutate(leaveTarget.id, {
            onSettled: () => setPendingPoolId(null)
          });
        }}
        onCancel={() => setLeaveTarget(null)}
      />
    </>
  );
}

function stageLabel(stage: string, text: ReturnType<typeof useText>) {
  if (stage === 'middle') return text.donate.stageMiddle;
  if (stage === 'senior') return text.donate.stageSenior;
  return text.donate.stageJunior;
}

function isReadyDomain(domain: Domain) {
  return domain.active && (domain.mx_verified || domain.wildcard_enabled);
}

function isWaitingDomain(domain: Domain) {
  return domain.active && ((!domain.mx_verified && !domain.wildcard_enabled) || (Boolean(domain.wildcard_requested) && !domain.wildcard_enabled));
}

function canDeleteWaitingDomain(domain: Domain, user: User) {
  return domain.owner_id === user.id;
}

function formatAutoDeleteTime(domain: Domain, pastLabel: string) {
  return formatRelativeTime(pendingDeleteAt(domain), pastLabel);
}

function sortDomains(
  domains: Domain[],
  sortState: DataTableSortState | null,
  getters: Record<string, (domain: Domain) => string | number | null | undefined>
) {
  if (!sortState || !getters[sortState.key]) return domains;
  const direction = sortState.direction === 'asc' ? 1 : -1;
  return [...domains].sort((a, b) => {
    const result = compareSortValues(getters[sortState.key](a), getters[sortState.key](b));
    if (result !== 0) return result * direction;
    return compareSortValues(a.domain, b.domain);
  });
}

function compareSortValues(a: string | number | null | undefined, b: string | number | null | undefined) {
  const aMissing = a === null || a === undefined || a === '';
  const bMissing = b === null || b === undefined || b === '';
  if (aMissing && bMissing) return 0;
  if (aMissing) return 1;
  if (bMissing) return -1;
  if (typeof a === 'number' && typeof b === 'number') return a - b;
  return String(a).localeCompare(String(b), 'zh-CN', { numeric: true, sensitivity: 'base' });
}

function dateValue(value?: string | null) {
  if (!value) return null;
  const time = new Date(value).getTime();
  return Number.isNaN(time) ? null : time;
}

function waitingStatusRank(domain: Domain) {
  if (!domain.mx_verified && !domain.wildcard_enabled) return 0;
  if (domain.wildcard_requested && !domain.wildcard_enabled) return 1;
  return 2;
}

function domainHealthBadge(domain: Domain, text: ReturnType<typeof useText>) {
  if (!domain.active || (!domain.mx_verified && !domain.wildcard_enabled)) return boolBadge(false);
  const expiresAt = domain.domain_expires_at ? new Date(domain.domain_expires_at) : null;
  const expiring = expiresAt && expiresAt.getTime() > Date.now() && expiresAt.getTime() < Date.now() + 30 * 24 * 60 * 60 * 1000;
  if (expiring) {
    return (
      <span className="status-pill status-warn domain-status-tooltip-wrap">
        <AlertTriangle size={13} />
        {text.domains.expiring}
        <InfoTip text={domainStatusInfo(domain)} />
      </span>
    );
  }
  return (
    <span className="domain-status-tooltip-wrap">
      {boolBadge(true)}
    </span>
  );
}

function domainStatusInfo(domain: Domain) {
  const parts: string[] = [];
  if (domain.last_mx_check_at) {
    parts.push(`${formatDateTime(domain.last_mx_check_at)}`);
  }
  if (domain.last_check_message) {
    parts.push(domain.last_check_message);
  }
  return parts.join(' · ');
}

function formatDateTime(value?: string, language?: Language) {
  if (!value) return '-';
  const date = new Date(value);
  if (Number.isNaN(date.getTime())) return '-';
  const locale = language === 'en-US' ? 'en-US' : 'zh-CN';
  return date.toLocaleString(locale, { hour12: false, month: '2-digit', day: '2-digit', hour: '2-digit', minute: '2-digit' });
}
