import { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import { useMutation, useQuery, useQueryClient } from '@tanstack/react-query';
import { AlertTriangle, Check, Clock3, Copy, Globe2, Lock, Plus, RefreshCw, Search, ShieldCheck, Trash2, X } from 'lucide-react';
import { toast } from 'sonner';
import type { Domain, User, UserOnboardingStatus } from '../api';
import { api, ApiError, patchJSON, postJSON } from '../api';
import type { DomainCheckResult } from '../types';
import { useText } from '../locales';
import type { Language } from '../store';
import { useAppStore } from '../store';
import { useCopyState } from '../hooks/useCopyState';
import { copy } from '../lib/clipboard';
import { notifySuccess, runDeleteEffect } from '../lib/feedback';
import { queryKeys } from '../lib/queryKeys';
import { navigateViaRouter } from '../lib/routerBridge';
import { boolBadge, domainModeLabel, formatDomainExpiry } from '../lib/display';
import { BulkActionDock, ConfirmModal, DataTable, DataTableToolbar, DataTableViewOptions, EmptyState, IconButton, InfoTip, PaginationControls, SegmentedTabs, SelectDropdown } from '../components/shared';
import type { DataTableColumn, DataTableSortState } from '../components/shared';
import { Button } from '../components/ui';
import { appDonationsRootKey, donateDomain, previewDonation, fetchDonateMe, leavePoolDomain } from '../features/donate/api';
import { useDonateCopy } from '../features/donate/copy';
import { offerDescription, withdrawalDescription, type DonateLedger, type DonationOffer } from '../features/donate/types';
import { AddDomainDialog } from './AddDomainDialog';
import { formatRelativeTime, invalidateDomainQueries, isCheckReady, localizedCheckMessage, pendingDeleteAt } from './domainPageUtils';
import type { InstallStatus } from '../api';
import '../styles/admin.css';
import '../styles/domains.css';
import '../features/donate/donate.css';

const DOMAIN_PAGE_SIZE_OPTIONS = [10, 20, 50];
type DomainModeFilter = 'all' | 'private' | 'public';
type DomainPoolFilter = 'all' | 'in_pool' | 'self_only';

export function DomainManagementPage({ user }: { user: User }) {
  const queryClient = useQueryClient();
  const text = useText();
  const { copy: donateCopy } = useDonateCopy();
  const language = useAppStore((state) => state.language);
  const [addOpen, setAddOpen] = useState(false);
  const [searchTerm, setSearchTerm] = useState('');
  const [modeFilter, setModeFilter] = useState<DomainModeFilter>('all');
  const [poolFilter, setPoolFilter] = useState<DomainPoolFilter>('all');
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
  const [selectedIds, setSelectedIds] = useState<number[]>([]);
  const [pendingModeDomainIds, setPendingModeDomainIds] = useState<number[]>([]);
  const [pendingPoolId, setPendingPoolId] = useState<number | null>(null);
  const [donateTarget, setDonateTarget] = useState<Domain | null>(null);
  const [leaveTarget, setLeaveTarget] = useState<DonateLedger | null>(null);
  const [mxCopied, markMxCopied] = useCopyState();
  const feedbackOriginRef = useRef<HTMLElement | null>(null);
  const domains = useQuery({ queryKey: queryKeys.domains.all, queryFn: ({ signal }) => api<Domain[]>('/api/domains', { signal }), retry: false, staleTime: 30_000 });
  const donateMe = useQuery({ queryKey: queryKeys.donate.me, queryFn: ({ signal }) => fetchDonateMe({ signal }), retry: false, staleTime: 30_000 });
  // UX-10：本地化 MX 检查提示需要 expected_mx（填进模板 [[mx]]）。
  const installStatus = useQuery({
    queryKey: ['install-status'],
    queryFn: ({ signal }) => api<InstallStatus>('/api/install/status', { signal }),
    retry: false,
    staleTime: 60_000
  });
  const mxTarget = (installStatus.data?.config?.expected_mx || 'mail.example.com').replace(/\.$/, '');
  const onboarding = useQuery({
    queryKey: ['user-onboarding', user.id],
    queryFn: ({ signal }) => api<UserOnboardingStatus>('/api/user/onboarding', { signal }),
    enabled: true,
    retry: false,
    staleTime: 30_000
  });
  const addDomainInitialMode: Domain['mode'] = onboarding.data?.required && onboarding.data.next_step === 'domain'
    ? 'public'
    : 'private';
  const managedDomains = useMemo(() => (domains.data || []).filter(isReadyDomain), [domains.data]);
  useEffect(() => {
    if (!domains.data) return;
    const validIds = new Set(managedDomains.map((domain) => domain.id));
    setSelectedIds((current) => {
      const next = current.filter((id) => validIds.has(id));
      return next.length === current.length ? current : next;
    });
  }, [domains.data, managedDomains]);
  const waitingDomains = useMemo(
    () => (domains.data || []).filter((domain) => isWaitingDomain(domain) && canDeleteWaitingDomain(domain, user)),
    [domains.data, user]
  );
  const inactiveDomains = useMemo(
    () => (domains.data || []).filter((domain) => !domain.active && domain.owner_id === user.id),
    [domains.data, user.id]
  );
  const normalizedSearch = searchTerm.trim().toLowerCase();
  const hasActiveFilter = Boolean(normalizedSearch) || modeFilter !== 'all' || poolFilter !== 'all';
  const resetFilters = () => {
    setSearchTerm('');
    setModeFilter('all');
    setPoolFilter('all');
    setManagedPage(1);
  };
  const domainStats = useMemo(() => {
    let publicCount = 0;
    let inPoolCount = 0;
    for (const item of managedDomains) {
      if (item.mode === 'public') publicCount += 1;
      if (item.pool_membership === 'in' || item.pool_membership === 'suspended') inPoolCount += 1;
    }
    return {
      total: managedDomains.length,
      publicCount,
      privateCount: managedDomains.length - publicCount,
      inPoolCount,
    };
  }, [managedDomains]);
  const filteredManagedDomains = useMemo(() => {
    return managedDomains.filter((domain) => {
      if (normalizedSearch && !domain.domain.toLowerCase().includes(normalizedSearch)) return false;
      if (modeFilter !== 'all' && domain.mode !== modeFilter) return false;
      const inPool = domain.pool_membership === 'in' || domain.pool_membership === 'suspended';
      if (poolFilter === 'in_pool' && !inPool) return false;
      if (poolFilter === 'self_only' && inPool) return false;
      return true;
    });
  }, [managedDomains, modeFilter, normalizedSearch, poolFilter]);
  const sortedManagedDomains = useMemo(
    () => sortDomains(filteredManagedDomains, managedSortState, {
      domain: (domain) => domain.domain,
      expiry: (domain) => dateValue(domain.domain_expires_at),
      mail: (domain) => domain.message_count ?? 0,
    }),
    [filteredManagedDomains, managedSortState]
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

  const zh = language === 'zh-CN';
  const selectedIdSet = useMemo(() => new Set(selectedIds), [selectedIds]);
  const visibleManagedIds = useMemo(() => pagedManagedDomains.map((domain) => domain.id), [pagedManagedDomains]);
  const selectedVisibleCount = useMemo(
    () => visibleManagedIds.filter((id) => selectedIdSet.has(id)).length,
    [visibleManagedIds, selectedIdSet]
  );
  const allPageSelected = visibleManagedIds.length > 0 && selectedVisibleCount === visibleManagedIds.length;
  const somePageSelected = selectedVisibleCount > 0 && !allPageSelected;
  const selectedManagedDomains = useMemo(
    () => managedDomains.filter((domain) => selectedIdSet.has(domain.id)),
    [managedDomains, selectedIdSet]
  );
  const eligibleForPublic = useMemo(
    () => selectedManagedDomains.filter((domain) => domain.owner_id === user.id && domain.mode === 'private'),
    [selectedManagedDomains, user.id]
  );
  const eligibleForPrivate = useMemo(
    () => selectedManagedDomains.filter(
      (domain) => domain.owner_id === user.id && domain.mode === 'public' && domain.pool_membership !== 'in' && domain.pool_membership !== 'suspended'
    ),
    [selectedManagedDomains, user.id]
  );
  const skippedInPoolForPrivateCount = useMemo(
    () => selectedManagedDomains.filter(
      (domain) => domain.owner_id === user.id && domain.mode === 'public' && (domain.pool_membership === 'in' || domain.pool_membership === 'suspended')
    ).length,
    [selectedManagedDomains, user.id]
  );

  const toggleSelectDomain = useCallback((id: number) => {
    setSelectedIds((current) => (current.includes(id) ? current.filter((item) => item !== id) : [...current, id]));
  }, []);

  const toggleSelectAllPage = useCallback(() => {
    setSelectedIds((current) => {
      if (allPageSelected) {
        const visibleSet = new Set(visibleManagedIds);
        return current.filter((id) => !visibleSet.has(id));
      }
      return [...new Set([...current, ...visibleManagedIds])];
    });
  }, [allPageSelected, visibleManagedIds]);
  // 一键复制当前站点 MX 目标主机，与 AddDomainDialog 复制语义保持一致
  const handleCopyMx = async () => {
    const ok = await copy(mxTarget, {
      toastMessage: zh ? `已复制 MX 目标：${mxTarget}` : `Copied MX target: ${mxTarget}`,
    });
    if (ok) markMxCopied();
  };
  const preview = useQuery({
    queryKey: ['donation-preview', user.id, donateTarget?.id],
    queryFn: () => {
      if (!donateTarget) throw new Error('No donation target');
      return previewDonation(donateTarget.id);
    },
    enabled: donateTarget !== null,
    retry: false,
    staleTime: 0,
    gcTime: 0,
  });
  const checkDonation = useMutation({
    mutationFn: async (target: Domain) => {
      if (!target.wildcard_requested && !target.wildcard_enabled) {
        await patchJSON(`/api/domains/${target.id}`, { wildcard_enabled: true });
      }
      return postJSON<DomainCheckResult>('/api/domains/check-mx', { domain: target.domain });
    },
    retry: false,
    onSuccess: (_, target) => {
      invalidateDomainQueries(queryClient);
      if (donateTarget?.id === target.id) void preview.refetch();
    },
    onError: (error) => toast.error(error.message),
  });
  const offer = preview.data && preview.data.domain_id === donateTarget?.id &&
    preview.data.domain === donateTarget.domain && !preview.isFetching && !preview.isError
    ? preview.data.offer : undefined;
  const needsMX = preview.error?.message === 'both root and wildcard MX must be verified';
  const previewHint = needsMX
    ? (zh ? '请先核对已有收信服务。两条 MX 均验证通过后才可捐赠。' : 'Check existing mail delivery before verifying both MX records.')
    : preview.error?.message === 'only a registrable two-label domain can be donated'
      ? (zh ? '仅可捐赠直接注册在顶级域下的两段式域名，如 example.com。' : 'Only registrable two-label domains such as example.com can be donated.')
      : preview.error?.message === 'donation rewards are not configured'
        ? (zh ? '站长尚未配置捐赠奖励。' : 'Donation rewards have not been configured.')
        : (zh ? '暂时无法核对捐赠资格，请刷新后再试。' : 'Unable to verify donation eligibility. Refresh and retry.');

  // 批量检测所选域名 MX（分批并发 5 条，避免全量静默重刷）
  const bulkCheckMX = useMutation({
    mutationFn: async (targets: Domain[]) => {
      const domainsToCheck = targets.map((domain) => domain.domain);
      const results: PromiseSettledResult<DomainCheckResult>[] = [];
      const batchSize = 5;
      for (let i = 0; i < domainsToCheck.length; i += batchSize) {
        const batch = domainsToCheck.slice(i, i + batchSize);
        const batchResults = await Promise.allSettled(
          batch.map((domain) => postJSON<DomainCheckResult>('/api/domains/check-mx', { domain }))
        );
        results.push(...batchResults);
      }
      const rejected = results.filter((result) => result.status === 'rejected').length;
      const failed = results.filter((result) => result.status === 'rejected' || (result.status === 'fulfilled' && !isCheckReady(result.value))).length;
      if (domainsToCheck.length > 0 && rejected === domainsToCheck.length) {
        const firstFailure = results.find((result) => result.status === 'rejected');
        if (firstFailure?.status === 'rejected' && firstFailure.reason instanceof Error) {
          throw firstFailure.reason;
        }
        throw new Error(text.domains.refreshFailed);
      }
      return { total: domainsToCheck.length, failed, success: domainsToCheck.length - failed };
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
  // 批量切换所选自有域名的公开/私有模式（设为私有时自动跳过站点池域名）
  const bulkUpdateMode = useMutation({
    mutationFn: async ({
      targets,
      mode,
      skippedInPool,
    }: {
      targets: Domain[];
      mode: 'public' | 'private';
      skippedInPool: number;
    }) => {
      const results = await Promise.allSettled(
        targets.map((domain) => patchJSON(`/api/domains/${domain.id}`, { mode }))
      );
      let succeeded = 0;
      let failed = 0;
      let firstError: Error | null = null;
      for (const result of results) {
        if (result.status === 'fulfilled') {
          succeeded += 1;
        } else {
          failed += 1;
          if (!firstError) {
            firstError = result.reason instanceof Error ? result.reason : new Error(String(result.reason));
          }
        }
      }
      if (succeeded === 0 && failed > 0 && firstError) {
        throw firstError;
      }
      return { mode, succeeded, failed, skippedInPool };
    },
    onSuccess: ({ mode, succeeded, failed, skippedInPool }) => {
      invalidateDomainQueries(queryClient);
      const modeLabel = mode === 'public' ? (zh ? '公开' : 'public') : (zh ? '私有' : 'private');
      const skipNote = mode === 'private' && skippedInPool > 0
        ? (zh ? `（已跳过 ${skippedInPool} 个在站点池中的域名）` : ` (skipped ${skippedInPool} in-pool domain(s))`)
        : '';
      if (failed > 0) {
        toast.error(
          zh
            ? `已将 ${succeeded} 个域名设为${modeLabel}，${failed} 个失败${skipNote}`
            : `Set ${succeeded} domain(s) to ${modeLabel}, ${failed} failed${skipNote}`
        );
      } else if (succeeded > 0) {
        notifySuccess(
          zh
            ? `已将 ${succeeded} 个域名设为${modeLabel}${skipNote}`
            : `Set ${succeeded} domain(s) to ${modeLabel}${skipNote}`,
          { origin: feedbackOriginRef.current }
        );
      }
      feedbackOriginRef.current = null;
    },
    onError: (error) => {
      invalidateDomainQueries(queryClient);
      feedbackOriginRef.current = null;
      toast.error(error.message);
    }
  });
  const bulkBusy = bulkCheckMX.isPending || bulkUpdateMode.isPending;

  const managedColumns = useMemo<DataTableColumn[]>(() => [
    {
      key: 'select',
      align: 'center',
      width: '2.75rem',
      hideable: false,
      mobileBadge: true,
      header: (
        <label className="table-select">
          <input
            type="checkbox"
            checked={allPageSelected}
            disabled={visibleManagedIds.length === 0 || bulkBusy}
            ref={(node) => {
              if (node) node.indeterminate = somePageSelected;
            }}
            onChange={toggleSelectAllPage}
            aria-label={zh ? '全选当前页域名' : 'Select all domains on page'}
          />
          <span className="sr-only">{zh ? '全选当前页域名' : 'Select all domains on page'}</span>
        </label>
      ),
    },
    { key: 'domain', header: text.domains.domain, viewLabel: text.domains.domain, sortLabel: text.domains.domain, minWidth: '15rem', hideable: false, sortable: true, mobileTitle: true },
    { key: 'effective', header: text.domains.effective, viewLabel: text.domains.effective, align: 'center', width: '9rem', mobileBadge: true },
    { key: 'mode', header: text.domains.mode, viewLabel: text.domains.mode, align: 'center', width: '11rem', mobilePriority: 1 },
    { key: 'pool', header: text.donate.pool, viewLabel: text.donate.pool, align: 'center', minWidth: '14rem', mobilePriority: 2 },
    { key: 'expiry', header: text.domains.expiry, viewLabel: text.domains.expiry, sortLabel: text.domains.expiry, width: '9rem', sortable: true, mobilePriority: 3 },
    { key: 'mail', header: text.domains.mail, viewLabel: text.domains.mail, sortLabel: text.domains.mail, align: 'right', width: '6.5rem', sortable: true, mobilePriority: 4 },
  ], [allPageSelected, bulkBusy, somePageSelected, text, toggleSelectAllPage, visibleManagedIds.length, zh]);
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
    if ((domain.pool_membership === 'in' || domain.pool_membership === 'suspended') && mode === 'private') {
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
    mutationFn: ({ id, offer }: { id: number; offer: DonationOffer }) => donateDomain(id, offer),
    onSuccess: () => {
      invalidateDomainQueries(queryClient);
      void queryClient.invalidateQueries({ queryKey: appDonationsRootKey });
      notifySuccess(text.donate.donated, { origin: feedbackOriginRef.current });
      setDonateTarget(null);
      feedbackOriginRef.current = null;
    },
    onError: (error) => {
      void preview.refetch();
      feedbackOriginRef.current = null;
      toast.error(error instanceof Error ? error.message : String(error));
    }
  });
  const leaveMutation = useMutation({
    mutationFn: ({ id, ledgerId }: { id: number; ledgerId: number }) => leavePoolDomain(id, ledgerId),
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
        toast.error(zh ? '捐赠记录已变更，请核对最新记录后再撤回。' : 'Donation changed. Review the latest entry before withdrawing.');
        return;
      }
      toast.error(error instanceof Error ? error.message : String(error));
    }
  });
  const donateBlocked = Boolean(donateMe.data?.donate_blocked);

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
  const modeFilterOptions = useMemo(() => [
    { value: 'all', label: zh ? '全部模式' : 'All modes' },
    { value: 'private', label: text.domains.modePrivate },
    { value: 'public', label: text.domains.modePublic },
  ], [text.domains.modePrivate, text.domains.modePublic, zh]);
  const poolFilterOptions = useMemo(() => [
    { value: 'all', label: zh ? '全部站点池' : 'All pool states' },
    { value: 'in_pool', label: text.donate.inPool },
    { value: 'self_only', label: text.donate.keepPrivate },
  ], [text.donate.inPool, text.donate.keepPrivate, zh]);

  return (
    <>
      <div className="admin-table-page domain-management-page">
        <div className="admin-table-page-header">
          <div className="admin-table-page-title">
            <h1>{text.domains.manageTitle}</h1>
          </div>
        </div>

        {/* 第一块：独立 DawmUI 四象限多行工具栏框（Row1 左筛选+重置 | 右复制 MX + 添加域名；Row2 左只读彩色竖条统计胶囊 | 右 28px 视图与列表刷新，行间无横线） */}
        <div
          className="domain-toolbar-card"
          role="toolbar"
          aria-label={zh ? '域名筛选与操作工具栏' : 'Domain filter and action toolbar'}
        >
          <div className="domain-toolbar-row">
            <div className="domain-toolbar-left">
              <label className="table-toolbar-search domain-toolbar-search">
                <Search size={15} className="table-toolbar-search-icon" aria-hidden="true" />
                <input
                  type="search"
                  value={searchTerm}
                  onChange={(event) => {
                    setSearchTerm(event.target.value);
                    setManagedPage(1);
                  }}
                  placeholder={zh ? '搜索域名…' : 'Search domains…'}
                  aria-label={zh ? '搜索域名' : 'Search domains'}
                />
                {searchTerm ? (
                  <button
                    type="button"
                    className="table-toolbar-search-clear"
                    onClick={() => {
                      setSearchTerm('');
                      setManagedPage(1);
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
                className={modeFilter !== 'all' ? 'domain-toolbar-select is-active' : 'domain-toolbar-select'}
                value={modeFilter}
                options={modeFilterOptions}
                onChange={(next) => {
                  setModeFilter(next as DomainModeFilter);
                  setManagedPage(1);
                }}
                ariaLabel={zh ? '按访问模式筛选' : 'Filter by mode'}
              />

              <SelectDropdown
                size="sm"
                className={poolFilter !== 'all' ? 'domain-toolbar-select is-active' : 'domain-toolbar-select'}
                value={poolFilter}
                options={poolFilterOptions}
                onChange={(next) => {
                  setPoolFilter(next as DomainPoolFilter);
                  setManagedPage(1);
                }}
                ariaLabel={zh ? '按站点池状态筛选' : 'Filter by pool status'}
              />

              {hasActiveFilter ? (
                <button
                  type="button"
                  className="domain-toolbar-reset"
                  onClick={resetFilters}
                >
                  {text.common.reset}
                </button>
              ) : null}
            </div>

            {/* Row 1 右侧：复制 MX 与添加域名主 CTA（行批量操作统一收进底部 BulkActionDock） */}
            <div className="domain-toolbar-actions">
              <Button
                variant="secondary"
                size="sm"
                leadingIcon={mxCopied ? <Check size={14} aria-hidden="true" /> : <Copy size={14} aria-hidden="true" />}
                title={zh ? `复制 MX 解析目标：${mxTarget}` : `Copy MX target: ${mxTarget}`}
                onClick={() => {
                  void handleCopyMx();
                }}
              >
                {mxCopied ? text.common.copied : (zh ? '复制 MX' : 'Copy MX')}
              </Button>
              <Button
                variant="primary"
                size="sm"
                leadingIcon={<Plus size={15} />}
                data-onboarding-target="add-domain"
                onClick={() => setAddOpen(true)}
              >
                {text.domains.addButton}
              </Button>
            </div>
          </div>

          <div className="domain-toolbar-stats-row">
            <div className="domain-stat-pills" aria-label={zh ? '域名数量概览' : 'Domain count summary'}>
              <span className="domain-stat-pill domain-section-count">
                <span className="domain-stat-bar is-neutral" aria-hidden="true" />
                <span>{zh ? '全部域名' : 'Total'}</span>
                <strong className="domain-stat-value">{domainStats.total}</strong>
              </span>
              <span className="domain-stat-pill">
                <span className="domain-stat-bar is-good" aria-hidden="true" />
                <span>{text.domains.modePublic}</span>
                <strong className="domain-stat-value">{domainStats.publicCount}</strong>
              </span>
              <span className="domain-stat-pill">
                <span className="domain-stat-bar is-primary" aria-hidden="true" />
                <span>{text.donate.inPool}</span>
                <strong className="domain-stat-value">{domainStats.inPoolCount}</strong>
              </span>
              {waitingDomains.length > 0 ? (
                <span className="domain-stat-pill">
                  <span className="domain-stat-bar is-warn" aria-hidden="true" />
                  <span>{text.domains.waitingTitle}</span>
                  <strong className="domain-stat-value">{waitingDomains.length}</strong>
                </span>
              ) : null}
              {hasActiveFilter ? (
                <span className="domain-toolbar-match-meta">
                  {zh
                    ? `已匹配 ${filteredManagedDomains.length} / ${managedDomains.length}`
                    : `Showing ${filteredManagedDomains.length} of ${managedDomains.length}`}
                </span>
              ) : null}
            </div>
            {/* Row 2 右侧维护控件：视图 + 纯列表刷新，与 28px 统计胶囊同高且无竖线分割 */}
            <div className="domain-toolbar-maint">
              <DataTableViewOptions
                size="sm"
                columns={managedColumns}
                hiddenColumnKeys={managedHiddenColumns}
                onHiddenColumnKeysChange={setManagedHiddenColumns}
                label={text.common.view}
                menuLabel={text.common.toggleColumns}
                resetLabel={text.common.reset}
              />
              <IconButton
                title={text.common.refresh}
                ariaLabel={text.common.refresh}
                onClick={() => {
                  void domains.refetch();
                }}
                disabled={domains.isFetching}
                className={domains.isFetching ? 'is-pending' : ''}
              >
                <RefreshCw size={14} />
              </IconButton>
            </div>
          </div>
        </div>

        {/* 第二块：独立数据表格圆角框（初始加载直接走 DataTable 骨架屏） */}
        <section className="domain-table-card">
        {domains.isError ? (
          <EmptyState label={text.domains.domainsError} tone="error" />
        ) : (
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
            loading={domains.isLoading}
            loadingLabel={text.domains.domainListLoading}
            rows={pagedManagedDomains.map((domain) => {
              const canEdit = domain.owner_id === user.id;
              const modeBusy = pendingModeDomainIds.includes(domain.id);
              const inPool = domain.pool_membership === 'in' || domain.pool_membership === 'suspended';
              const poolBusy = pendingPoolId === domain.id;
              const ledger = inPool ? donateMe.data?.ledgers.find((l) => l.domain_id === domain.id) : undefined;
              return {
                key: domain.id,
                selected: selectedIdSet.has(domain.id),
                cells: [
                  <label className="table-select">
                    <input
                      type="checkbox"
                      checked={selectedIdSet.has(domain.id)}
                      disabled={bulkBusy}
                      onChange={() => toggleSelectDomain(domain.id)}
                      aria-label={`${zh ? '选择域名' : 'Select domain'} ${domain.domain}`}
                    />
                  </label>,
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
                  <div className="inline-flex flex-wrap items-center justify-center gap-1.5">
                    <SegmentedTabs
                      variant="solid"
                      size="xs"
                      value={inPool ? 'in' : 'out'}
                      ariaLabel={text.donate.pool}
                      disabled={!canEdit || poolBusy}
                      busy={poolBusy}
                      items={[
                        { value: 'out', label: text.donate.keepPrivate, disabled: inPool && !ledger },
                        {
                          value: 'in',
                          label: domain.pool_membership === 'suspended' ? (zh ? '暂停新建' : 'Paused') : inPool ? text.donate.inPool : text.donate.donateIn,
                          disabled: !inPool && donateBlocked,
                          title: donateBlocked ? (zh ? '有效违规次数已达到上限' : 'Active violation limit reached') : undefined
                        }
                      ]}
                      onValueChange={(nextPool) => {
                        if (nextPool === 'out') {
                          if (ledger) setLeaveTarget(ledger);
                        } else {
                          if (inPool || donateBlocked) return;
                          setDonateTarget(domain);
                        }
                      }}
                    />
                    {inPool ? (
                      <button
                        type="button"
                        className="btn-ghost text-xs"
                        data-view-donation={ledger ? String(ledger.id) : `domain-${domain.id}`}
                        onClick={() => {
                          const targetHref = ledger
                            ? `/app/donations?donation_id=${ledger.id}`
                            : `/app/donations?domain_id=${domain.id}`;
                          navigateViaRouter(targetHref);
                        }}
                      >
                        {donateCopy.viewDonationRecord}
                      </button>
                    ) : null}
                  </div>,
                  formatDomainExpiry(domain.domain_expires_at, language),
                  domain.message_count ?? 0,
                ],
              };
            })}
            emptyLabel={
              hasActiveFilter && managedDomains.length > 0
                ? (zh ? '没有符合筛选条件的域名' : 'No domains match your filters')
                : (zh ? '暂无已生效域名' : 'No active domains yet')
            }
            emptyIcon={<Globe2 size={18} strokeWidth={1.65} />}
            emptyDescription={
              hasActiveFilter && managedDomains.length > 0
                ? (zh ? '尝试清空关键词或重置模式与站点池筛选。' : 'Clear the search term or reset mode and pool filters.')
                : (zh ? '绑定自有域名并完成 MX 解析后，即可创建域名邮箱收信。' : 'Add a domain and complete MX verification to start receiving mail.')
            }
            emptyAction={
              hasActiveFilter && managedDomains.length > 0 ? (
                <Button type="button" size="sm" variant="secondary" onClick={resetFilters}>
                  {text.common.reset}
                </Button>
              ) : undefined
            }
          />
        )}
        </section>
        {/* 第三块：全幅顶细线分页条，置于圆角表格卡外侧（初始加载骨架屏期间不闪烁总计 0） */}
        {!domains.isLoading && !domains.isError && (
          <div className="domain-table-pager">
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
          </div>
        )}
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
      {donateMe.isError && (
        <button type="button" className="btn-ghost" onClick={() => void donateMe.refetch()}>
          {zh ? '捐赠资格状态加载失败，重新读取' : 'Retry loading donation eligibility'}
        </button>
      )}
      </div>
      <BulkActionDock
        count={selectedIds.length}
        summary={
          selectedIds.length !== selectedVisibleCount
            ? (zh ? `项已选（本页 ${selectedVisibleCount} 项）` : `selected (${selectedVisibleCount} on page)`)
            : undefined
        }
        onClear={() => setSelectedIds([])}
        clearLabel={zh ? '清除所有选择' : 'Clear all selections'}
        disabled={bulkBusy}
      >
        <button
          type="button"
          className="bulk-dock-btn"
          disabled={bulkBusy || selectedManagedDomains.length === 0}
          onClick={(event) => {
            feedbackOriginRef.current = event.currentTarget;
            bulkCheckMX.mutate(selectedManagedDomains);
          }}
        >
          {bulkCheckMX.isPending
            ? <RefreshCw size={13} className="animate-spin" aria-hidden="true" />
            : <ShieldCheck size={13} aria-hidden="true" />}
          <span>{zh ? '检测 MX' : 'Check MX'}</span>
        </button>
        <button
          type="button"
          className="bulk-dock-btn"
          disabled={bulkBusy || eligibleForPublic.length === 0}
          onClick={(event) => {
            feedbackOriginRef.current = event.currentTarget;
            bulkUpdateMode.mutate({ targets: eligibleForPublic, mode: 'public', skippedInPool: 0 });
          }}
        >
          <Globe2 size={13} aria-hidden="true" />
          <span>{zh ? '设为公开' : 'Set public'}</span>
        </button>
        <button
          type="button"
          className="bulk-dock-btn"
          disabled={bulkBusy || eligibleForPrivate.length === 0}
          title={eligibleForPrivate.length === 0 && skippedInPoolForPrivateCount > 0 ? text.donate.leaveBeforePrivate : undefined}
          onClick={(event) => {
            feedbackOriginRef.current = event.currentTarget;
            bulkUpdateMode.mutate({
              targets: eligibleForPrivate,
              mode: 'private',
              skippedInPool: skippedInPoolForPrivateCount,
            });
          }}
        >
          <Lock size={13} aria-hidden="true" />
          <span>{zh ? '设为私有' : 'Set private'}</span>
        </button>
      </BulkActionDock>
      <AddDomainDialog open={addOpen} initialMode={addDomainInitialMode} onClose={() => setAddOpen(false)} />
      <ConfirmModal
        open={donateTarget != null}
        title={text.donate.donateConfirmTitle}
        description={offer && donateTarget
          ? offerDescription(offer, donateTarget.domain, zh)
          : preview.isError ? previewHint : (zh ? '正在核对本次奖励和期限…' : 'Checking donation terms…')}
        confirmDisabled={!offer || checkDonation.isPending}
        confirmText={text.donate.donateIn}
        cancelText={text.common.cancel}
        confirmLoading={donateMutation.isPending}
        onConfirm={() => {
          if (!donateTarget || !offer) return;
          setPendingPoolId(donateTarget.id);
          donateMutation.mutate({ id: donateTarget.id, offer }, {
            onSettled: () => setPendingPoolId(null)
          });
        }}
        onCancel={() => setDonateTarget(null)}
      >
        {donateTarget && needsMX && donateMe.data && (
          <div className="grid gap-2">
            {['@', '*'].map((name) => (
              <code key={name}>{name} MX {donateMe.data.dns.mx.priority} {donateMe.data.dns.mx.value}</code>
            ))}
            <button type="button" className="btn-ghost" disabled={checkDonation.isPending || preview.isFetching}
              onClick={() => checkDonation.mutate(donateTarget)}>
              {zh ? '开启泛域检查并验证两条 MX' : 'Enable wildcard checks and verify both MX records'}
            </button>
          </div>
        )}
      </ConfirmModal>
      <ConfirmModal
        open={leaveTarget != null}
        title={leaveTarget ? `${text.donate.leaveConfirmTitle} #${leaveTarget.id}` : text.donate.leaveConfirmTitle}
        description={withdrawalDescription(leaveTarget ?? undefined, leaveTarget?.domain ?? '', zh)}
        confirmText={text.donate.leavePool}
        cancelText={text.common.cancel}
        danger
        confirmLoading={leaveMutation.isPending}
        onConfirm={() => {
          if (!leaveTarget?.domain_id || leaveMutation.isPending) return;
          setPendingPoolId(leaveTarget.domain_id);
          leaveMutation.mutate({ id: leaveTarget.domain_id, ledgerId: leaveTarget.id }, {
            onSettled: () => setPendingPoolId(null)
          });
        }}
        onCancel={() => setLeaveTarget(null)}
      />
    </>
  );
}

function isReadyDomain(domain: Domain) {
  return domain.active && (domain.mx_verified || domain.wildcard_enabled);
}

function isWaitingDomain(domain: Domain) {
  return domain.active && ((!domain.mx_verified && !domain.wildcard_enabled) || (Boolean(domain.wildcard_requested) && !domain.wildcard_enabled));
}

function canDeleteWaitingDomain(domain: Domain, user: User) {
  return domain.owner_id === user.id && domain.pool_membership !== 'in' && domain.pool_membership !== 'suspended';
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
