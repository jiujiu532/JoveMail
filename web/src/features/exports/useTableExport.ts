import { useQueryClient } from '@tanstack/react-query';
import { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import { toast } from 'sonner';
import { ApiError, isClientVersionMismatchError } from '../../api';
import { useSessionUser } from '../../hooks/useSessionUser';
import { queryKeys } from '../../lib/queryKeys';
import { useAppStore } from '../../store';
import { canExportAdminResource } from '../admin/permissions';
import { submitConsoleExport } from './api';
import { resolveExportColumns } from './columns';
import { useExportCopy } from './copy';
import type { ExportHistoryDrawerProps } from './ExportHistoryDrawer';
import type { ExportSplitButtonProps } from './ExportSplitButton';
import {
  getAdminPermissionForExportResource,
  getExportSideForResource,
  type ConsoleExportFormat,
  type ConsoleExportResource,
  type ConsoleExportScopeMode,
  type ConsoleExportSide,
  type ConsoleExportSortDirection,
} from './types';

export type TableExportQueryMeta = {
  page?: number;
  perPage?: number;
  sort?: string;
  direction?: ConsoleExportSortDirection;
};

export type UseTableExportOptions = {
  /** 规范数据集 ID（7 选 1） */
  resource: ConsoleExportResource;
  /** 当前列顺序（来自 useTableViewPreferences().columnOrder） */
  columnOrder: readonly string[];
  /** 当前隐藏列（来自 useTableViewPreferences().hiddenColumnKeys） */
  hiddenColumnKeys: readonly string[] | ReadonlySet<string>;
  /** 前端列 key → 后端规范导出列名映射（仅登记允许导出的业务列） */
  columnKeyMap: Readonly<Record<string, string | null | undefined>>;
  /** 已生效查询筛选条件快照（严禁传入未提交草稿） */
  getFilters?: () => Record<string, unknown> | undefined;
  /** 当前分页与排序快照 */
  getQueryMeta?: () => TableExportQueryMeta | undefined;
  /** 当前页已勾选的稳定 ID 列表（仅 selected 模式提交） */
  selectedIds?: readonly (string | number)[];
  /** 跨页匹配总数（未就绪或加载失败传 null） */
  matchingCount: number | null;
  /** Q7 缺词/范围未确认暂停态 */
  scopeActionsPaused?: boolean;
  /** 可选权限覆写（默认管理端由 canExportAdminResource 推导，个人端要求已登录启用） */
  canExportOverride?: boolean;
  /** 可选任务中心导航回调（默认走 useAppStore.getState().navigatePath） */
  onNavigateTasks?: (path: string) => void;
};

export type UseTableExportResult = {
  side: ConsoleExportSide;
  resource: ConsoleExportResource;
  canExport: boolean;
  exportColumns: string[];
  submitting: boolean;
  historyOpen: boolean;
  openHistory: () => void;
  closeHistory: () => void;
  triggerExport: (scopeMode: ConsoleExportScopeMode, format: ConsoleExportFormat) => Promise<void>;
  exportMatching: (format: ConsoleExportFormat) => Promise<void>;
  exportSelected: (format: ConsoleExportFormat) => Promise<void>;
  toolbarButtonProps: ExportSplitButtonProps;
  dockButtonProps: ExportSplitButtonProps;
  historyDrawerProps: ExportHistoryDrawerProps;
};

/**
 * 统一工作台表格导出编排 Hook：
 * - 基于 `useSessionUser()` 实时计算权限门禁，零 `No queryFn` 噪音；
 * - 经 `resolveExportColumns` 严格按可见业务列顺序组装 `columns`（隐藏列不出现、空列禁用）；
 * - 自动分流同步 `200` 直下（不自动打开抽屉）与异步 `202` 后台任务（toast 附「查看导出记录」与「前往任务中心」）；
 * - 统一产出工具栏分体按钮、底部勾选分体按钮与导出记录抽屉的绑定属性。
 */
export function useTableExport({
  resource,
  columnOrder,
  hiddenColumnKeys,
  columnKeyMap,
  getFilters,
  getQueryMeta,
  selectedIds,
  matchingCount,
  scopeActionsPaused = false,
  canExportOverride,
  onNavigateTasks,
}: UseTableExportOptions): UseTableExportResult {
  const sessionUser = useSessionUser();
  const queryClient = useQueryClient();
  const copy = useExportCopy();

  const [submitting, setSubmitting] = useState(false);
  const [historyOpen, setHistoryOpen] = useState(false);
  const submittingRef = useRef(false);

  const side = getExportSideForResource(resource);
  const sourcePermission = getAdminPermissionForExportResource(resource);
  const sessionUserId = sessionUser?.id;

  const canExport = useMemo(() => {
    if (canExportOverride !== undefined) return canExportOverride;
    if (side === 'admin') {
      return sourcePermission !== null && canExportAdminResource(sessionUser, sourcePermission);
    }
    return Boolean(sessionUser && sessionUser.enabled);
  }, [canExportOverride, sessionUser, side, sourcePermission]);

  // 管理端动态失权时自动收起已打开的导出记录抽屉
  useEffect(() => {
    if (!canExport && historyOpen) {
      setHistoryOpen(false);
    }
  }, [canExport, historyOpen]);

  const exportColumns = useMemo(
    () => resolveExportColumns(columnOrder, hiddenColumnKeys, columnKeyMap),
    [columnOrder, hiddenColumnKeys, columnKeyMap]
  );

  const normalizedSelectedIds = useMemo(() => {
    if (!selectedIds || selectedIds.length === 0) return [];
    const seen = new Set<string>();
    const list: string[] = [];
    for (const raw of selectedIds) {
      const id = String(raw).trim();
      if (!id || seen.has(id)) continue;
      seen.add(id);
      list.push(id);
    }
    return list;
  }, [selectedIds]);

  const navigateTasks = useCallback(
    (path: string) => {
      if (onNavigateTasks) {
        onNavigateTasks(path);
      } else {
        useAppStore.getState().navigatePath(path);
      }
    },
    [onNavigateTasks]
  );

  const openHistory = useCallback(() => {
    if (!canExport) return;
    setHistoryOpen(true);
  }, [canExport]);

  const closeHistory = useCallback(() => {
    setHistoryOpen(false);
  }, []);

  const triggerExport = useCallback(
    async (scopeMode: ConsoleExportScopeMode, format: ConsoleExportFormat) => {
      if (!canExport || submittingRef.current || scopeActionsPaused) return;
      if (exportColumns.length === 0) return;

      if (scopeMode === 'matching') {
        if (matchingCount === null || matchingCount <= 0) return;
      } else if (normalizedSelectedIds.length === 0) {
        return;
      }

      submittingRef.current = true;
      setSubmitting(true);

      try {
        const filters = getFilters?.();
        const queryMeta = getQueryMeta?.();
        const result = await submitConsoleExport(side, {
          resource,
          scope_mode: scopeMode,
          filters,
          page: queryMeta?.page,
          per_page: queryMeta?.perPage,
          sort: queryMeta?.sort,
          direction: queryMeta?.direction,
          columns: exportColumns,
          format,
          ...(scopeMode === 'selected' ? { selected_ids: normalizedSelectedIds } : {}),
        });

        if (result.mode === 'sync') {
          // 同步 200 直下：不自动打开导出记录抽屉
          toast.success(copy.toasts.syncDownloadSuccess(result.filename));
          return;
        }

        // 异步 202 后台受理：刷新记录缓存，并展示带双动作按钮的 toast
        const rootKey =
          side === 'admin'
            ? queryKeys.admin.exportsRoot
            : queryKeys.exports.listRoot(sessionUserId);
        void queryClient.invalidateQueries({ queryKey: rootKey });

        const baseTasksPath = side === 'admin' ? '/admin/tasks' : '/app/tasks';
        const tasksPath = result.accepted.task_ref
          ? `${baseTasksPath}?task_ref=${encodeURIComponent(result.accepted.task_ref)}`
          : baseTasksPath;
        // 拆出导出职责且节点暂离线时，受理快照已锁定，仅提示等待节点恢复后自动开始（不暴露拓扑）
        const isWaitingWorker = result.accepted.status === 'waiting_worker';
        toast.success(
          isWaitingWorker ? copy.toasts.asyncWaitingWorkerTitle : copy.toasts.asyncAcceptedTitle,
          {
            description: isWaitingWorker
              ? copy.toasts.asyncWaitingWorkerDescription(result.accepted.row_count)
              : copy.toasts.asyncAcceptedDescription(result.accepted.row_count),
            duration: 8000,
            action: {
              label: copy.toasts.viewHistoryAction,
              onClick: () => {
                setHistoryOpen(true);
              },
            },
            cancel: {
              label: copy.toasts.goToTasksAction,
              onClick: () => {
                navigateTasks(tasksPath);
              },
            },
          }
        );
      } catch (error) {
        if (isClientVersionMismatchError(error)) {
          toast.error(error.message);
          return;
        }
        if (error instanceof ApiError) {
          const mappedReason = error.code ? copy.getReasonLabel(error.code) : '';
          const message =
            mappedReason && mappedReason !== error.code
              ? mappedReason
              : error.message || copy.toasts.submitFailed;
          toast.error(message);
          return;
        }
        toast.error(
          error instanceof Error && error.message ? error.message : copy.toasts.submitFailed
        );
      } finally {
        submittingRef.current = false;
        setSubmitting(false);
      }
    },
    [
      canExport,
      copy,
      exportColumns,
      getFilters,
      getQueryMeta,
      matchingCount,
      navigateTasks,
      normalizedSelectedIds,
      queryClient,
      resource,
      scopeActionsPaused,
      sessionUserId,
      side,
    ]
  );

  const exportMatching = useCallback(
    (format: ConsoleExportFormat) => triggerExport('matching', format),
    [triggerExport]
  );

  const exportSelected = useCallback(
    (format: ConsoleExportFormat) => triggerExport('selected', format),
    [triggerExport]
  );

  const toolbarButtonProps: ExportSplitButtonProps = useMemo(
    () => ({
      variant: 'toolbar',
      scopeMode: 'matching',
      count: matchingCount,
      columns: exportColumns,
      submitting,
      scopeActionsPaused,
      canExport,
      onExport: (format) => {
        void exportMatching(format);
      },
      onOpenHistory: openHistory,
    }),
    [
      canExport,
      exportColumns,
      exportMatching,
      matchingCount,
      openHistory,
      scopeActionsPaused,
      submitting,
    ]
  );

  const dockButtonProps: ExportSplitButtonProps = useMemo(
    () => ({
      variant: 'dock',
      scopeMode: 'selected',
      count: normalizedSelectedIds.length,
      columns: exportColumns,
      submitting,
      scopeActionsPaused,
      canExport,
      onExport: (format) => {
        void exportSelected(format);
      },
    }),
    [
      canExport,
      exportColumns,
      exportSelected,
      normalizedSelectedIds.length,
      scopeActionsPaused,
      submitting,
    ]
  );

  const historyDrawerProps: ExportHistoryDrawerProps = useMemo(
    () => ({
      open: historyOpen,
      side,
      currentResource: resource,
      sourcePermission: sourcePermission ?? undefined,
      onClose: closeHistory,
      onNavigateTasks: navigateTasks,
    }),
    [closeHistory, historyOpen, navigateTasks, resource, side, sourcePermission]
  );

  return {
    side,
    resource,
    canExport,
    exportColumns,
    submitting,
    historyOpen,
    openHistory,
    closeHistory,
    triggerExport,
    exportMatching,
    exportSelected,
    toolbarButtonProps,
    dockButtonProps,
    historyDrawerProps,
  };
}
