import { useQuery, useQueryClient } from '@tanstack/react-query';
import {
  AlertTriangle,
  ArrowUpRight,
  Download,
  FileSpreadsheet,
  RefreshCw,
  X,
} from 'lucide-react';
import { useEffect, useId, useMemo, useRef, useState } from 'react';
import { toast } from 'sonner';
import { ApiError } from '../../api';
import { DialogShell, EmptyState, LoadingState } from '../../components/shared';
import { Badge, Button } from '../../components/ui';
import { useAuthzGeneration, useSessionUser } from '../../hooks/useSessionUser';
import { buildUserAuthzSnapshot } from '../../lib/authzGeneration';
import { queryKeys } from '../../lib/queryKeys';
import { useAppStore } from '../../store';
import {
  canExportAdminResource,
  hasAdminPermission,
  type BusinessAdminPermission,
} from '../admin/permissions';
import { downloadConsoleExport, listConsoleExports } from './api';
import {
  exportFileStatusBadgeVariant,
  exportStatusBadgeVariant,
  formatExportDateTime,
  formatExportFileSize,
  useExportCopy,
} from './copy';
import {
  getAdminPermissionForExportResource,
  type ConsoleExportFileStatus,
  type ConsoleExportRecord,
  type ConsoleExportResource,
  type ConsoleExportSide,
} from './types';
import '../../styles/data-workspace.css';

const EXPORT_HISTORY_PAGE_SIZE = 20;

type ExportHistoryFilterMode = 'current' | 'all';

export type ExportHistoryDrawerProps = {
  open: boolean;
  side: ConsoleExportSide;
  /** 当前工作台对应的规范数据集 ID；传入时默认按「仅当前列表」过滤，可切换「全部导出」 */
  currentResource?: ConsoleExportResource;
  /** 可选显式指定管理端源模块权限（默认自动从 currentResource 推导） */
  sourcePermission?: BusinessAdminPermission;
  onClose: () => void;
  /** 点击「前往任务中心」回调（默认调用 useAppStore.getState().navigatePath） */
  onNavigateTasks?: (path: string) => void;
  /** 管理端失权自动关闭时的可选通知回调 */
  onRevokedClose?: () => void;
};

function isInaccessibleStatus(error: unknown): boolean {
  if (error instanceof ApiError) {
    return error.status === 403 || error.status === 404;
  }
  if (error && typeof error === 'object' && 'status' in error) {
    const status = (error as { status?: unknown }).status;
    return status === 403 || status === 404;
  }
  return false;
}

function isExportExpiredByClock(expiresAt: string | null | undefined): boolean {
  if (!expiresAt) return false;
  const parsed = Date.parse(expiresAt);
  return !Number.isNaN(parsed) && parsed <= Date.now();
}

function resolveEffectiveFileStatus(record: ConsoleExportRecord): ConsoleExportFileStatus {
  if (record.file_status === 'ready' && isExportExpiredByClock(record.expires_at)) {
    return 'expired';
  }
  return record.file_status;
}

/**
 * 统一快照导出记录抽屉（app / admin 两面隔离，复用共享展示容器）：
 * - 支持在「仅当前列表」与「全部导出」间切换；
 * - 任务状态与文件状态独立展示（过期/撤权不篡改任务已完成状态）；
 * - 仅 `record.downloadable && record.file_status === 'ready'` 启用下载按钮；
 * - 下载遇 `410/403/404` 自动失效导出列表缓存以同步最新状态；
 * - 管理端实时监测权限撤销（`exports` 或源模块权限丢失，或服务端 403/404），自动关闭并清理缓存。
 */
export function ExportHistoryDrawer({
  open,
  side,
  currentResource,
  sourcePermission,
  onClose,
  onNavigateTasks,
  onRevokedClose,
}: ExportHistoryDrawerProps) {
  const language = useAppStore((state) => state.language);
  const copy = useExportCopy();
  const queryClient = useQueryClient();
  const sessionUser = useSessionUser();
  const authzState = useAuthzGeneration();
  const titleId = useId();

  const [filterMode, setFilterMode] = useState<ExportHistoryFilterMode>(
    currentResource ? 'current' : 'all'
  );
  const [page, setPage] = useState(1);
  const [downloadingId, setDownloadingId] = useState<string | null>(null);
  const [revokedByServer, setRevokedByServer] = useState(false);
  const revokedClosedRef = useRef(false);

  // 每次打开抽屉或切换来源表时，重置回默认筛选与第 1 页
  useEffect(() => {
    if (!open) {
      revokedClosedRef.current = false;
      setRevokedByServer(false);
      return;
    }
    setRevokedByServer(false);
    setFilterMode(currentResource ? 'current' : 'all');
    setPage(1);
  }, [currentResource, open]);

  const effectiveSourcePerm = useMemo(
    () =>
      sourcePermission ??
      (currentResource ? getAdminPermissionForExportResource(currentResource) : null),
    [currentResource, sourcePermission]
  );

  // 管理端必须持续持有 exports 权限；按当前表查看时同时要求持有源模块权限
  const hasAccess = useMemo(() => {
    if (side === 'app') {
      return Boolean(sessionUser && sessionUser.enabled);
    }
    if (effectiveSourcePerm) {
      return canExportAdminResource(sessionUser, effectiveSourcePerm);
    }
    return hasAdminPermission(sessionUser, 'exports');
  }, [effectiveSourcePerm, sessionUser, side]);

  const userId = sessionUser?.id ?? null;
  const authzScope =
    authzState.snapshot?.signature ??
    buildUserAuthzSnapshot(sessionUser)?.signature ??
    'anon';

  const activeResource = filterMode === 'current' ? currentResource : undefined;

  const queryKey = useMemo(
    () =>
      side === 'admin'
        ? queryKeys.admin.exports(userId, authzScope, {
            resource: activeResource,
            page,
            perPage: EXPORT_HISTORY_PAGE_SIZE,
          })
        : queryKeys.exports.list(userId, {
            resource: activeResource,
            page,
            perPage: EXPORT_HISTORY_PAGE_SIZE,
          }),
    [activeResource, authzScope, page, side, userId]
  );

  const listQuery = useQuery({
    queryKey,
    enabled: open && hasAccess && !revokedByServer,
    retry: false,
    queryFn: ({ signal }) =>
      listConsoleExports(
        side,
        {
          resource: activeResource,
          page,
          perPage: EXPORT_HISTORY_PAGE_SIZE,
        },
        signal
      ),
  });

  // 管理端客户端授权快照失权时自动关闭抽屉并清掉 admin-exports 缓存
  useEffect(() => {
    if (!open || side !== 'admin' || hasAccess) return;
    if (revokedClosedRef.current) return;
    revokedClosedRef.current = true;
    void queryClient.cancelQueries({ queryKey: queryKeys.admin.exportsRoot });
    queryClient.removeQueries({ queryKey: queryKeys.admin.exportsRoot });
    onRevokedClose?.();
    onClose();
  }, [hasAccess, onClose, onRevokedClose, open, queryClient, side]);

  // 管理端查询遇服务端 403/404 动态撤权时自动关闭抽屉并彻底清理缓存
  useEffect(() => {
    if (!open || side !== 'admin' || !listQuery.isError) return;
    if (!isInaccessibleStatus(listQuery.error)) return;
    if (revokedClosedRef.current) return;
    revokedClosedRef.current = true;
    setRevokedByServer(true);
    void queryClient.cancelQueries({ queryKey: queryKeys.admin.exportsRoot });
    queryClient.removeQueries({ queryKey: queryKeys.admin.exportsRoot });
    onRevokedClose?.();
    onClose();
  }, [listQuery.error, listQuery.isError, onClose, onRevokedClose, open, queryClient, side]);

  // 服务端撤权禁查态落地后补清一次缓存，避免活跃观察者在父组件更新 open 前重建缓存项或重复请求
  useEffect(() => {
    if (!revokedByServer || side !== 'admin') return;
    void queryClient.cancelQueries({ queryKey: queryKeys.admin.exportsRoot });
    queryClient.removeQueries({ queryKey: queryKeys.admin.exportsRoot });
  }, [queryClient, revokedByServer, side]);

  const invalidateExportsAndTasks = () => {
    if (side === 'admin') {
      void queryClient.invalidateQueries({ queryKey: queryKeys.admin.exportsRoot });
      void queryClient.invalidateQueries({ queryKey: queryKeys.admin.tasksRoot });
    } else {
      void queryClient.invalidateQueries({ queryKey: queryKeys.exports.listRoot(userId) });
      void queryClient.invalidateQueries({ queryKey: queryKeys.tasks.listRoot(userId) });
      void queryClient.invalidateQueries({ queryKey: queryKeys.tasks.detailRoot(userId) });
    }
  };

  const handleDownload = async (record: ConsoleExportRecord) => {
    const effectiveFileStatus = resolveEffectiveFileStatus(record);
    if (!record.downloadable || effectiveFileStatus !== 'ready') {
      if (record.downloadable && record.file_status === 'ready' && effectiveFileStatus === 'expired') {
        toast.error(copy.toasts.fileExpired);
        invalidateExportsAndTasks();
      }
      return;
    }
    if (downloadingId !== null) return;

    setDownloadingId(record.export_id);
    try {
      const result = await downloadConsoleExport(side, record.export_id, {
        fallbackFilename: record.artifact_filename || `${record.resource}.${record.format}`,
      });
      toast.success(copy.toasts.downloadSuccess(result.filename));
    } catch (error) {
      if (error instanceof ApiError) {
        if (error.status === 410) {
          toast.error(copy.toasts.fileExpired);
          invalidateExportsAndTasks();
          return;
        }
        if (error.status === 403 || error.status === 404) {
          toast.error(copy.toasts.downloadRevoked);
          invalidateExportsAndTasks();
          return;
        }
        toast.error(error.message || copy.toasts.downloadFailed);
        return;
      }
      toast.error(error instanceof Error && error.message ? error.message : copy.toasts.downloadFailed);
    } finally {
      setDownloadingId(null);
    }
  };

  const handleGoToTasks = () => {
    const targetPath = side === 'admin' ? '/admin/tasks' : '/app/tasks';
    onClose();
    if (onNavigateTasks) {
      onNavigateTasks(targetPath);
    } else {
      useAppStore.getState().navigatePath(targetPath);
    }
  };

  const getDownloadDisabledTitle = (
    record: ConsoleExportRecord,
    effectiveFileStatus: ConsoleExportFileStatus
  ): string | undefined => {
    if (record.downloadable && effectiveFileStatus === 'ready') return undefined;
    if (effectiveFileStatus === 'expired') return copy.drawer.downloadDisabledExpired;
    if (effectiveFileStatus === 'revoked') return copy.drawer.downloadDisabledRevoked;
    return copy.drawer.downloadDisabledNotReady;
  };

  const pageData = listQuery.data;
  const items = pageData?.items ?? [];
  const totalPages = Math.max(1, pageData?.total_pages ?? 1);
  const totalCount = pageData?.total ?? 0;

  return (
    <DialogShell
      open={open && (side !== 'admin' || (hasAccess && !revokedByServer))}
      onClose={onClose}
      titleId={titleId}
      className="modal-panel w-full max-w-3xl"
      backdropClassName="modal-backdrop"
      style={{ maxHeight: 'min(92dvh, 54rem)' }}
    >
      <div className="grid gap-4" data-export-history-drawer={side}>
        {/* 抽屉顶栏 */}
        <div className="flex items-start justify-between gap-3 border-b border-[var(--border)] pb-3">
          <div className="min-w-0 grid gap-1">
            <div className="flex flex-wrap items-center gap-2">
              <h2 id={titleId} className="text-base font-semibold text-[var(--foreground)] m-0">
                {copy.drawer.title}
              </h2>
              {currentResource && filterMode === 'current' ? (
                <Badge variant="outline" size="sm">
                  {copy.getResourceLabel(currentResource)}
                </Badge>
              ) : null}
            </div>
            <p className="text-xs text-[var(--muted)] m-0">{copy.drawer.subtitle}</p>
          </div>
          <button
            type="button"
            className="icon-btn shrink-0"
            aria-label={copy.drawer.close}
            title={copy.drawer.close}
            onClick={onClose}
          >
            <X size={16} aria-hidden="true" />
          </button>
        </div>

        {/* 范围切换与快捷操作栏 */}
        <div className="flex flex-wrap items-center justify-between gap-2">
          {currentResource ? (
            <div
              className="dwb-export-history-filter"
              role="group"
              aria-label={copy.drawer.title}
            >
              <button
                type="button"
                className="dwb-export-history-filter-btn"
                data-export-filter="current"
                aria-pressed={filterMode === 'current'}
                onClick={() => {
                  setFilterMode('current');
                  setPage(1);
                }}
              >
                {copy.drawer.filterCurrent}
              </button>
              <button
                type="button"
                className="dwb-export-history-filter-btn"
                data-export-filter="all"
                aria-pressed={filterMode === 'all'}
                onClick={() => {
                  setFilterMode('all');
                  setPage(1);
                }}
              >
                {copy.drawer.filterAll}
              </button>
            </div>
          ) : (
            <span className="text-xs text-[var(--muted)]">{copy.drawer.filterAll}</span>
          )}

          <div className="flex flex-wrap items-center gap-2">
            <Button
              type="button"
              variant="secondary"
              size="sm"
              data-export-go-tasks="true"
              onClick={handleGoToTasks}
            >
              <span>{copy.drawer.goToTasks}</span>
              <ArrowUpRight size={13} aria-hidden="true" />
            </Button>
            <Button
              type="button"
              variant="secondary"
              size="sm"
              disabled={listQuery.isFetching}
              onClick={() => {
                void listQuery.refetch();
              }}
            >
              <RefreshCw
                size={13}
                className={listQuery.isFetching ? 'animate-spin' : undefined}
                aria-hidden="true"
              />
              <span>{copy.drawer.refresh}</span>
            </Button>
          </div>
        </div>

        {/* 内容主区 */}
        {listQuery.isLoading ? (
          <LoadingState label={copy.drawer.loading} />
        ) : listQuery.isError ? (
          <EmptyState
            tone="error"
            icon={<AlertTriangle size={20} aria-hidden="true" />}
            label={copy.drawer.loadErrorTitle}
            description={
              listQuery.error instanceof Error
                ? listQuery.error.message
                : copy.drawer.loadErrorTitle
            }
            action={
              <Button
                type="button"
                variant="secondary"
                size="sm"
                onClick={() => {
                  void listQuery.refetch();
                }}
              >
                {copy.drawer.retry}
              </Button>
            }
          />
        ) : items.length === 0 ? (
          <EmptyState
            tone="neutral"
            icon={<FileSpreadsheet size={20} aria-hidden="true" />}
            label={copy.drawer.emptyTitle}
            description={copy.drawer.emptyDescription}
          />
        ) : (
          <div className="dwb-export-history-list" data-export-history-list="true">
            {items.map((record) => {
              const effectiveFileStatus = resolveEffectiveFileStatus(record);
              const canDownload = Boolean(record.downloadable && effectiveFileStatus === 'ready');
              const isDownloading = downloadingId === record.export_id;
              const sizeBytes = record.artifact_size_bytes ?? record.file_size_bytes;
              const completedAt = record.completed_at ?? record.finished_at;
              const reasonText = copy.getReasonLabel(record.reason_code);

              return (
                <div
                  key={record.export_id}
                  className="dwb-export-history-row"
                  data-export-record-id={record.export_id}
                  data-export-status={record.status}
                  data-export-file-status={effectiveFileStatus}
                >
                  <div className="dwb-export-history-main">
                    <div className="dwb-export-history-head">
                      <span className="dwb-export-history-resource">
                        {copy.getResourceLabel(record.resource)}
                      </span>
                      <span className="dwb-export-history-format">.{record.format}</span>
                      <Badge
                        variant={exportStatusBadgeVariant(record.status)}
                        size="sm"
                        data-export-task-badge={record.status}
                      >
                        {copy.getStatusLabel(record.status)}
                      </Badge>
                      <Badge
                        variant={exportFileStatusBadgeVariant(effectiveFileStatus)}
                        size="sm"
                        data-export-file-badge={effectiveFileStatus}
                      >
                        {copy.getFileStatusLabel(effectiveFileStatus)}
                      </Badge>
                    </div>

                    <div className="dwb-export-history-meta">
                      <span className="dwb-export-history-meta-item">
                        <span>{copy.drawer.metaRows}:</span>
                        <span className="dwb-export-history-meta-value">
                          {record.row_count.toLocaleString(language)}
                        </span>
                      </span>
                      <span className="dwb-export-history-meta-item">
                        <span>{copy.drawer.metaSize}:</span>
                        <span className="dwb-export-history-meta-value">
                          {formatExportFileSize(sizeBytes, language)}
                        </span>
                      </span>
                      <span className="dwb-export-history-meta-item">
                        <span>{copy.drawer.metaCompletedAt}:</span>
                        <span className="dwb-export-history-meta-value">
                          {formatExportDateTime(completedAt, language)}
                        </span>
                      </span>
                      <span className="dwb-export-history-meta-item">
                        <span>{copy.drawer.metaExpiresAt}:</span>
                        <span className="dwb-export-history-meta-value">
                          {formatExportDateTime(record.expires_at, language)}
                        </span>
                      </span>
                    </div>

                    {reasonText ? (
                      <div className="dwb-export-history-reason">{reasonText}</div>
                    ) : null}
                  </div>

                  <div className="dwb-export-history-actions">
                    <Button
                      type="button"
                      variant={canDownload ? 'primary' : 'secondary'}
                      size="sm"
                      data-export-download={record.export_id}
                      disabled={!canDownload || downloadingId !== null}
                      loading={isDownloading}
                      title={getDownloadDisabledTitle(record, effectiveFileStatus)}
                      onClick={() => {
                        void handleDownload(record);
                      }}
                    >
                      {!isDownloading ? <Download size={13} aria-hidden="true" /> : null}
                      <span>{isDownloading ? copy.drawer.downloading : copy.drawer.download}</span>
                    </Button>
                  </div>
                </div>
              );
            })}
          </div>
        )}

        {/* 底部分页条 */}
        {pageData && totalCount > 0 ? (
          <div className="flex flex-wrap items-center justify-between gap-2 pt-1 text-xs text-[var(--muted)]">
            <span>{copy.drawer.pageSummary(pageData.page, totalPages, totalCount)}</span>
            {totalPages > 1 ? (
              <div className="flex items-center gap-2">
                <Button
                  type="button"
                  variant="secondary"
                  size="sm"
                  disabled={page <= 1 || listQuery.isFetching}
                  onClick={() => setPage((prev) => Math.max(1, prev - 1))}
                >
                  {copy.drawer.prevPage}
                </Button>
                <Button
                  type="button"
                  variant="secondary"
                  size="sm"
                  disabled={page >= totalPages || listQuery.isFetching}
                  onClick={() => setPage((prev) => Math.min(totalPages, prev + 1))}
                >
                  {copy.drawer.nextPage}
                </Button>
              </div>
            ) : null}
          </div>
        ) : null}
      </div>
    </DialogShell>
  );
}
