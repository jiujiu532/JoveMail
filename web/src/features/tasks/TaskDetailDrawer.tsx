import { useEffect, useId, useMemo, useRef, useState } from 'react';
import { useMutation, useQuery, useQueryClient } from '@tanstack/react-query';
import {
  AlertTriangle,
  ArrowUpRight,
  Download,
  Info,
  Loader2,
  ShieldAlert,
  Square,
  X,
} from 'lucide-react';
import { toast } from 'sonner';
import { ApiError } from '../../api';
import { DialogShell, EmptyState } from '../../components/shared';
import { Badge, Button } from '../../components/ui';
import { queryKeys } from '../../lib/queryKeys';
import { useAppStore } from '../../store';
import { downloadConsoleExport } from '../exports/api';
import { fetchAdminTaskDetail, fetchAppTaskDetail, stopConsoleTask } from './api';
import {
  formatTaskDuration,
  formatTaskFileSize,
  formatTaskLocalDateTime,
  taskExportFileStatusBadgeVariant,
  taskStatusBadgeVariant,
  useTaskCenterCopy,
} from './copy';
import { mergeTaskDetail } from './taskMerge';
import type {
  ConsoleTaskDetail,
  TaskBatchReviewDetail,
  TaskDomainCheckDetail,
  TaskExportDetail,
  TaskExportFileStatus,
  TaskRemoteImportDetail,
  TaskRemoteRefreshDetail,
  TaskSide,
} from './types';

export type TaskDetailDrawerProps = {
  side: TaskSide;
  taskRef: string | null;
  userId: number | null;
  authzScope: string;
  enabled?: boolean;
  onClose: () => void;
  onNavigate: (path: string) => void;
  onStopSuccess?: (taskRef: string) => void;
  onRevokedClose?: () => void;
};

const REFRESH_STATE_ORDER = [
  'not_started',
  'running',
  'succeeded',
  'failed',
  'skipped',
  'unknown',
  'canceled',
] as const;

const BATCH_RESULT_ORDER = [
  'total',
  'confirmed',
  'waiting',
  'review',
  'missed',
  'incomplete',
  'stopped',
  'pending',
  'corrected',
] as const;

function asObject(value: unknown): Record<string, unknown> {
  if (value && typeof value === 'object' && !Array.isArray(value)) {
    return value as Record<string, unknown>;
  }
  return {};
}

function asRefreshDetail(detail: unknown): TaskRemoteRefreshDetail {
  const raw = asObject(detail);
  const itemCountsRaw = asObject(raw.item_counts);
  const itemCounts: Record<string, number> = {};
  for (const key of REFRESH_STATE_ORDER) {
    itemCounts[key] = typeof itemCountsRaw[key] === 'number' ? itemCountsRaw[key] : 0;
  }
  return {
    family: typeof raw.family === 'string' ? raw.family : '',
    concurrency: typeof raw.concurrency === 'number' ? raw.concurrency : 0,
    has_persisted_items: Boolean(raw.has_persisted_items),
    request_id: typeof raw.request_id === 'string' ? raw.request_id : undefined,
    item_counts: itemCounts,
    recent_logs: Array.isArray(raw.recent_logs) ? raw.recent_logs : [],
  };
}

function asImportDetail(detail: unknown): TaskRemoteImportDetail {
  const raw = asObject(detail);
  return {
    family: typeof raw.family === 'string' ? raw.family : '',
    verify_live: Boolean(raw.verify_live),
    concurrency: typeof raw.concurrency === 'number' ? raw.concurrency : 0,
    total: typeof raw.total === 'number' ? raw.total : 0,
    processed: typeof raw.processed === 'number' ? raw.processed : 0,
    created: typeof raw.created === 'number' ? raw.created : 0,
    skipped: typeof raw.skipped === 'number' ? raw.skipped : 0,
    rejected: typeof raw.rejected === 'number' ? raw.rejected : 0,
    degraded: typeof raw.degraded === 'number' ? raw.degraded : 0,
    storage_stopped: typeof raw.storage_stopped === 'number' ? raw.storage_stopped : 0,
    failed: typeof raw.failed === 'number' ? raw.failed : 0,
    resumable: Boolean(raw.resumable),
    resubmit_hint_code:
      typeof raw.resubmit_hint_code === 'string' ? raw.resubmit_hint_code : '',
    recent_logs: Array.isArray(raw.recent_logs) ? raw.recent_logs : [],
  };
}

function asBatchReviewDetail(detail: unknown): TaskBatchReviewDetail {
  const raw = asObject(detail);
  const resultCountsRaw = asObject(raw.result_counts);
  const resultCounts: Record<string, number> = {};
  for (const key of BATCH_RESULT_ORDER) {
    resultCounts[key] = typeof resultCountsRaw[key] === 'number' ? resultCountsRaw[key] : 0;
  }
  return {
    mode: typeof raw.mode === 'string' ? raw.mode : '',
    duration_minutes: typeof raw.duration_minutes === 'number' ? raw.duration_minutes : 0,
    round_id: typeof raw.round_id === 'number' ? raw.round_id : null,
    check_until: typeof raw.check_until === 'string' ? raw.check_until : null,
    result_counts: resultCounts,
    rounds: Array.isArray(raw.rounds) ? raw.rounds : [],
  };
}

function asDomainCheckDetail(detail: unknown): TaskDomainCheckDetail {
  const raw = asObject(detail);
  return {
    trigger: typeof raw.trigger === 'string' ? raw.trigger : '',
    origin: typeof raw.origin === 'string' ? raw.origin : '',
    total: typeof raw.total === 'number' ? raw.total : 0,
    checked: typeof raw.checked === 'number' ? raw.checked : 0,
    passed: typeof raw.passed === 'number' ? raw.passed : 0,
    failed: typeof raw.failed === 'number' ? raw.failed : 0,
    recent_records: Array.isArray(raw.recent_records) ? raw.recent_records : [],
  };
}

const VALID_EXPORT_FILE_STATUSES = new Set<TaskExportFileStatus>([
  'ready',
  'expired',
  'revoked',
  'unavailable',
  'none',
]);

function parseExportFileStatus(
  value: unknown,
  fallback?: TaskExportFileStatus
): TaskExportFileStatus {
  if (typeof value === 'string' && VALID_EXPORT_FILE_STATUSES.has(value as TaskExportFileStatus)) {
    return value as TaskExportFileStatus;
  }
  if (fallback && VALID_EXPORT_FILE_STATUSES.has(fallback)) {
    return fallback;
  }
  return 'none';
}

function isExportExpiredByClock(expiresAt: string | null | undefined): boolean {
  if (!expiresAt) return false;
  const ms = Date.parse(expiresAt);
  return !Number.isNaN(ms) && ms <= Date.now();
}

function resolveEffectiveExportFileStatus(
  fileStatus: TaskExportFileStatus,
  expiresAt: string | null | undefined
): TaskExportFileStatus {
  if (fileStatus === 'ready' && isExportExpiredByClock(expiresAt)) {
    return 'expired';
  }
  return fileStatus;
}

function asExportDetail(task: ConsoleTaskDetail): TaskExportDetail {
  const raw = asObject(task.detail);
  const exportIdRaw = raw.export_id;
  const exportId =
    typeof exportIdRaw === 'string' && exportIdRaw.trim()
      ? exportIdRaw.trim()
      : typeof exportIdRaw === 'number' && Number.isFinite(exportIdRaw)
        ? String(exportIdRaw)
        : String(task.source_id);

  const dataset =
    typeof raw.dataset === 'string' && raw.dataset.trim()
      ? raw.dataset.trim()
      : typeof raw.resource === 'string' && raw.resource.trim()
        ? raw.resource.trim()
        : task.dataset ?? '';

  const format =
    typeof raw.format === 'string' && raw.format.trim()
      ? raw.format.trim()
      : task.format ?? '';

  const scopeMode = typeof raw.scope_mode === 'string' ? raw.scope_mode.trim() : '';

  const rowCount =
    typeof raw.row_count === 'number' && Number.isFinite(raw.row_count)
      ? raw.row_count
      : task.total;

  const writtenRows =
    typeof raw.written_rows === 'number' && Number.isFinite(raw.written_rows)
      ? raw.written_rows
      : task.processed;

  const fileStatus = parseExportFileStatus(raw.file_status, task.file_status);

  const artifactFilename =
    typeof raw.artifact_filename === 'string' && raw.artifact_filename.trim()
      ? raw.artifact_filename.trim()
      : task.artifact_filename;

  const artifactSizeBytes =
    typeof raw.artifact_size_bytes === 'number' && Number.isFinite(raw.artifact_size_bytes)
      ? raw.artifact_size_bytes
      : typeof raw.file_size_bytes === 'number' && Number.isFinite(raw.file_size_bytes)
        ? raw.file_size_bytes
        : task.artifact_size_bytes;

  const retentionHours =
    typeof raw.retention_hours === 'number' && Number.isFinite(raw.retention_hours)
      ? raw.retention_hours
      : undefined;

  const expiresAt =
    typeof raw.expires_at === 'string'
      ? raw.expires_at
      : raw.expires_at === null
        ? null
        : (task.expires_at ?? null);

  const downloadPath =
    typeof raw.download_path === 'string' && raw.download_path.trim()
      ? raw.download_path.trim()
      : task.download_path;

  const reasonCode =
    typeof raw.reason_code === 'string' && raw.reason_code.trim()
      ? raw.reason_code.trim()
      : task.public_reason;

  return {
    export_id: exportId,
    dataset,
    format,
    scope_mode: scopeMode,
    row_count: rowCount,
    written_rows: writtenRows,
    file_status: fileStatus,
    artifact_filename: artifactFilename,
    artifact_size_bytes: artifactSizeBytes,
    retention_hours: retentionHours,
    expires_at: expiresAt,
    download_path: downloadPath,
    downloadable: Boolean(raw.downloadable),
    reason_code: reasonCode,
    resumable: Boolean(raw.resumable),
  };
}

function getHttpErrorStatus(error: unknown): number | null {
  if (error instanceof ApiError) return error.status;
  if (error && typeof error === 'object' && 'status' in error) {
    const status = (error as { status?: unknown }).status;
    return typeof status === 'number' ? status : null;
  }
  return null;
}

function isInaccessibleError(error: unknown): boolean {
  const status = getHttpErrorStatus(error);
  return status === 404 || status === 403;
}

/**
 * 统一任务详情抽屉（W02 / A02 共享展示容器，不共享数据与写权限）：
 * - 关闭抽屉（关闭按钮 / Esc / 遮罩 / 切页）绝不调用任何 `/stop` 接口；
 * - 绝不提供万能重试按钮；
 * - A02 域名巡检纯只读，不渲染任何停止或重试控制按钮；
 * - A02 详情在已打开态遇到动态撤权（404）自动关闭抽屉并刷新列表。
 */
export function TaskDetailDrawer({
  side,
  taskRef,
  userId,
  authzScope,
  enabled = true,
  onClose,
  onNavigate,
  onStopSuccess,
  onRevokedClose,
}: TaskDetailDrawerProps) {
  const language = useAppStore((state) => state.language);
  const copy = useTaskCenterCopy();
  const queryClient = useQueryClient();
  const titleId = useId();
  const hasLoadedRef = useRef<string | null>(null);

  const open = Boolean(taskRef);

  const queryKey = useMemo(
    () =>
      side === 'admin'
        ? queryKeys.admin.taskDetail(userId, authzScope, taskRef)
        : queryKeys.tasks.detail(userId, taskRef),
    [authzScope, side, taskRef, userId]
  );

  const detailQuery = useQuery({
    queryKey,
    enabled: open && enabled && Boolean(taskRef),
    retry: false,
    queryFn: async ({ signal }) => {
      if (!taskRef) {
        throw new Error('task_ref is required');
      }
      const next =
        side === 'admin'
          ? await fetchAdminTaskDetail(taskRef, signal)
          : await fetchAppTaskDetail(taskRef, signal);
      const prev = queryClient.getQueryData<ConsoleTaskDetail>(queryKey);
      return mergeTaskDetail(prev, next);
    },
  });

  useEffect(() => {
    if (!taskRef) {
      hasLoadedRef.current = null;
      return;
    }
    if (detailQuery.data?.task_ref === taskRef) {
      hasLoadedRef.current = taskRef;
    }
  }, [detailQuery.data?.task_ref, taskRef]);

  // A02 动态撤权：打开中的详情若遇 404/403，自动关闭抽屉并通知父级刷新列表
  useEffect(() => {
    if (side !== 'admin' || !taskRef || !detailQuery.isError) return;
    if (!isInaccessibleError(detailQuery.error)) return;
    if (hasLoadedRef.current === taskRef) {
      onRevokedClose?.();
      onClose();
    }
  }, [detailQuery.error, detailQuery.isError, onClose, onRevokedClose, side, taskRef]);

  const stopMutation = useMutation({
    mutationFn: async (task: ConsoleTaskDetail) => {
      await stopConsoleTask(task);
    },
    onSuccess: (_data, task) => {
      toast.success(copy.drawer.stopSuccess);
      queryClient.setQueryData<ConsoleTaskDetail>(queryKey, (prev) =>
        prev
          ? {
              ...prev,
              stop_requested: true,
              available_actions: prev.available_actions.filter((action) => action !== 'stop'),
            }
          : prev
      );
      void queryClient.invalidateQueries({ queryKey });
      void queryClient.invalidateQueries({
        queryKey:
          side === 'admin'
            ? queryKeys.admin.tasksRoot
            : queryKeys.tasks.listRoot(userId),
      });
      onStopSuccess?.(task.task_ref);
    },
    onError: (err) => {
      const message = err instanceof Error && err.message ? err.message : copy.drawer.stopFailed;
      toast.error(message);
    },
  });

  const detail = detailQuery.data;

  const exportDetail = useMemo(
    () => (detail && detail.kind === 'export' ? asExportDetail(detail) : null),
    [detail]
  );

  const exportEffectiveFileStatus = exportDetail
    ? resolveEffectiveExportFileStatus(exportDetail.file_status, exportDetail.expires_at)
    : null;

  const canStop =
    Boolean(detail) &&
    side === 'app' &&
    detail!.side === 'app' &&
    detail!.kind !== 'export' &&
    detail!.available_actions.includes('stop') &&
    !detail!.stop_requested &&
    (detail!.kind !== 'batch_review' || (detail!.round_id != null && detail!.round_id > 0));

  const sourcePageButtonLabel = useMemo(() => {
    if (!detail) return copy.actions.openSource;
    if (detail.kind === 'batch_review') return copy.actions.openBatchReview;
    if (detail.kind === 'remote_refresh' || detail.kind === 'remote_import') {
      return copy.actions.openExternalAccounts;
    }
    if (detail.kind === 'domain_check') return copy.actions.openDomainInspections;
    return copy.actions.openSource;
  }, [copy.actions, detail]);

  const handleOpenSourcePage = () => {
    if (!detail?.detail_path) return;
    onClose();
    onNavigate(detail.detail_path);
  };

  return (
    <DialogShell
      open={open}
      onClose={onClose}
      titleId={titleId}
      className="modal-panel w-full max-w-3xl"
      backdropClassName="modal-backdrop"
      style={{ maxHeight: 'min(92dvh, 56rem)' }}
    >
      <div className="grid gap-4" data-task-detail-drawer={taskRef ?? ''}>
        {/* 抽屉顶部栏 */}
        <div className="flex items-start justify-between gap-3 border-b border-[var(--border)] pb-3">
          <div className="min-w-0 grid gap-1">
            <div className="flex flex-wrap items-center gap-2">
              <h2 id={titleId} className="text-base font-semibold text-[var(--foreground)] m-0">
                {detail ? detail.title : copy.drawer.title}
              </h2>
              {detail ? (
                <>
                  <Badge variant="outline" size="sm">
                    {copy.getKindLabel(detail.kind)}
                  </Badge>
                  <Badge variant={taskStatusBadgeVariant(detail.status)} size="sm">
                    {copy.getStatusLabel(detail.status)}
                  </Badge>
                  {exportEffectiveFileStatus ? (
                    <Badge
                      variant={taskExportFileStatusBadgeVariant(exportEffectiveFileStatus)}
                      size="sm"
                      data-task-drawer-file-status={exportEffectiveFileStatus}
                    >
                      {copy.getExportFileStatusLabel(exportEffectiveFileStatus)}
                    </Badge>
                  ) : null}
                  {detail.stop_requested ? (
                    <Badge variant="warning" size="sm">
                      {copy.breakdown.stopRequestedTag}
                    </Badge>
                  ) : null}
                </>
              ) : null}
            </div>
            <p className="text-xs text-[var(--muted)] m-0">{copy.drawer.closeHint}</p>
          </div>
          <button
            type="button"
            className="icon-btn shrink-0"
            aria-label={copy.actions.closeDrawer}
            title={copy.actions.closeDrawer}
            onClick={onClose}
          >
            <X size={16} aria-hidden="true" />
          </button>
        </div>

        {/* 加载态 */}
        {detailQuery.isLoading ? (
          <div className="flex items-center justify-center py-12 text-[var(--muted)] gap-2" role="status">
            <Loader2 size={18} className="animate-spin" aria-hidden="true" />
            <span>{copy.isZh ? '正在加载任务详情...' : 'Loading task details...'}</span>
          </div>
        ) : detailQuery.isError ? (
          isInaccessibleError(detailQuery.error) ? (
            <EmptyState
              tone="neutral"
              icon={<ShieldAlert size={20} aria-hidden="true" />}
              label={copy.drawer.inaccessibleTitle}
              description={copy.drawer.inaccessibleDescription}
              action={
                <Button type="button" variant="secondary" size="sm" onClick={onClose}>
                  {copy.actions.closeDrawer}
                </Button>
              }
            />
          ) : (
            <EmptyState
              tone="error"
              icon={<AlertTriangle size={20} aria-hidden="true" />}
              label={copy.drawer.loadErrorTitle}
              description={
                detailQuery.error instanceof Error
                  ? detailQuery.error.message
                  : copy.drawer.loadErrorTitle
              }
              action={
                <Button
                  type="button"
                  variant="secondary"
                  size="sm"
                  onClick={() => {
                    void detailQuery.refetch();
                  }}
                >
                  {copy.actions.retryLoad}
                </Button>
              }
            />
          )
        ) : detail ? (
          <>
            {/* 顶部基础元数据与操作区 */}
            <div className="grid gap-3">
              <div className="grid grid-cols-2 sm:grid-cols-4 gap-3 rounded-lg border border-[var(--border)] bg-[var(--panel-subtle,var(--panel))] p-3 text-xs">
                <div>
                  <div className="text-[var(--muted)]">{copy.drawer.metaTaskRef}</div>
                  <div className="font-mono text-[var(--foreground)] break-all mt-0.5">
                    {detail.task_ref}
                  </div>
                </div>
                <div>
                  <div className="text-[var(--muted)]">{copy.drawer.metaRevision}</div>
                  <div className="font-mono text-[var(--foreground)] mt-0.5">
                    #{detail.revision}
                  </div>
                </div>
                <div>
                  <div className="text-[var(--muted)]">{copy.drawer.metaAcceptedAt}</div>
                  <div className="text-[var(--foreground)] mt-0.5">
                    {formatTaskLocalDateTime(detail.accepted_at, language)}
                  </div>
                </div>
                <div>
                  <div className="text-[var(--muted)]">{copy.drawer.metaDuration}</div>
                  <div className="text-[var(--foreground)] mt-0.5">
                    {formatTaskDuration(detail.started_at, detail.finished_at, language)}
                  </div>
                </div>
                <div>
                  <div className="text-[var(--muted)]">{copy.drawer.metaStartedAt}</div>
                  <div className="text-[var(--foreground)] mt-0.5">
                    {formatTaskLocalDateTime(detail.started_at, language)}
                  </div>
                </div>
                <div>
                  <div className="text-[var(--muted)]">{copy.drawer.metaFinishedAt}</div>
                  <div className="text-[var(--foreground)] mt-0.5">
                    {formatTaskLocalDateTime(detail.finished_at, language)}
                  </div>
                </div>
                <div>
                  <div className="text-[var(--muted)]">{copy.breakdown.processed}</div>
                  <div className="font-mono text-[var(--foreground)] mt-0.5">
                    {detail.total > 0
                      ? `${detail.processed} / ${detail.total}${detail.progress_percent != null ? ` (${detail.progress_percent}%)` : ''}`
                      : copy.dash}
                  </div>
                </div>
                <div>
                  <div className="text-[var(--muted)]">{copy.drawer.metaSourceStatus}</div>
                  <div className="font-mono text-[var(--foreground)] mt-0.5">
                    {detail.source_status || copy.dash}
                  </div>
                </div>
              </div>

              {detail.public_reason && detail.kind !== 'export' ? (
                <div className="flex items-start gap-2 rounded-lg border border-[var(--border)] bg-[var(--panel)] px-3 py-2 text-xs text-[var(--foreground)]">
                  <Info size={14} className="shrink-0 mt-0.5 text-[var(--muted)]" aria-hidden="true" />
                  <span>
                    <strong className="mr-1">{copy.drawer.metaPublicReason}:</strong>
                    {copy.getPublicReasonText(detail.public_reason)}
                  </span>
                </div>
              ) : null}

              {/* 操作条：仅展示专业页跳转 + 受权停止按钮（绝不提供万能重试按钮） */}
              <div className="flex flex-wrap items-center justify-end gap-2">
                {detail.detail_path ? (
                  <Button
                    type="button"
                    variant="secondary"
                    size="sm"
                    onClick={handleOpenSourcePage}
                  >
                    <span>{sourcePageButtonLabel}</span>
                    <ArrowUpRight size={14} aria-hidden="true" />
                  </Button>
                ) : null}
                {canStop ? (
                  <Button
                    type="button"
                    variant="danger"
                    size="sm"
                    data-task-drawer-stop="true"
                    disabled={stopMutation.isPending}
                    onClick={() => stopMutation.mutate(detail)}
                  >
                    {stopMutation.isPending ? (
                      <Loader2 size={13} className="animate-spin" aria-hidden="true" />
                    ) : (
                      <Square size={12} aria-hidden="true" />
                    )}
                    <span>
                      {stopMutation.isPending ? copy.actions.stopping : copy.actions.stop}
                    </span>
                  </Button>
                ) : null}
              </div>
            </div>

            {/* 分类明细区块 */}
            {detail.kind === 'remote_refresh' ? (
              <RemoteRefreshDetailSection
                detail={detail}
                refreshDetail={asRefreshDetail(detail.detail)}
              />
            ) : detail.kind === 'remote_import' ? (
              <RemoteImportDetailSection
                importDetail={asImportDetail(detail.detail)}
              />
            ) : detail.kind === 'batch_review' ? (
              <BatchReviewDetailSection
                detail={detail}
                batchDetail={asBatchReviewDetail(detail.detail)}
              />
            ) : detail.kind === 'domain_check' ? (
              <DomainCheckDetailSection
                domainDetail={asDomainCheckDetail(detail.detail)}
              />
            ) : detail.kind === 'export' && exportDetail ? (
              <ExportDetailSection
                side={side}
                detail={detail}
                exportDetail={exportDetail}
                onDownloadAccessInvalidated={() => {
                  void queryClient.invalidateQueries({ queryKey });
                  void queryClient.invalidateQueries({
                    queryKey:
                      side === 'admin'
                        ? queryKeys.admin.tasksRoot
                        : queryKeys.tasks.listRoot(userId),
                  });
                  void queryClient.invalidateQueries({
                    queryKey:
                      side === 'admin'
                        ? queryKeys.admin.exportsRoot
                        : queryKeys.exports.listRoot(userId),
                  });
                }}
              />
            ) : null}
          </>
        ) : null}
      </div>
    </DialogShell>
  );
}

function RemoteRefreshDetailSection({
  detail,
  refreshDetail,
}: {
  detail: ConsoleTaskDetail;
  refreshDetail: TaskRemoteRefreshDetail;
}) {
  const language = useAppStore((state) => state.language);
  const copy = useTaskCenterCopy();
  const unknownCount = Math.max(detail.unknown || 0, refreshDetail.item_counts.unknown || 0);

  return (
    <div className="grid gap-3 border-t border-[var(--border)] pt-3">
      <div className="flex flex-wrap items-center justify-between gap-2">
        <h3 className="text-sm font-semibold m-0">{copy.drawer.refresh.sectionTitle}</h3>
        <div className="flex flex-wrap items-center gap-3 text-xs text-[var(--muted)]">
          {refreshDetail.family ? (
            <span>{copy.getFamilyLabel(refreshDetail.family)}</span>
          ) : null}
          <span>
            {copy.drawer.refresh.concurrency}: {refreshDetail.concurrency || copy.dash}
          </span>
          <span>
            {copy.drawer.refresh.persistedItems}:{' '}
            {refreshDetail.has_persisted_items
              ? copy.drawer.refresh.yes
              : copy.drawer.refresh.no}
          </span>
        </div>
      </div>

      {unknownCount > 0 ? (
        <div
          role="alert"
          data-refresh-unknown-warning="true"
          className="flex items-start gap-2.5 rounded-lg border border-amber-500/40 bg-amber-500/10 p-3 text-xs text-[var(--foreground)]"
        >
          <AlertTriangle size={15} className="shrink-0 mt-0.5 text-amber-600 dark:text-amber-400" aria-hidden="true" />
          <div className="grid gap-1">
            <strong className="font-semibold">{copy.drawer.refresh.unknownWarningTitle}</strong>
            <p className="m-0 text-[var(--muted)]">
              {copy.drawer.refresh.unknownWarningBody(unknownCount)}
            </p>
          </div>
        </div>
      ) : null}

      <div className="grid grid-cols-2 sm:grid-cols-4 gap-2" data-refresh-item-counts="true">
        {REFRESH_STATE_ORDER.map((stateKey) => {
          const count = refreshDetail.item_counts[stateKey] ?? 0;
          const highlightUnknown = stateKey === 'unknown' && count > 0;
          return (
            <div
              key={stateKey}
              data-refresh-state={stateKey}
              className={`rounded-md border px-2.5 py-2 text-xs ${
                highlightUnknown
                  ? 'border-amber-500/50 bg-amber-500/10'
                  : 'border-[var(--border)] bg-[var(--panel)]'
              }`}
            >
              <div className="text-[var(--muted)]">
                {copy.refreshItemStateLabels[stateKey] ?? stateKey}
              </div>
              <div className="font-mono text-sm font-semibold mt-0.5">{count}</div>
            </div>
          );
        })}
      </div>

      <div className="grid gap-2">
        <h4 className="text-xs font-semibold text-[var(--muted)] uppercase tracking-wide m-0">
          {copy.drawer.refresh.logsTitle}
        </h4>
        {refreshDetail.recent_logs.length === 0 ? (
          <p className="text-xs text-[var(--muted)] m-0">{copy.drawer.refresh.emptyLogs}</p>
        ) : (
          <div className="overflow-x-auto rounded-lg border border-[var(--border)]">
            <table className="w-full text-xs border-collapse">
              <thead>
                <tr className="border-b border-[var(--border)] text-left text-[var(--muted)]">
                  <th className="px-2.5 py-2 font-medium">{copy.drawer.refresh.colAddress}</th>
                  <th className="px-2.5 py-2 font-medium">{copy.drawer.refresh.colStatus}</th>
                  <th className="px-2.5 py-2 font-medium">{copy.drawer.refresh.colImported}</th>
                  <th className="px-2.5 py-2 font-medium">{copy.drawer.refresh.colError}</th>
                  <th className="px-2.5 py-2 font-medium">{copy.drawer.refresh.colTime}</th>
                </tr>
              </thead>
              <tbody>
                {refreshDetail.recent_logs.map((log) => (
                  <tr key={log.id} className="border-b border-[var(--border)] last:border-b-0">
                    <td className="px-2.5 py-1.5 font-mono">{log.address}</td>
                    <td className="px-2.5 py-1.5">{log.status}</td>
                    <td className="px-2.5 py-1.5 font-mono">{log.imported}</td>
                    <td className="px-2.5 py-1.5 text-[var(--muted)]">{log.error || copy.dash}</td>
                    <td className="px-2.5 py-1.5 whitespace-nowrap">
                      {formatTaskLocalDateTime(log.created_at, language)}
                    </td>
                  </tr>
                ))}
              </tbody>
            </table>
          </div>
        )}
      </div>
    </div>
  );
}

function RemoteImportDetailSection({
  importDetail,
}: {
  importDetail: TaskRemoteImportDetail;
}) {
  const language = useAppStore((state) => state.language);
  const copy = useTaskCenterCopy();

  const metrics = [
    { key: 'created', label: copy.drawer.import.created, value: importDetail.created, subset: false },
    { key: 'skipped', label: copy.drawer.import.skipped, value: importDetail.skipped, subset: false },
    { key: 'rejected', label: copy.drawer.import.rejected, value: importDetail.rejected, subset: false },
    { key: 'failed', label: copy.drawer.import.failed, value: importDetail.failed, subset: false },
    { key: 'degraded', label: copy.drawer.import.degraded, value: importDetail.degraded, subset: true },
    {
      key: 'storage_stopped',
      label: copy.drawer.import.storageStopped,
      value: importDetail.storage_stopped,
      subset: true,
    },
  ];

  return (
    <div className="grid gap-3 border-t border-[var(--border)] pt-3">
      <div className="flex flex-wrap items-center justify-between gap-2">
        <h3 className="text-sm font-semibold m-0">{copy.drawer.import.sectionTitle}</h3>
        <div className="flex flex-wrap items-center gap-3 text-xs text-[var(--muted)]">
          {importDetail.family ? <span>{copy.getFamilyLabel(importDetail.family)}</span> : null}
          <span>
            {copy.drawer.import.verifyLive}:{' '}
            {importDetail.verify_live ? copy.drawer.refresh.yes : copy.drawer.refresh.no}
          </span>
        </div>
      </div>

      {/* 导入中断不可续跑提示（T15.2 强约束） */}
      <div
        role="note"
        data-import-not-resumable="true"
        className="flex items-start gap-2.5 rounded-lg border border-[var(--border)] bg-[var(--panel-subtle,var(--panel))] p-3 text-xs"
      >
        <Info size={15} className="shrink-0 mt-0.5 text-[var(--accent)]" aria-hidden="true" />
        <div className="grid gap-1">
          <strong className="font-semibold text-[var(--foreground)]">
            {copy.drawer.import.notResumableTitle}
          </strong>
          <p className="m-0 text-[var(--muted)]">{copy.drawer.import.notResumableBody}</p>
        </div>
      </div>

      <div className="grid grid-cols-2 sm:grid-cols-3 gap-2">
        {metrics.map((metric) => (
          <div
            key={metric.key}
            data-import-metric={metric.key}
            className={`rounded-md border px-2.5 py-2 text-xs ${
              metric.subset
                ? 'border-dashed border-[var(--border)] bg-[var(--panel-subtle,var(--panel))]'
                : 'border-[var(--border)] bg-[var(--panel)]'
            }`}
          >
            <div className="text-[var(--muted)]">{metric.label}</div>
            <div className="font-mono text-sm font-semibold mt-0.5">{metric.value}</div>
          </div>
        ))}
      </div>
      <p className="text-xs text-[var(--muted)] m-0">{copy.drawer.import.subsetHint}</p>

      <div className="grid gap-2">
        <h4 className="text-xs font-semibold text-[var(--muted)] uppercase tracking-wide m-0">
          {copy.drawer.import.logsTitle}
        </h4>
        {importDetail.recent_logs.length === 0 ? (
          <p className="text-xs text-[var(--muted)] m-0">{copy.drawer.import.emptyLogs}</p>
        ) : (
          <div className="overflow-x-auto rounded-lg border border-[var(--border)]">
            <table className="w-full text-xs border-collapse">
              <thead>
                <tr className="border-b border-[var(--border)] text-left text-[var(--muted)]">
                  <th className="px-2.5 py-2 font-medium">{copy.drawer.import.colLine}</th>
                  <th className="px-2.5 py-2 font-medium">{copy.drawer.refresh.colAddress}</th>
                  <th className="px-2.5 py-2 font-medium">{copy.drawer.refresh.colStatus}</th>
                  <th className="px-2.5 py-2 font-medium">{copy.drawer.refresh.colError}</th>
                  <th className="px-2.5 py-2 font-medium">{copy.drawer.refresh.colTime}</th>
                </tr>
              </thead>
              <tbody>
                {importDetail.recent_logs.map((log) => (
                  <tr key={log.id} className="border-b border-[var(--border)] last:border-b-0">
                    <td className="px-2.5 py-1.5 font-mono">{log.line}</td>
                    <td className="px-2.5 py-1.5 font-mono">{log.address}</td>
                    <td className="px-2.5 py-1.5">{log.status}</td>
                    <td className="px-2.5 py-1.5 text-[var(--muted)]">{log.error || copy.dash}</td>
                    <td className="px-2.5 py-1.5 whitespace-nowrap">
                      {formatTaskLocalDateTime(log.created_at, language)}
                    </td>
                  </tr>
                ))}
              </tbody>
            </table>
          </div>
        )}
      </div>
    </div>
  );
}

function BatchReviewDetailSection({
  detail,
  batchDetail,
}: {
  detail: ConsoleTaskDetail;
  batchDetail: TaskBatchReviewDetail;
}) {
  const language = useAppStore((state) => state.language);
  const copy = useTaskCenterCopy();
  const effectiveRoundId = batchDetail.round_id ?? detail.round_id;
  const effectiveCheckUntil = batchDetail.check_until ?? detail.check_until;

  return (
    <div className="grid gap-3 border-t border-[var(--border)] pt-3">
      <div className="flex flex-wrap items-center justify-between gap-2">
        <h3 className="text-sm font-semibold m-0">{copy.drawer.batchReview.sectionTitle}</h3>
        <div className="flex flex-wrap items-center gap-3 text-xs text-[var(--muted)]">
          <span>
            {copy.drawer.batchReview.mode}:{' '}
            {batchDetail.mode === 'quick'
              ? copy.drawer.batchReview.modeQuick
              : batchDetail.mode === 'precise'
                ? copy.drawer.batchReview.modePrecise
                : batchDetail.mode || copy.dash}
          </span>
          <span>
            {copy.drawer.batchReview.durationMinutes}:{' '}
            {batchDetail.duration_minutes > 0
              ? copy.drawer.batchReview.minutesUnit(batchDetail.duration_minutes)
              : copy.dash}
          </span>
          <span>
            {copy.drawer.batchReview.currentRound}:{' '}
            {effectiveRoundId != null ? `#${effectiveRoundId}` : copy.dash}
          </span>
          <span>
            {copy.drawer.batchReview.checkUntil}:{' '}
            {formatTaskLocalDateTime(effectiveCheckUntil, language)}
          </span>
        </div>
      </div>

      <div className="grid grid-cols-3 sm:grid-cols-5 gap-2">
        {BATCH_RESULT_ORDER.map((key) => (
          <div
            key={key}
            data-batch-count={key}
            className="rounded-md border border-[var(--border)] bg-[var(--panel)] px-2.5 py-2 text-xs"
          >
            <div className="text-[var(--muted)]">{copy.batchResultLabels[key] ?? key}</div>
            <div className="font-mono text-sm font-semibold mt-0.5">
              {batchDetail.result_counts[key] ?? 0}
            </div>
          </div>
        ))}
      </div>

      <div className="grid gap-2">
        <h4 className="text-xs font-semibold text-[var(--muted)] uppercase tracking-wide m-0">
          {copy.drawer.batchReview.roundsTitle}
        </h4>
        {batchDetail.rounds.length === 0 ? (
          <p className="text-xs text-[var(--muted)] m-0">{copy.drawer.batchReview.emptyRounds}</p>
        ) : (
          <div className="overflow-x-auto rounded-lg border border-[var(--border)]">
            <table className="w-full text-xs border-collapse">
              <thead>
                <tr className="border-b border-[var(--border)] text-left text-[var(--muted)]">
                  <th className="px-2.5 py-2 font-medium">{copy.drawer.batchReview.colRoundId}</th>
                  <th className="px-2.5 py-2 font-medium">
                    {copy.drawer.batchReview.colRoundStatus}
                  </th>
                  <th className="px-2.5 py-2 font-medium">{copy.drawer.batchReview.colDeadline}</th>
                  <th className="px-2.5 py-2 font-medium">
                    {copy.drawer.batchReview.colCheckUntil}
                  </th>
                </tr>
              </thead>
              <tbody>
                {batchDetail.rounds.map((round) => (
                  <tr key={round.id} className="border-b border-[var(--border)] last:border-b-0">
                    <td className="px-2.5 py-1.5 font-mono">#{round.id}</td>
                    <td className="px-2.5 py-1.5">{round.status}</td>
                    <td className="px-2.5 py-1.5 whitespace-nowrap">
                      {formatTaskLocalDateTime(round.deadline, language)}
                    </td>
                    <td className="px-2.5 py-1.5 whitespace-nowrap">
                      {formatTaskLocalDateTime(round.check_until, language)}
                    </td>
                  </tr>
                ))}
              </tbody>
            </table>
          </div>
        )}
      </div>
    </div>
  );
}

function DomainCheckDetailSection({
  domainDetail,
}: {
  domainDetail: TaskDomainCheckDetail;
}) {
  const copy = useTaskCenterCopy();

  return (
    <div className="grid gap-3 border-t border-[var(--border)] pt-3">
      <div className="flex flex-wrap items-center justify-between gap-2">
        <h3 className="text-sm font-semibold m-0">{copy.drawer.domainCheck.sectionTitle}</h3>
        <span className="text-xs text-[var(--muted)]">
          {copy.drawer.domainCheck.trigger}:{' '}
          {copy.getOriginLabel(domainDetail.origin || domainDetail.trigger)}
        </span>
      </div>

      <div
        role="note"
        data-domain-check-readonly="true"
        className="flex items-start gap-2 rounded-lg border border-[var(--border)] bg-[var(--panel-subtle,var(--panel))] px-3 py-2 text-xs text-[var(--muted)]"
      >
        <Info size={14} className="shrink-0 mt-0.5" aria-hidden="true" />
        <span>{copy.drawer.domainCheck.readOnlyNotice}</span>
      </div>

      <div className="grid grid-cols-2 sm:grid-cols-4 gap-2">
        <div className="rounded-md border border-[var(--border)] bg-[var(--panel)] px-2.5 py-2 text-xs">
          <div className="text-[var(--muted)]">{copy.drawer.domainCheck.totalDomains}</div>
          <div className="font-mono text-sm font-semibold mt-0.5">{domainDetail.total}</div>
        </div>
        <div className="rounded-md border border-[var(--border)] bg-[var(--panel)] px-2.5 py-2 text-xs">
          <div className="text-[var(--muted)]">{copy.drawer.domainCheck.checkedDomains}</div>
          <div className="font-mono text-sm font-semibold mt-0.5">{domainDetail.checked}</div>
        </div>
        <div className="rounded-md border border-[var(--border)] bg-[var(--panel)] px-2.5 py-2 text-xs">
          <div className="text-[var(--muted)]">{copy.drawer.domainCheck.passedDomains}</div>
          <div className="font-mono text-sm font-semibold mt-0.5">{domainDetail.passed}</div>
        </div>
        <div className="rounded-md border border-[var(--border)] bg-[var(--panel)] px-2.5 py-2 text-xs">
          <div className="text-[var(--muted)]">{copy.drawer.domainCheck.failedDomains}</div>
          <div className="font-mono text-sm font-semibold mt-0.5">{domainDetail.failed}</div>
        </div>
      </div>

      <div className="grid gap-2">
        <h4 className="text-xs font-semibold text-[var(--muted)] uppercase tracking-wide m-0">
          {copy.drawer.domainCheck.recordsTitle}
        </h4>
        {domainDetail.recent_records.length === 0 ? (
          <p className="text-xs text-[var(--muted)] m-0">{copy.drawer.domainCheck.emptyRecords}</p>
        ) : (
          <div className="overflow-x-auto rounded-lg border border-[var(--border)]">
            <table className="w-full text-xs border-collapse">
              <thead>
                <tr className="border-b border-[var(--border)] text-left text-[var(--muted)]">
                  <th className="px-2.5 py-2 font-medium">{copy.drawer.domainCheck.colDomain}</th>
                  <th className="px-2.5 py-2 font-medium">
                    {copy.drawer.domainCheck.colExpectedMx}
                  </th>
                  <th className="px-2.5 py-2 font-medium">{copy.drawer.domainCheck.colMxStatus}</th>
                  <th className="px-2.5 py-2 font-medium">{copy.drawer.domainCheck.colResult}</th>
                  <th className="px-2.5 py-2 font-medium">{copy.drawer.domainCheck.colLatency}</th>
                </tr>
              </thead>
              <tbody>
                {domainDetail.recent_records.map((rec) => (
                  <tr key={rec.id} className="border-b border-[var(--border)] last:border-b-0">
                    <td className="px-2.5 py-1.5 font-mono">{rec.domain}</td>
                    <td className="px-2.5 py-1.5 font-mono text-[var(--muted)]">
                      {rec.expected_mx || copy.dash}
                    </td>
                    <td className="px-2.5 py-1.5">
                      {rec.mx_verified ? 'MX ✓' : 'MX ✗'} / {rec.wildcard_ok ? '* ✓' : '* ✗'}
                    </td>
                    <td className="px-2.5 py-1.5">{rec.status}</td>
                    <td className="px-2.5 py-1.5 font-mono">{rec.duration_ms} ms</td>
                  </tr>
                ))}
              </tbody>
            </table>
          </div>
        )}
      </div>
    </div>
  );
}

function ExportDetailSection({
  side,
  detail,
  exportDetail,
  onDownloadAccessInvalidated,
}: {
  side: TaskSide;
  detail: ConsoleTaskDetail;
  exportDetail: TaskExportDetail;
  onDownloadAccessInvalidated: () => void;
}) {
  const language = useAppStore((state) => state.language);
  const copy = useTaskCenterCopy();
  const [downloading, setDownloading] = useState(false);

  const effectiveFileStatus = resolveEffectiveExportFileStatus(
    exportDetail.file_status,
    exportDetail.expires_at
  );

  // 仅当任务允许下载、导出详情标记可下载且文件处于未过期 ready 状态时渲染受控下载按钮
  const canDownload =
    detail.available_actions.includes('download') &&
    exportDetail.downloadable &&
    exportDetail.file_status === 'ready' &&
    effectiveFileStatus === 'ready';

  const isInterruptedNotResumable =
    exportDetail.reason_code === 'EXPORT_GENERATION_INTERRUPTED' ||
    detail.public_reason === 'EXPORT_GENERATION_INTERRUPTED' ||
    (detail.source_status === 'interrupted' && !exportDetail.resumable);

  const effectiveReasonCode =
    exportDetail.reason_code ||
    detail.public_reason ||
    (effectiveFileStatus === 'expired' ? 'EXPORT_FILE_EXPIRED' : '');

  const handleDownload = async () => {
    if (!canDownload || downloading) return;
    setDownloading(true);
    try {
      const result = await downloadConsoleExport(
        side,
        exportDetail.export_id || String(detail.source_id),
        {
          fallbackFilename: exportDetail.artifact_filename || detail.artifact_filename,
        }
      );
      toast.success(copy.drawer.export.downloadSuccess(result.filename));
    } catch (err) {
      const status = getHttpErrorStatus(err);
      if (status === 410 || status === 403 || status === 404) {
        toast.error(
          status === 410
            ? copy.drawer.export.downloadExpired
            : copy.drawer.export.downloadForbidden
        );
        onDownloadAccessInvalidated();
        return;
      }
      const message =
        err instanceof Error && err.message ? err.message : copy.drawer.export.downloadFailed;
      toast.error(message);
    } finally {
      setDownloading(false);
    }
  };

  const expiresDisplay = formatTaskLocalDateTime(exportDetail.expires_at, language);
  const expiresWithRetention =
    exportDetail.retention_hours && exportDetail.retention_hours > 0
      ? `${expiresDisplay} (${copy.drawer.export.retentionHoursValue(exportDetail.retention_hours)})`
      : expiresDisplay;

  return (
    <div
      className="grid gap-3 border-t border-[var(--border)] pt-3"
      data-export-detail-section="true"
    >
      <div className="flex flex-wrap items-center justify-between gap-2">
        <div className="flex flex-wrap items-center gap-2">
          <h3 className="text-sm font-semibold m-0">{copy.drawer.export.sectionTitle}</h3>
          <Badge
            variant={taskExportFileStatusBadgeVariant(effectiveFileStatus)}
            size="sm"
            data-export-detail-file-status={effectiveFileStatus}
          >
            {copy.getExportFileStatusLabel(effectiveFileStatus)}
          </Badge>
        </div>

        {canDownload ? (
          <Button
            type="button"
            variant="primary"
            size="sm"
            data-export-drawer-download="true"
            disabled={downloading}
            onClick={() => {
              void handleDownload();
            }}
          >
            {downloading ? (
              <Loader2 size={13} className="animate-spin" aria-hidden="true" />
            ) : (
              <Download size={13} aria-hidden="true" />
            )}
            <span>{downloading ? copy.actions.downloading : copy.actions.downloadFile}</span>
          </Button>
        ) : null}
      </div>

      {/* 生成中断不可续跑提示（严禁提供续跑或万能重试按钮） */}
      {isInterruptedNotResumable ? (
        <div
          role="alert"
          data-export-not-resumable="true"
          className="flex items-start gap-2.5 rounded-lg border border-amber-500/40 bg-amber-500/10 p-3 text-xs text-[var(--foreground)]"
        >
          <AlertTriangle
            size={15}
            className="shrink-0 mt-0.5 text-amber-600 dark:text-amber-400"
            aria-hidden="true"
          />
          <div className="grid gap-1">
            <strong className="font-semibold">{copy.drawer.export.notResumableTitle}</strong>
            <p className="m-0 text-[var(--muted)]">
              {copy.getPublicReasonText('EXPORT_GENERATION_INTERRUPTED')}
            </p>
          </div>
        </div>
      ) : effectiveReasonCode ? (
        <div
          role="note"
          data-export-reason-code={effectiveReasonCode}
          className="flex items-start gap-2 rounded-lg border border-[var(--border)] bg-[var(--panel-subtle,var(--panel))] px-3 py-2 text-xs text-[var(--foreground)]"
        >
          <Info size={14} className="shrink-0 mt-0.5 text-[var(--muted)]" aria-hidden="true" />
          <span>{copy.getPublicReasonText(effectiveReasonCode)}</span>
        </div>
      ) : null}

      <div className="grid grid-cols-2 sm:grid-cols-4 gap-2 text-xs">
        <div
          data-export-meta="dataset"
          className="rounded-md border border-[var(--border)] bg-[var(--panel)] px-2.5 py-2"
        >
          <div className="text-[var(--muted)]">{copy.drawer.export.dataset}</div>
          <div className="font-medium text-[var(--foreground)] mt-0.5">
            {exportDetail.dataset ? copy.getExportDatasetLabel(exportDetail.dataset) : copy.dash}
          </div>
        </div>
        <div
          data-export-meta="format"
          className="rounded-md border border-[var(--border)] bg-[var(--panel)] px-2.5 py-2"
        >
          <div className="text-[var(--muted)]">{copy.drawer.export.format}</div>
          <div className="font-mono font-semibold text-[var(--foreground)] mt-0.5">
            {exportDetail.format ? exportDetail.format.toUpperCase() : copy.dash}
          </div>
        </div>
        <div
          data-export-meta="scope_mode"
          className="rounded-md border border-[var(--border)] bg-[var(--panel)] px-2.5 py-2"
        >
          <div className="text-[var(--muted)]">{copy.drawer.export.scopeMode}</div>
          <div className="text-[var(--foreground)] mt-0.5">
            {exportDetail.scope_mode
              ? copy.getExportScopeModeLabel(exportDetail.scope_mode)
              : copy.dash}
          </div>
        </div>
        <div
          data-export-meta="rows"
          className="rounded-md border border-[var(--border)] bg-[var(--panel)] px-2.5 py-2"
        >
          <div className="text-[var(--muted)]">{copy.drawer.export.rows}</div>
          <div className="font-mono font-semibold text-[var(--foreground)] mt-0.5">
            {exportDetail.row_count.toLocaleString(language)} /{' '}
            {exportDetail.written_rows.toLocaleString(language)}
          </div>
        </div>
        <div
          data-export-meta="filename"
          className="col-span-2 rounded-md border border-[var(--border)] bg-[var(--panel)] px-2.5 py-2"
        >
          <div className="text-[var(--muted)]">{copy.drawer.export.filename}</div>
          <div className="font-mono text-[var(--foreground)] break-all mt-0.5">
            {exportDetail.artifact_filename || copy.dash}
          </div>
        </div>
        <div
          data-export-meta="size"
          className="rounded-md border border-[var(--border)] bg-[var(--panel)] px-2.5 py-2"
        >
          <div className="text-[var(--muted)]">{copy.drawer.export.fileSize}</div>
          <div className="font-mono text-[var(--foreground)] mt-0.5">
            {formatTaskFileSize(exportDetail.artifact_size_bytes, language)}
          </div>
        </div>
        <div
          data-export-meta="finished_at"
          className="rounded-md border border-[var(--border)] bg-[var(--panel)] px-2.5 py-2"
        >
          <div className="text-[var(--muted)]">{copy.drawer.export.finishedAt}</div>
          <div className="text-[var(--foreground)] mt-0.5">
            {formatTaskLocalDateTime(detail.finished_at, language)}
          </div>
        </div>
        <div
          data-export-meta="expires_at"
          className="col-span-2 sm:col-span-4 rounded-md border border-[var(--border)] bg-[var(--panel)] px-2.5 py-2"
        >
          <div className="text-[var(--muted)]">
            {copy.drawer.export.expiresAt}
            {exportDetail.retention_hours && exportDetail.retention_hours > 0
              ? ` / ${copy.drawer.export.retentionHours}`
              : ''}
          </div>
          <div className="text-[var(--foreground)] mt-0.5">{expiresWithRetention}</div>
        </div>
      </div>
    </div>
  );
}
