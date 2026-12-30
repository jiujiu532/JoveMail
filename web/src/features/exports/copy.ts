import type { BadgeVariant } from '../../components/ui';
import { useAppStore, type Language } from '../../store';
import type {
  ConsoleExportFileStatus,
  ConsoleExportResource,
  ConsoleExportStatus,
} from './types';

export function exportStatusBadgeVariant(status: ConsoleExportStatus | string): BadgeVariant {
  switch (status) {
    case 'completed':
      return 'success';
    case 'queued':
    case 'claimed':
    case 'running':
      return 'default';
    case 'waiting_worker':
    case 'partial':
    case 'stopped':
    case 'interrupted':
    case 'expired':
      return 'warning';
    case 'failed':
      return 'danger';
    default:
      return 'secondary';
  }
}

export function exportFileStatusBadgeVariant(
  fileStatus: ConsoleExportFileStatus | string
): BadgeVariant {
  switch (fileStatus) {
    case 'ready':
      return 'success';
    case 'expired':
      return 'warning';
    case 'revoked':
    case 'unavailable':
      return 'danger';
    case 'none':
    default:
      return 'secondary';
  }
}

export function formatExportDateTime(
  value: string | null | undefined,
  language: Language
): string {
  if (!value) return '—';
  const date = new Date(value);
  if (Number.isNaN(date.getTime())) return '—';
  try {
    return new Intl.DateTimeFormat(language, {
      year: 'numeric',
      month: '2-digit',
      day: '2-digit',
      hour: '2-digit',
      minute: '2-digit',
      second: '2-digit',
      hour12: false,
    }).format(date);
  } catch {
    return date.toLocaleString(language);
  }
}

export function formatExportFileSize(
  bytes: number | null | undefined,
  language: Language
): string {
  if (typeof bytes !== 'number' || !Number.isFinite(bytes) || bytes <= 0) {
    return '—';
  }
  const units = ['B', 'KB', 'MB', 'GB'];
  let value = bytes;
  let unitIndex = 0;
  while (value >= 1024 && unitIndex < units.length - 1) {
    value /= 1024;
    unitIndex += 1;
  }
  const formatted =
    unitIndex === 0
      ? String(Math.round(value))
      : value >= 100
        ? value.toFixed(0)
        : value >= 10
          ? value.toFixed(1)
          : value.toFixed(2);
  return language === 'zh-CN' ? `${formatted} ${units[unitIndex]}` : `${formatted} ${units[unitIndex]}`;
}

export function getExportCopy(language: Language) {
  const isZh = language === 'zh-CN';

  const resourceLabels: Record<ConsoleExportResource, string> = isZh
    ? {
        admin_users: '用户列表',
        admin_orders: '订单列表',
        admin_transactions: '资金流水',
        admin_donate_ledgers: '捐域奖励账本',
        admin_remote_inventory: '外部邮箱库存',
        admin_audit_logs: '审计日志',
        app_batch_results: '批量核对结果',
      }
    : {
        admin_users: 'Users',
        admin_orders: 'Orders',
        admin_transactions: 'Transactions',
        admin_donate_ledgers: 'Donation Ledgers',
        admin_remote_inventory: 'Remote Inventory',
        admin_audit_logs: 'Audit Logs',
        app_batch_results: 'Batch Review Results',
      };

  const statusLabels: Record<ConsoleExportStatus, string> = isZh
    ? {
        queued: '排队中',
        claimed: '已领取',
        running: '生成中',
        waiting_worker: '等待执行节点',
        completed: '已完成',
        failed: '失败',
        stopped: '已停止',
        interrupted: '已中断',
        partial: '部分完成',
        expired: '已过期',
      }
    : {
        queued: 'Queued',
        claimed: 'Claimed',
        running: 'Generating',
        waiting_worker: 'Waiting for worker',
        completed: 'Completed',
        failed: 'Failed',
        stopped: 'Stopped',
        interrupted: 'Interrupted',
        partial: 'Partial',
        expired: 'Expired',
      };

  const fileStatusLabels: Record<ConsoleExportFileStatus, string> = isZh
    ? {
        ready: '可下载',
        expired: '文件已过期',
        revoked: '已撤权',
        unavailable: '不可用',
        none: '未生成',
      }
    : {
        ready: 'Ready',
        expired: 'Expired',
        revoked: 'Revoked',
        unavailable: 'Unavailable',
        none: 'Not generated',
      };

  const reasonLabels: Record<string, string> = isZh
    ? {
        EXPORT_PERMISSION_REVOKED: '相关模块或导出权限已被撤销，文件不可继续下载。',
        EXPORT_SCOPE_REVOKED: '导出目标的可见授权范围已发生变化，整份文件已拒绝交付。',
        EXPORT_PARENT_DELETED: '关联的源任务已被删除，导出文件不再可用。',
        EXPORT_GENERATION_INTERRUPTED: '文件生成过程被中断，不会自动续跑，请按需重新发起导出。',
        EXPORT_SNAPSHOT_CORRUPTED: '快照校验失败，导出任务已关闭交付。',
        EXPORT_GENERATION_FAILED: '导出文件生成失败，请稍后重试。',
        EXPORT_FILE_EXPIRED: '导出文件已超过保留期限，已自动失效。',
        EXPORT_EMPTY_RESULT: '当前筛选或选择下没有可导出记录。',
        EXPORT_SCOPE_CHANGED: '当前页选中项已变化，请刷新列表后重新勾选。',
        EXPORT_NOT_READY: '导出文件尚未生成完成，请稍后刷新查看。',
        WORKER_UNAVAILABLE: '当前暂无可用执行节点，任务已排队等待。',
      }
    : {
        EXPORT_PERMISSION_REVOKED: 'Export or module permission was revoked; this file cannot be downloaded.',
        EXPORT_SCOPE_REVOKED: 'Authorization scope for exported targets changed; delivery was refused.',
        EXPORT_PARENT_DELETED: 'The source task was deleted; this export file is no longer available.',
        EXPORT_GENERATION_INTERRUPTED: 'File generation was interrupted and will not auto-resume. Submit a new export if needed.',
        EXPORT_SNAPSHOT_CORRUPTED: 'Snapshot integrity verification failed; delivery was closed.',
        EXPORT_GENERATION_FAILED: 'Export file generation failed. Please try again later.',
        EXPORT_FILE_EXPIRED: 'This export file has passed its retention deadline.',
        EXPORT_EMPTY_RESULT: 'No records match the current filter or selection.',
        EXPORT_SCOPE_CHANGED: 'Selected rows changed on this page. Refresh and select again.',
        EXPORT_NOT_READY: 'The export file is not ready yet. Please refresh shortly.',
        WORKER_UNAVAILABLE: 'No execution worker is currently available; the task is waiting in queue.',
      };

  return {
    isZh,
    dash: '—',
    splitButton: {
      toolbarLabel: isZh ? '导出' : 'Export',
      dockLabel: isZh ? '导出所选' : 'Export selected',
      submittingLabel: isZh ? '导出中...' : 'Exporting...',
      matchingCountBadge: (count: number) => (isZh ? `匹配 ${count} 条` : `${count} matched`),
      selectedCountBadge: (count: number) => (isZh ? `${count} 项` : `${count}`),
      menuAriaLabel: isZh ? '更多导出选项' : 'More export options',
      exportExcel: isZh ? '导出为 Excel (.xlsx)' : 'Export as Excel (.xlsx)',
      exportCsv: isZh ? '导出为 CSV (.csv)' : 'Export as CSV (.csv)',
      viewHistory: isZh ? '查看导出记录' : 'View export history',
      disabledReasons: {
        submitting: isZh ? '正在提交导出，请稍候...' : 'Submitting export request...',
        paused: isZh
          ? '当前查询范围未确认或已暂停，请先恢复或确认查询条件后再导出'
          : 'Query scope is paused or unconfirmed. Restore or confirm filters before exporting.',
        noColumns: isZh
          ? '当前没有可导出的可见业务列，请在「视图」中至少显示一列'
          : 'No exportable visible columns. Show at least one business column in View options.',
        countPending: isZh
          ? '当前匹配条数尚未就绪，暂不可导出'
          : 'Matching count is not ready yet.',
        emptyMatching: isZh
          ? '当前条件下无匹配记录，无法导出'
          : 'No matching records to export.',
        emptySelected: isZh
          ? '请先勾选至少一条记录后再导出'
          : 'Select at least one record to export.',
        generic: isZh ? '当前暂不可导出' : 'Export is currently unavailable.',
      },
    },
    drawer: {
      title: isZh ? '导出记录' : 'Export History',
      subtitle: isZh
        ? '仅展示您本人发起的快照导出；文件仅在保留期内且持续满足授权时可下载。'
        : 'Shows snapshot exports you initiated. Files remain downloadable within retention only while permissions still hold.',
      filterCurrent: isZh ? '仅当前列表' : 'Current table',
      filterAll: isZh ? '全部导出' : 'All exports',
      goToTasks: isZh ? '前往任务中心' : 'Open Task Center',
      refresh: isZh ? '刷新记录' : 'Refresh',
      close: isZh ? '关闭抽屉' : 'Close drawer',
      loading: isZh ? '正在加载导出记录...' : 'Loading export history...',
      loadErrorTitle: isZh ? '导出记录加载失败' : 'Failed to load export history',
      retry: isZh ? '重新加载' : 'Retry',
      emptyTitle: isZh ? '暂无导出记录' : 'No export records yet',
      emptyDescription: isZh
        ? '大批量导出转入后台处理后，生成进度与成品下载会显示在这里。'
        : 'Background snapshot exports and their downloadable files will appear here.',
      metaRows: isZh ? '行数' : 'Rows',
      metaSize: isZh ? '大小' : 'Size',
      metaCompletedAt: isZh ? '完成时间' : 'Completed',
      metaExpiresAt: isZh ? '到期时间' : 'Expires',
      metaCreatedAt: isZh ? '创建时间' : 'Created',
      download: isZh ? '下载' : 'Download',
      downloading: isZh ? '下载中...' : 'Downloading...',
      downloadDisabledExpired: isZh ? '文件已过期，无法下载' : 'File expired',
      downloadDisabledRevoked: isZh ? '权限已撤销或范围失效，无法下载' : 'Access revoked',
      downloadDisabledNotReady: isZh ? '文件尚未就绪或不可下载' : 'File not ready',
      prevPage: isZh ? '上一页' : 'Previous',
      nextPage: isZh ? '下一页' : 'Next',
      pageSummary: (page: number, totalPages: number, total: number) =>
        isZh
          ? `第 ${page} / ${totalPages} 页 · 共 ${total} 条`
          : `Page ${page} of ${totalPages} · ${total} total`,
    },
    toasts: {
      syncDownloadSuccess: (filename: string) =>
        isZh ? `已开始下载 ${filename}` : `Download started: ${filename}`,
      asyncAcceptedTitle: isZh ? '导出任务已受理，正在后台生成' : 'Export accepted and queued',
      asyncAcceptedDescription: (rowCount: number) =>
        isZh
          ? `已按受理时刻快照锁定 ${rowCount.toLocaleString('zh-CN')} 条记录，完成后可在导出记录或任务中心下载。`
          : `Snapshot locked for ${rowCount.toLocaleString('en-US')} rows. Download when ready from Export History or Task Center.`,
      asyncWaitingWorkerTitle: isZh
        ? '导出任务已受理，正在等待执行节点'
        : 'Export accepted, waiting for worker',
      asyncWaitingWorkerDescription: (rowCount: number) =>
        isZh
          ? `已按受理时刻快照锁定 ${rowCount.toLocaleString('zh-CN')} 条记录，执行节点恢复后将自动开始生成，完成后可在导出记录或任务中心下载。`
          : `Snapshot locked for ${rowCount.toLocaleString('en-US')} rows. Generation will start automatically once a worker is available; download when ready from Export History or Task Center.`,
      viewHistoryAction: isZh ? '查看导出记录' : 'View export history',
      goToTasksAction: isZh ? '前往任务中心' : 'Open Task Center',
      downloadSuccess: (filename: string) =>
        isZh ? `已开始下载 ${filename}` : `Download started: ${filename}`,
      fileExpired: isZh
        ? '该导出文件已过期，无法下载。请返回列表重新发起导出。'
        : 'This export file has expired and can no longer be downloaded.',
      downloadRevoked: isZh
        ? '当前无权下载该导出文件，权限可能已被撤销或源对象已不可访问。'
        : 'You are no longer authorized to download this export file.',
      downloadFailed: isZh ? '导出文件下载失败，请稍后重试。' : 'Failed to download export file.',
      submitFailed: isZh ? '导出请求提交失败，请稍后重试。' : 'Failed to submit export request.',
      adminRevokedNotice: isZh
        ? '当前导出或模块权限已变更，已关闭导出记录。'
        : 'Export permissions changed; Export History was closed.',
    },
    getResourceLabel: (resource: ConsoleExportResource | string) =>
      resourceLabels[resource as ConsoleExportResource] ?? resource,
    getStatusLabel: (status: ConsoleExportStatus | string) =>
      statusLabels[status as ConsoleExportStatus] ?? status,
    getFileStatusLabel: (fileStatus: ConsoleExportFileStatus | string) =>
      fileStatusLabels[fileStatus as ConsoleExportFileStatus] ?? fileStatus,
    getReasonLabel: (code: string | null | undefined) => {
      if (!code) return '';
      return reasonLabels[code] ?? code;
    },
  };
}

export function useExportCopy() {
  const language = useAppStore((state) => state.language);
  return getExportCopy(language);
}
