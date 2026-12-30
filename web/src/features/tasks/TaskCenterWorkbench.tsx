import { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import { useMutation, useQuery, useQueryClient } from '@tanstack/react-query';
import {
  AlertTriangle,
  ArrowDownWideNarrow,
  ArrowUpNarrowWide,
  ArrowUpRight,
  Download,
  Eye,
  Inbox,
  ListChecks,
  Loader2,
  ShieldOff,
  Square,
} from 'lucide-react';
import { toast } from 'sonner';
import { ApiError } from '../../api';
import {
  DEFAULT_STANDARD_PAGE_SIZE,
  DataTable,
  DataTableViewOptions,
  DataWorkbenchToolbar,
  DateTimeRangePicker,
  EmptyState,
  PaginationControls,
  STANDARD_PAGE_SIZE_OPTIONS,
  SelectDropdown,
  type DataTableColumn,
  type DataTableRow,
  type DataTableSortState,
  type DataWorkbenchStatItem,
} from '../../components/shared';
import { Badge, Button } from '../../components/ui';
import { useAuthzGeneration, useSessionUser } from '../../hooks/useSessionUser';
import { useHashSearchState, useTableUrlState } from '../../hooks/useTableUrlState';
import { useTableViewPreferences } from '../../hooks/useTableViewPreferences';
import { buildUserAuthzSnapshot } from '../../lib/authzGeneration';
import { queryKeys } from '../../lib/queryKeys';
import { navigateViaRouter } from '../../lib/routerBridge';
import { useText } from '../../locales';
import { useAppStore } from '../../store';
import { hasAdminPermission } from '../admin/permissions';
import { downloadConsoleExport } from '../exports/api';
import { fetchAdminTasks, fetchAppTasks, stopConsoleTask } from './api';
import {
  formatTaskDuration,
  formatTaskLocalDateTime,
  taskExportFileStatusBadgeVariant,
  taskStatusBadgeVariant,
  useTaskCenterCopy,
} from './copy';
import { TaskDetailDrawer } from './TaskDetailDrawer';
import { mergeTaskPageWithIncoming } from './taskMerge';
import type {
  ConsoleTaskPage,
  ConsoleTaskSummary,
  TaskExportFileStatus,
  TaskListQueryParams,
  TaskSide,
  TaskSortKey,
} from './types';
import { useTaskStream } from './useTaskStream';
import '../../styles/admin.css';
import '../../styles/automation.css';
import '../../styles/data-workspace.css';

type TaskFilters = {
  kind: string;
  status: string;
  family: string;
  origin: string;
};

const APP_KIND_OPTIONS = [
  'all',
  'remote_refresh',
  'remote_import',
  'batch_review',
  'export',
] as const;

function isExportExpiredByClock(expiresAt: string | null | undefined): boolean {
  if (!expiresAt) return false;
  const ms = Date.parse(expiresAt);
  return !Number.isNaN(ms) && ms <= Date.now();
}

function resolveEffectiveExportFileStatus(
  fileStatus: TaskExportFileStatus | undefined,
  expiresAt: string | null | undefined
): TaskExportFileStatus | undefined {
  if (!fileStatus) return undefined;
  if (fileStatus === 'ready' && isExportExpiredByClock(expiresAt)) {
    return 'expired';
  }
  return fileStatus;
}

function getHttpErrorStatus(error: unknown): number | null {
  if (error instanceof ApiError) return error.status;
  if (error && typeof error === 'object' && 'status' in error) {
    const raw = (error as { status?: unknown }).status;
    return typeof raw === 'number' ? raw : null;
  }
  return null;
}
const STATUS_OPTIONS = [
  'all',
  'queued',
  'running',
  'waiting_worker',
  'completed',
  'partial',
  'failed',
  'stopped',
  'expired',
] as const;
const FAMILY_OPTIONS = ['all', 'outlook', 'gmail'] as const;
const ORIGIN_OPTIONS = ['all', 'manual', 'system'] as const;
const SORT_KEYS: readonly TaskSortKey[] = ['accepted_at', 'updated_at', 'status'];

const SORT_KEY_TO_COLUMN_KEY: Record<TaskSortKey, string> = {
  accepted_at: 'accepted-at',
  updated_at: 'accepted-at',
  status: 'status',
};

const COLUMN_KEY_TO_SORT_KEY: Record<string, TaskSortKey> = {
  'accepted-at': 'accepted_at',
  status: 'status',
};

const DEFAULT_FILTERS: TaskFilters = {
  kind: 'all',
  status: 'all',
  family: 'all',
  origin: 'all',
};

export type TaskCenterWorkbenchProps = {
  side: TaskSide;
  reconnectBaseDelayMs?: number;
};

/**
 * 统一任务中心共享工作台（W02 个人任务中心 / A02 管理任务中心）：
 * - 两端共用表格、筛选、统计胶囊、详情抽屉原语，严格隔离 QueryKey、数据接口与操作权限；
 * - W02 消费 `/api/app/tasks*`，仅对本人任务且 `available_actions.includes('stop')` 暴露停止按钮；
 * - A02 消费 `/api/admin/tasks*`，仅展示当前权限允许的站点共享巡检（零个人任务、纯只读无停止/重试按钮）；
 * - 绝不渲染万能重试按钮；关闭抽屉绝不停止后台任务。
 */
export function TaskCenterWorkbench({
  side,
  reconnectBaseDelayMs,
}: TaskCenterWorkbenchProps) {
  const copy = useTaskCenterCopy();
  const queryClient = useQueryClient();
  const sessionUser = useSessionUser();
  const authzState = useAuthzGeneration();
  const { setParams: setHashParams } = useHashSearchState();

  const userId = sessionUser?.id ?? null;
  const authzScope =
    authzState.snapshot?.signature ??
    buildUserAuthzSnapshot(sessionUser)?.signature ??
    'anon';

  // A02 按当前权限计算可见任务来源：domains 或 exports 任一可见即开放，二者皆无时不挂载查询与流订阅
  const canViewAdminDomains = useMemo(
    () => (side === 'admin' ? hasAdminPermission(sessionUser, 'domains') : true),
    [sessionUser, side]
  );
  const canViewAdminExports = useMemo(
    () => (side === 'admin' ? hasAdminPermission(sessionUser, 'exports') : true),
    [sessionUser, side]
  );

  const hasVisibleSources = side === 'app' || canViewAdminDomains || canViewAdminExports;

  useEffect(() => {
    if (side === 'admin' && !hasVisibleSources) {
      void queryClient.cancelQueries({ queryKey: queryKeys.admin.tasksRoot });
      queryClient.removeQueries({ queryKey: queryKeys.admin.tasksRoot });
      setHashParams((next) => {
        if (next.has('task_ref')) {
          next.delete('task_ref');
        }
      }, 'replace');
    }
  }, [hasVisibleSources, queryClient, setHashParams, side]);

  if (!hasVisibleSources) {
    return (
      <div className="panel p-6" data-admin-tasks-no-sources="true">
        <EmptyState
          tone="neutral"
          icon={<ShieldOff size={22} aria-hidden="true" />}
          label={copy.pages.admin.noVisibleSourcesTitle ?? copy.pages.admin.emptyTitle}
          description={copy.pages.admin.noVisibleSourcesDescription}
        />
      </div>
    );
  }

  return (
    <TaskCenterWorkbenchContent
      side={side}
      userId={userId}
      authzScope={authzScope}
      canViewAdminDomains={canViewAdminDomains}
      canViewAdminExports={canViewAdminExports}
      reconnectBaseDelayMs={reconnectBaseDelayMs}
    />
  );
}

type TaskCenterWorkbenchContentProps = {
  side: TaskSide;
  userId: number | null;
  authzScope: string;
  canViewAdminDomains: boolean;
  canViewAdminExports: boolean;
  reconnectBaseDelayMs?: number;
};

function TaskCenterWorkbenchContent({
  side,
  userId,
  authzScope,
  canViewAdminDomains,
  canViewAdminExports,
  reconnectBaseDelayMs,
}: TaskCenterWorkbenchContentProps) {
  const text = useText();
  const copy = useTaskCenterCopy();
  const language = useAppStore((state) => state.language);
  const navigatePath = useAppStore((state) => state.navigatePath);
  const queryClient = useQueryClient();

  const adminVisibleKinds = useMemo(() => {
    const kinds: string[] = ['all'];
    if (canViewAdminDomains) kinds.push('domain_check');
    if (canViewAdminExports) kinds.push('export');
    return kinds as readonly string[];
  }, [canViewAdminDomains, canViewAdminExports]);

  const [resetVersion, setResetVersion] = useState(0);
  const [stoppingTaskRef, setStoppingTaskRef] = useState<string | null>(null);
  const [downloadingTaskRef, setDownloadingTaskRef] = useState<string | null>(null);

  // URL `?task_ref=` 联动详情抽屉：初始带参自动打开，关闭抽屉仅清除 URL 观察参数，绝不发 stop
  const { params: hashParams, setParams: setHashParams } = useHashSearchState();
  const urlTaskRef = (hashParams.get('task_ref') ?? '').trim() || null;
  const [selectedTaskRef, setSelectedTaskRef] = useState<string | null>(urlTaskRef);

  useEffect(() => {
    if (urlTaskRef !== selectedTaskRef) {
      setSelectedTaskRef(urlTaskRef);
    }
  }, [selectedTaskRef, urlTaskRef]);

  const openTaskDrawer = useCallback(
    (taskRef: string) => {
      setSelectedTaskRef(taskRef);
      setHashParams((next) => {
        next.set('task_ref', taskRef);
      }, 'replace');
    },
    [setHashParams]
  );

  const closeTaskDrawer = useCallback(() => {
    setSelectedTaskRef(null);
    setHashParams((next) => {
      next.delete('task_ref');
    }, 'replace');
  }, [setHashParams]);

  // 账号切换时立即关闭抽屉
  const prevUserIdRef = useRef<number | null>(userId);
  useEffect(() => {
    if (prevUserIdRef.current !== userId) {
      prevUserIdRef.current = userId;
      if (selectedTaskRef) {
        closeTaskDrawer();
      }
    }
  }, [closeTaskDrawer, selectedTaskRef, userId]);

  const filterOptions = useMemo(
    () => ({
      kind: side === 'app' ? APP_KIND_OPTIONS : adminVisibleKinds,
      status: STATUS_OPTIONS,
      family: FAMILY_OPTIONS,
      origin: ORIGIN_OPTIONS,
    }),
    [adminVisibleKinds, side]
  );

  const urlState = useTableUrlState<TaskFilters>({
    defaultPageSize: DEFAULT_STANDARD_PAGE_SIZE,
    pageSizeOptions: STANDARD_PAGE_SIZE_OPTIONS,
    defaultSearch: '',
    searchParam: 'q',
    defaultFilters: DEFAULT_FILTERS,
    filterOptions,
    createdFromParam: 'created_from',
    createdBeforeParam: 'created_before',
    sortParam: 'sort',
    directionParam: 'direction',
    defaultSort: 'accepted_at',
    defaultDirection: 'desc',
    sortOptions: SORT_KEYS,
  });

  const sortKey: TaskSortKey = SORT_KEYS.includes(urlState.sort as TaskSortKey)
    ? (urlState.sort as TaskSortKey)
    : 'accepted_at';

  const queryParams = useMemo<TaskListQueryParams>(
    () => ({
      page: urlState.page,
      perPage: urlState.pageSize,
      kind: urlState.filters.kind,
      status: urlState.filters.status,
      family: side === 'app' ? urlState.filters.family : undefined,
      origin: side === 'admin' ? urlState.filters.origin : undefined,
      q: urlState.search.trim(),
      createdFrom: urlState.createdFrom,
      createdBefore: urlState.createdBefore,
      sort: sortKey,
      direction: urlState.direction,
    }),
    [
      side,
      sortKey,
      urlState.createdBefore,
      urlState.createdFrom,
      urlState.direction,
      urlState.filters.family,
      urlState.filters.kind,
      urlState.filters.origin,
      urlState.filters.status,
      urlState.page,
      urlState.pageSize,
      urlState.search,
    ]
  );

  const queryKey = useMemo(
    () =>
      side === 'admin'
        ? queryKeys.admin.tasks(userId, authzScope, queryParams)
        : queryKeys.tasks.list(userId, queryParams),
    [authzScope, queryParams, side, userId]
  );

  const tasksQuery = useQuery({
    queryKey,
    enabled: true,
    retry: false,
    staleTime: 10_000,
    queryFn: async ({ signal }) => {
      const next =
        side === 'admin'
          ? await fetchAdminTasks(queryParams, signal)
          : await fetchAppTasks(queryParams, signal);
      const prev = queryClient.getQueryData<ConsoleTaskPage>(queryKey);
      return mergeTaskPageWithIncoming(prev, next);
    },
  });

  // 实时流订阅 + 断线补读 + 失权断流
  const { connectionState } = useTaskStream({
    side,
    enabled: true,
    userId,
    authzScope,
    activeTaskRef: selectedTaskRef,
    reconnectBaseDelayMs,
    onAuthzChanged: () => {
      if (side === 'admin') {
        closeTaskDrawer();
      }
    },
  });

  useEffect(() => {
    if (tasksQuery.isFetching || tasksQuery.isError || !tasksQuery.data) return;
    const lastValidPage = Math.max(1, tasksQuery.data.total_pages || 1);
    if (urlState.page > lastValidPage) {
      urlState.clampPage(lastValidPage);
    }
  }, [tasksQuery.data, tasksQuery.isError, tasksQuery.isFetching, urlState]);

  const stopMutation = useMutation({
    mutationFn: async (item: ConsoleTaskSummary) => {
      setStoppingTaskRef(item.task_ref);
      await stopConsoleTask(item);
      return item;
    },
    onSuccess: (item) => {
      toast.success(copy.drawer.stopSuccess);
      queryClient.setQueryData<ConsoleTaskPage>(queryKey, (prev) => {
        if (!prev) return prev;
        return {
          ...prev,
          items: prev.items.map((row) =>
            row.task_ref === item.task_ref
              ? {
                  ...row,
                  stop_requested: true,
                  available_actions: row.available_actions.filter((action) => action !== 'stop'),
                }
              : row
          ),
        };
      });
      void queryClient.invalidateQueries({
        queryKey:
          side === 'admin'
            ? queryKeys.admin.tasksRoot
            : queryKeys.tasks.listRoot(userId),
      });
      if (selectedTaskRef === item.task_ref) {
        void queryClient.invalidateQueries({
          queryKey:
            side === 'admin'
              ? queryKeys.admin.taskDetail(userId, authzScope, item.task_ref)
              : queryKeys.tasks.detail(userId, item.task_ref),
        });
      }
    },
    onError: (err) => {
      const message = err instanceof Error && err.message ? err.message : copy.drawer.stopFailed;
      toast.error(message);
    },
    onSettled: () => {
      setStoppingTaskRef(null);
    },
  });

  const handleNavigateToPath = useCallback(
    (path: string) => {
      if (!navigatePath(path)) {
        navigateViaRouter(path);
      }
    },
    [navigatePath]
  );

  const handleDownloadRow = useCallback(
    async (item: ConsoleTaskSummary) => {
      if (downloadingTaskRef !== null) return;
      setDownloadingTaskRef(item.task_ref);
      try {
        const result = await downloadConsoleExport(side, String(item.source_id), {
          fallbackFilename: item.artifact_filename,
        });
        toast.success(copy.drawer.export.downloadSuccess(result.filename));
      } catch (err) {
        const status = getHttpErrorStatus(err);
        if (status === 410 || status === 403 || status === 404) {
          toast.error(
            status === 410
              ? copy.drawer.export.downloadExpired
              : copy.drawer.export.downloadForbidden
          );
          void queryClient.invalidateQueries({
            queryKey:
              side === 'admin'
                ? queryKeys.admin.tasksRoot
                : queryKeys.tasks.listRoot(userId),
          });
          if (selectedTaskRef === item.task_ref) {
            void queryClient.invalidateQueries({
              queryKey:
                side === 'admin'
                  ? queryKeys.admin.taskDetail(userId, authzScope, item.task_ref)
                  : queryKeys.tasks.detail(userId, item.task_ref),
            });
          }
          void queryClient.invalidateQueries({
            queryKey:
              side === 'admin'
                ? queryKeys.admin.exportsRoot
                : queryKeys.exports.listRoot(userId),
          });
          return;
        }
        const message =
          err instanceof Error && err.message ? err.message : copy.drawer.export.downloadFailed;
        toast.error(message);
      } finally {
        setDownloadingTaskRef(null);
      }
    },
    [authzScope, copy.drawer.export, downloadingTaskRef, queryClient, selectedTaskRef, side, userId]
  );

  const columns = useMemo<DataTableColumn[]>(
    () => [
      {
        key: 'task',
        header: copy.columns.task,
        minWidth: '17rem',
        hideable: false,
        mobileTitle: true,
      },
      {
        key: 'status',
        header: copy.columns.status,
        align: 'center',
        width: '10.5rem',
        sortable: true,
        mobileBadge: true,
      },
      {
        key: 'progress',
        header: copy.columns.progress,
        minWidth: '16rem',
        mobilePriority: 1,
      },
      {
        key: 'accepted-at',
        header: copy.columns.acceptedAt,
        width: '11.5rem',
        sortable: true,
        mobileSubtitle: true,
      },
      {
        key: 'finished-at',
        header: copy.columns.finishedAt,
        width: '12rem',
        mobilePriority: 2,
      },
      {
        key: 'actions',
        role: 'actions',
        header: copy.columns.actions,
        align: 'right',
        width: side === 'app' || canViewAdminExports ? '14.5rem' : '11.5rem',
        hideable: false,
      },
    ],
    [canViewAdminExports, copy.columns, side]
  );

  const viewPrefs = useTableViewPreferences({
    tableId: side === 'app' ? 'app-tasks' : 'admin-tasks',
    mode: side === 'app' ? 'workspace' : 'admin',
    userId,
    schemaVersion: 1,
    columns,
    defaultDensity: 'default',
  });

  const tableSortState = useMemo<DataTableSortState>(
    () => ({
      key: SORT_KEY_TO_COLUMN_KEY[sortKey],
      direction: urlState.direction,
    }),
    [sortKey, urlState.direction]
  );

  const hasActiveFilters =
    urlState.filters.kind !== DEFAULT_FILTERS.kind ||
    urlState.filters.status !== DEFAULT_FILTERS.status ||
    (side === 'app' && urlState.filters.family !== DEFAULT_FILTERS.family) ||
    (side === 'admin' && urlState.filters.origin !== DEFAULT_FILTERS.origin) ||
    Boolean(urlState.timeRange) ||
    Boolean(urlState.search.trim()) ||
    urlState.missingSearchKeyword ||
    urlState.queryScopeDegraded;

  const handleResetAll = () => {
    urlState.resetAll({ keepPageSize: true });
    setResetVersion((v) => v + 1);
  };

  const items = useMemo(() => tasksQuery.data?.items ?? [], [tasksQuery.data?.items]);
  const summary = tasksQuery.data?.summary;
  const statsUnavailable =
    tasksQuery.isError || (tasksQuery.isLoading && !tasksQuery.data) || !summary;
  const isRefreshing = tasksQuery.isFetching && !tasksQuery.isLoading && Boolean(tasksQuery.data);

  // 严格消费服务端 summary 统计，加载或错误时显式「—」，绝不用当前页切片充数
  const statItems = useMemo<DataWorkbenchStatItem[]>(
    () => [
      {
        key: 'total',
        label: copy.stats.total,
        value: statsUnavailable ? null : summary.total,
        tone: 'neutral',
      },
      {
        key: 'active',
        label: copy.stats.active,
        value: statsUnavailable ? null : summary.active,
        tone: 'primary',
      },
      {
        key: 'completed',
        label: copy.stats.completed,
        value: statsUnavailable ? null : summary.completed,
        tone: 'good',
      },
      {
        key: 'attention',
        label: copy.stats.attention,
        value: statsUnavailable ? null : summary.attention,
        tone: 'warn',
      },
      {
        key: 'stopped',
        label: copy.stats.stopped,
        value: statsUnavailable ? null : summary.stopped,
        tone: 'neutral',
      },
    ],
    [copy.stats, statsUnavailable, summary]
  );

  const rows = useMemo<DataTableRow[]>(
    () =>
      items.map((item) => {
        const canStopRow =
          side === 'app' &&
          item.side === 'app' &&
          item.kind !== 'export' &&
          item.available_actions.includes('stop') &&
          !item.stop_requested &&
          (item.kind !== 'batch_review' || (item.round_id != null && item.round_id > 0));
        const isRowStopping = stoppingTaskRef === item.task_ref && stopMutation.isPending;

        const effectiveFileStatus =
          item.kind === 'export'
            ? resolveEffectiveExportFileStatus(item.file_status, item.expires_at)
            : undefined;
        const canDownloadRow =
          item.kind === 'export' &&
          item.available_actions.includes('download') &&
          item.file_status === 'ready' &&
          effectiveFileStatus === 'ready' &&
          !isExportExpiredByClock(item.expires_at);
        const isRowDownloading = downloadingTaskRef === item.task_ref;

        const hasKnownTotal = item.total > 0;
        const pctLabel =
          item.progress_percent != null ? `${item.progress_percent}%` : copy.dash;

        return {
          key: item.task_ref,
          cells: [
            // 任务标识列
            <div key="task" className="grid gap-1 min-w-0">
              <div className="flex flex-wrap items-center gap-1.5 min-w-0">
                <Badge variant="outline" size="sm">
                  {copy.getKindLabel(item.kind)}
                </Badge>
                <span className="font-medium text-[var(--foreground)] truncate">
                  {item.title}
                </span>
              </div>
              <div className="flex flex-wrap items-center gap-2 text-xs text-[var(--muted)]">
                <span className="font-mono">{item.task_ref}</span>
                {item.family ? (
                  <Badge variant="secondary" size="sm">
                    {copy.getFamilyLabel(item.family)}
                  </Badge>
                ) : null}
                {item.kind === 'export' && item.dataset ? (
                  <Badge variant="secondary" size="sm">
                    {copy.getExportDatasetLabel(item.dataset)}
                  </Badge>
                ) : null}
                {item.kind === 'export' && item.format ? (
                  <Badge variant="secondary" size="sm">
                    {item.format.toUpperCase()}
                  </Badge>
                ) : null}
                {side === 'admin' && item.origin ? (
                  <Badge variant="secondary" size="sm">
                    {copy.getOriginLabel(item.origin)}
                  </Badge>
                ) : null}
              </div>
            </div>,

            // 状态列（导出任务严格分离任务状态与文件生命周期状态）
            <div key="status" className="inline-flex flex-col items-center gap-1">
              <div className="inline-flex flex-wrap items-center justify-center gap-1">
                <Badge
                  variant={taskStatusBadgeVariant(item.status)}
                  size="sm"
                  data-task-status-badge={item.status}
                >
                  {copy.getStatusLabel(item.status)}
                </Badge>
                {item.kind === 'export' && effectiveFileStatus ? (
                  <Badge
                    variant={taskExportFileStatusBadgeVariant(effectiveFileStatus)}
                    size="sm"
                    data-task-file-status={effectiveFileStatus}
                  >
                    {copy.getExportFileStatusLabel(effectiveFileStatus)}
                  </Badge>
                ) : null}
              </div>
              {item.kind === 'export' && item.expires_at ? (
                <span
                  className="text-[11px] text-[var(--muted)] whitespace-nowrap"
                  data-task-export-expires={item.task_ref}
                >
                  {copy.drawer.export.expiresInline(formatTaskLocalDateTime(item.expires_at, language))}
                </span>
              ) : null}
              {item.stop_requested ? (
                <span className="text-[11px] text-[var(--muted)]">
                  {copy.breakdown.stopRequestedTag}
                </span>
              ) : null}
            </div>,

            // 进度与互斥分项列（未知量用 — 而非 0）
            <div key="progress" className="grid gap-1 text-xs min-w-0">
              <div className="flex items-center justify-between gap-2">
                <span className="font-mono text-[var(--foreground)]">
                  {hasKnownTotal ? `${item.processed} / ${item.total}` : copy.dash}
                </span>
                <span className="font-mono text-[var(--muted)]">{pctLabel}</span>
              </div>
              {item.progress_percent != null ? (
                <div className="h-1.5 w-full overflow-hidden rounded-full bg-[var(--border)]">
                  <div
                    className="h-full rounded-full bg-[var(--accent)] transition-all"
                    style={{ width: `${Math.min(100, Math.max(0, item.progress_percent))}%` }}
                  />
                </div>
              ) : null}
              <div className="flex flex-wrap items-center gap-x-2.5 gap-y-0.5 text-[11px] text-[var(--muted)] font-mono">
                <span>
                  {copy.breakdown.succeeded} {hasKnownTotal ? item.succeeded : copy.dash}
                </span>
                <span>
                  {copy.breakdown.failed} {hasKnownTotal ? item.failed : copy.dash}
                </span>
                <span
                  className={
                    item.unknown > 0 ? 'font-semibold text-amber-600 dark:text-amber-400' : ''
                  }
                >
                  {copy.breakdown.unknown} {hasKnownTotal ? item.unknown : copy.dash}
                </span>
                <span>
                  {copy.breakdown.skipped} {hasKnownTotal ? item.skipped : copy.dash}
                </span>
                <span>
                  {copy.breakdown.total} {hasKnownTotal ? item.total : copy.dash}
                </span>
              </div>
            </div>,

            // 受理时间列
            <span key="accepted-at" className="text-xs whitespace-nowrap">
              {formatTaskLocalDateTime(item.accepted_at, language)}
            </span>,

            // 完成时间 / 耗时列
            <div key="finished-at" className="grid gap-0.5 text-xs whitespace-nowrap">
              <span>{formatTaskLocalDateTime(item.finished_at, language)}</span>
              <span className="text-[11px] text-[var(--muted)]">
                {formatTaskDuration(item.started_at, item.finished_at, language)}
              </span>
            </div>,

            // 操作列（查看详情 + 受控导出下载 + 专业页跳转 + 受权停止；绝无万能重试/续跑按钮）
            <div key="actions" className="inline-flex items-center justify-end gap-1.5">
              <Button
                type="button"
                variant="secondary"
                size="sm"
                data-task-view-detail={item.task_ref}
                onClick={() => openTaskDrawer(item.task_ref)}
              >
                <Eye size={13} aria-hidden="true" />
                <span>{copy.actions.viewDetail}</span>
              </Button>
              {canDownloadRow ? (
                <Button
                  type="button"
                  variant="primary"
                  size="sm"
                  data-task-download={item.task_ref}
                  disabled={downloadingTaskRef !== null}
                  onClick={() => {
                    void handleDownloadRow(item);
                  }}
                >
                  {isRowDownloading ? (
                    <Loader2 size={12} className="animate-spin" aria-hidden="true" />
                  ) : (
                    <Download size={12} aria-hidden="true" />
                  )}
                  <span>{isRowDownloading ? copy.actions.downloading : copy.actions.download}</span>
                </Button>
              ) : null}
              {item.detail_path ? (
                <Button
                  type="button"
                  variant="ghost"
                  size="sm"
                  data-task-open-source={item.task_ref}
                  title={copy.actions.openSource}
                  aria-label={`${copy.actions.openSource}: ${item.title}`}
                  onClick={() => handleNavigateToPath(item.detail_path)}
                >
                  <ArrowUpRight size={14} aria-hidden="true" />
                </Button>
              ) : null}
              {canStopRow ? (
                <Button
                  type="button"
                  variant="danger"
                  size="sm"
                  data-task-stop={item.task_ref}
                  disabled={isRowStopping}
                  onClick={() => stopMutation.mutate(item)}
                >
                  {isRowStopping ? (
                    <Loader2 size={12} className="animate-spin" aria-hidden="true" />
                  ) : (
                    <Square size={11} aria-hidden="true" />
                  )}
                  <span>{isRowStopping ? copy.actions.stopping : copy.actions.stop}</span>
                </Button>
              ) : null}
            </div>,
          ],
        };
      }),
    [
      copy,
      downloadingTaskRef,
      handleDownloadRow,
      handleNavigateToPath,
      items,
      language,
      openTaskDrawer,
      side,
      stopMutation,
      stoppingTaskRef,
    ]
  );

  const pageCopy = copy.pages[side];
  const isNonDefaultSort = sortKey !== 'accepted_at' || urlState.direction !== 'desc';
  const effectivePage = tasksQuery.isError ? 1 : tasksQuery.data?.page || urlState.page;
  const effectiveTotalPages = tasksQuery.isError
    ? 1
    : Math.max(1, tasksQuery.data?.total_pages || 1);
  // 加载中或错误时 totalItems 严格传 undefined，绝不用当前页切片充数
  const effectiveTotalItems =
    tasksQuery.isError || tasksQuery.isLoading || !tasksQuery.data
      ? undefined
      : tasksQuery.data.summary?.total ?? tasksQuery.data.total;

  const kindSelectOptions =
    side === 'app'
      ? [
          { value: 'all', label: `${copy.filters.kindLabel}: ${copy.filters.all}` },
          { value: 'remote_refresh', label: copy.kindLabels.remote_refresh },
          { value: 'remote_import', label: copy.kindLabels.remote_import },
          { value: 'batch_review', label: copy.kindLabels.batch_review },
          { value: 'export', label: copy.kindLabels.export },
        ]
      : [
          { value: 'all', label: `${copy.filters.kindLabel}: ${copy.filters.all}` },
          ...(canViewAdminDomains
            ? [{ value: 'domain_check', label: copy.kindLabels.domain_check }]
            : []),
          ...(canViewAdminExports
            ? [{ value: 'export', label: copy.kindLabels.export }]
            : []),
        ];

  return (
    <div
      className="admin-ledger-stack dwb-workspace grid gap-4"
      data-task-center-side={side}
    >
      <DataWorkbenchToolbar
        ariaLabel={pageCopy.toolbarAria}
        scopeNotice={{
          missingSearchKeyword: urlState.missingSearchKeyword,
          queryScopeDegraded: urlState.queryScopeDegraded,
          onConfirmBroadenedScope: urlState.confirmBroadenedScope,
        }}
        timeRange={
          <DateTimeRangePicker
            value={urlState.timeRange}
            onChange={(nextRange) => urlState.setTimeRange(nextRange)}
            ariaLabel={copy.filters.timeRangeAria}
          />
        }
        search={{
          value: urlState.search,
          onSubmit: (nextKeyword) => urlState.setSearch(nextKeyword),
          resetVersion,
          placeholder: pageCopy.searchPlaceholder,
          ariaLabel: pageCopy.searchPlaceholder,
        }}
        filters={
          <div className="admin-domain-health-filters">
            <SelectDropdown
              size="sm"
              className={
                urlState.filters.kind !== DEFAULT_FILTERS.kind
                  ? 'console-toolbar-select is-active'
                  : 'console-toolbar-select'
              }
              value={urlState.filters.kind}
              ariaLabel={copy.filters.kindLabel}
              onChange={(value) => urlState.setFilter('kind', value)}
              options={kindSelectOptions}
            />
            <SelectDropdown
              size="sm"
              className={
                urlState.filters.status !== DEFAULT_FILTERS.status
                  ? 'console-toolbar-select is-active'
                  : 'console-toolbar-select'
              }
              value={urlState.filters.status}
              ariaLabel={copy.filters.statusLabel}
              onChange={(value) => urlState.setFilter('status', value)}
              options={[
                { value: 'all', label: `${copy.filters.statusLabel}: ${copy.filters.all}` },
                ...STATUS_OPTIONS.filter((s) => s !== 'all').map((status) => ({
                  value: status,
                  label: copy.getStatusLabel(status),
                })),
              ]}
            />
            {side === 'app' ? (
              <SelectDropdown
                size="sm"
                className={
                  urlState.filters.family !== DEFAULT_FILTERS.family
                    ? 'console-toolbar-select is-active'
                    : 'console-toolbar-select'
                }
                value={urlState.filters.family}
                ariaLabel={copy.filters.familyLabel}
                onChange={(value) => urlState.setFilter('family', value)}
                options={[
                  { value: 'all', label: `${copy.filters.familyLabel}: ${copy.filters.all}` },
                  { value: 'outlook', label: copy.familyLabels.outlook },
                  { value: 'gmail', label: copy.familyLabels.gmail },
                ]}
              />
            ) : (
              <SelectDropdown
                size="sm"
                className={
                  urlState.filters.origin !== DEFAULT_FILTERS.origin
                    ? 'console-toolbar-select is-active'
                    : 'console-toolbar-select'
                }
                value={urlState.filters.origin}
                ariaLabel={copy.filters.originLabel}
                onChange={(value) => urlState.setFilter('origin', value)}
                options={[
                  { value: 'all', label: `${copy.filters.originLabel}: ${copy.filters.all}` },
                  { value: 'manual', label: copy.originLabels.manual },
                  { value: 'system', label: copy.originLabels.system },
                ]}
              />
            )}
          </div>
        }
        hasActiveFilters={hasActiveFilters}
        onReset={handleResetAll}
        resetLabel={copy.filters.reset}
        stats={statItems}
        statsAriaLabel={pageCopy.statsAria}
        statsUnavailable={statsUnavailable}
        statsUnavailableLabel={copy.stats.unavailable}
        statsExtra={
          connectionState === 'live' ? (
            <span
              className="inline-flex items-center gap-1 text-[11px] text-[var(--muted)]"
              data-task-stream-state="live"
            >
              <span className="inline-block h-1.5 w-1.5 rounded-full bg-emerald-500" aria-hidden="true" />
              <span>{copy.stream.live}</span>
            </span>
          ) : connectionState === 'reconnecting' ? (
            <span
              className="inline-flex items-center gap-1 text-[11px] text-amber-600 dark:text-amber-400"
              data-task-stream-state="reconnecting"
            >
              <AlertTriangle size={11} aria-hidden="true" />
              <span>{copy.stream.reconnecting}</span>
            </span>
          ) : null
        }
        refreshing={isRefreshing}
        sortControl={
          <div className="inline-flex items-center gap-1">
            <SelectDropdown
              size="sm"
              align="end"
              className={`console-toolbar-select${isNonDefaultSort ? ' is-active' : ''}`}
              value={sortKey}
              ariaLabel={copy.filters.sortAria}
              onChange={(next) => {
                const nextKey: TaskSortKey = SORT_KEYS.includes(next as TaskSortKey)
                  ? (next as TaskSortKey)
                  : 'accepted_at';
                urlState.setSort(nextKey, 'desc', { resetPage: true });
              }}
              options={[
                { value: 'accepted_at', label: copy.filters.sortAcceptedAt },
                { value: 'updated_at', label: copy.filters.sortUpdatedAt },
                { value: 'status', label: copy.filters.sortStatus },
              ]}
            />
            <button
              type="button"
              data-sort-direction-toggle="true"
              data-direction={urlState.direction}
              className={`inline-flex h-7 w-7 items-center justify-center rounded-[0.45rem] border bg-[var(--panel)] transition-colors hover:text-[var(--foreground)] ${
                isNonDefaultSort
                  ? 'border-[var(--accent)] text-[var(--accent)]'
                  : 'border-[var(--border)] text-[var(--muted)]'
              }`}
              title={
                urlState.direction === 'asc'
                  ? copy.filters.sortAscTitle
                  : copy.filters.sortDescTitle
              }
              aria-label={
                urlState.direction === 'asc'
                  ? copy.filters.sortToDescAria
                  : copy.filters.sortToAscAria
              }
              onClick={() => {
                const nextDirection = urlState.direction === 'asc' ? 'desc' : 'asc';
                urlState.setSort(sortKey, nextDirection, { resetPage: true });
              }}
            >
              {urlState.direction === 'asc' ? (
                <ArrowUpNarrowWide size={14} aria-hidden="true" />
              ) : (
                <ArrowDownWideNarrow size={14} aria-hidden="true" />
              )}
            </button>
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
            emptyLabel={text.common.noToggleColumns}
          />
        }
        onRefresh={() => {
          void tasksQuery.refetch();
        }}
        refreshDisabled={tasksQuery.isLoading}
        refreshLabel={copy.filters.refresh}
      />

      <div className="console-list-table-box">
        <DataTable
          ariaLabel={pageCopy.tableAria}
          density={viewPrefs.density}
          columnOrder={viewPrefs.columnOrder}
          columnWidths={viewPrefs.columnWidths}
          hiddenColumnKeys={viewPrefs.hiddenColumnKeys}
          onHiddenColumnKeysChange={viewPrefs.setHiddenColumnKeys}
          hiddenLabel={text.common.noColumnsSelected}
          showAllColumnsLabel={text.common.showAllColumns}
          sortState={tableSortState}
          onSortChange={(nextSort) => {
            const mapped = COLUMN_KEY_TO_SORT_KEY[nextSort.key];
            if (!mapped) return;
            const nextDirection = mapped === sortKey ? nextSort.direction : 'desc';
            urlState.setSort(mapped, nextDirection, { resetPage: true });
          }}
          columns={columns}
          rows={rows}
          loading={tasksQuery.isLoading && !tasksQuery.data}
          refreshing={isRefreshing}
          error={tasksQuery.isError}
          errorLabel={
            tasksQuery.error instanceof Error
              ? tasksQuery.error.message
              : text.common.errorOccurred
          }
          retryLabel={text.common.retry}
          onRetry={() => {
            void tasksQuery.refetch();
          }}
          retryPending={tasksQuery.isFetching}
          emptyIcon={
            side === 'admin' ? (
              <ListChecks size={20} aria-hidden="true" />
            ) : (
              <Inbox size={20} aria-hidden="true" />
            )
          }
          emptyLabel={pageCopy.emptyTitle}
          emptyDescription={pageCopy.emptyDescription}
        />

        <PaginationControls
          page={effectivePage}
          totalPages={effectiveTotalPages}
          totalItems={effectiveTotalItems}
          rowsPerPage={urlState.pageSize}
          rowsPerPageOptions={STANDARD_PAGE_SIZE_OPTIONS}
          disabled={tasksQuery.isLoading || tasksQuery.isError}
          onPageChange={(nextPage) => urlState.setPage(nextPage)}
          onRowsPerPageChange={(nextPageSize) => urlState.setPageSize(nextPageSize)}
        />
      </div>

      <TaskDetailDrawer
        side={side}
        taskRef={selectedTaskRef}
        userId={userId}
        authzScope={authzScope}
        enabled
        onClose={closeTaskDrawer}
        onNavigate={handleNavigateToPath}
        onRevokedClose={() => {
          void queryClient.invalidateQueries({ queryKey: queryKeys.admin.tasksRoot });
        }}
      />
    </div>
  );
}
