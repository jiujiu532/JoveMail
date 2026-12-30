import type { BadgeVariant } from '../../components/ui';
import { useAppStore, type Language } from '../../store';
import type {
  TaskExportFileStatus,
  TaskFamily,
  TaskKind,
  TaskOrigin,
  TaskSide,
  TaskStatus,
} from './types';

export function taskStatusBadgeVariant(status: TaskStatus | string): BadgeVariant {
  switch (status) {
    case 'completed':
      return 'success';
    case 'running':
    case 'queued':
      return 'default';
    case 'waiting_worker':
    case 'partial':
    case 'stopped':
      return 'warning';
    case 'failed':
      return 'danger';
    default:
      return 'secondary';
  }
}

export function taskExportFileStatusBadgeVariant(
  fileStatus: TaskExportFileStatus | string | undefined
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

export function formatTaskFileSize(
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

export function formatTaskLocalDateTime(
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

export function formatTaskDuration(
  startedAt: string | null | undefined,
  finishedAt: string | null | undefined,
  language: Language
): string {
  if (!startedAt || !finishedAt) return '—';
  const startMs = Date.parse(startedAt);
  const endMs = Date.parse(finishedAt);
  if (Number.isNaN(startMs) || Number.isNaN(endMs) || endMs < startMs) return '—';
  const totalSec = Math.round((endMs - startMs) / 1000);
  if (totalSec < 60) {
    return language === 'zh-CN' ? `${totalSec} 秒` : `${totalSec}s`;
  }
  const minutes = Math.floor(totalSec / 60);
  const seconds = totalSec % 60;
  if (minutes < 60) {
    return language === 'zh-CN'
      ? seconds > 0
        ? `${minutes} 分 ${seconds} 秒`
        : `${minutes} 分钟`
      : seconds > 0
        ? `${minutes}m ${seconds}s`
        : `${minutes}m`;
  }
  const hours = Math.floor(minutes / 60);
  const remMinutes = minutes % 60;
  return language === 'zh-CN'
    ? remMinutes > 0
      ? `${hours} 小时 ${remMinutes} 分`
      : `${hours} 小时`
    : remMinutes > 0
      ? `${hours}h ${remMinutes}m`
      : `${hours}h`;
}

export function getTaskCenterCopy(language: Language) {
  const isZh = language === 'zh-CN';

  const statusLabels: Record<TaskStatus, string> = isZh
    ? {
        queued: '排队中',
        running: '执行中',
        waiting_worker: '等待执行节点',
        completed: '已完成',
        partial: '部分失败',
        failed: '失败',
        stopped: '已停止',
        expired: '已过期',
      }
    : {
        queued: 'Queued',
        running: 'Running',
        waiting_worker: 'Waiting for worker',
        completed: 'Completed',
        partial: 'Partial failure',
        failed: 'Failed',
        stopped: 'Stopped',
        expired: 'Expired',
      };

  const kindLabels: Record<TaskKind, string> = isZh
    ? {
        remote_refresh: '外部刷新',
        remote_import: '外部导入',
        batch_review: '批量核对',
        domain_check: '域名巡检',
        export: '数据导出',
      }
    : {
        remote_refresh: 'Remote refresh',
        remote_import: 'Remote import',
        batch_review: 'Batch review',
        domain_check: 'Domain check',
        export: 'Data export',
      };

  const familyLabels: Record<TaskFamily, string> = {
    outlook: 'Outlook',
    gmail: 'Gmail',
  };

  const originLabels: Record<TaskOrigin, string> = isZh
    ? {
        manual: '手动触发',
        system: '定时巡检',
      }
    : {
        manual: 'Manual',
        system: 'Scheduled',
      };

  const refreshItemStateLabels: Record<string, string> = isZh
    ? {
        not_started: '未开始',
        running: '执行中',
        succeeded: '成功',
        failed: '失败',
        skipped: '已跳过',
        unknown: '结果未明',
        canceled: '已取消',
      }
    : {
        not_started: 'Not started',
        running: 'Running',
        succeeded: 'Succeeded',
        failed: 'Failed',
        skipped: 'Skipped',
        unknown: 'Unknown',
        canceled: 'Canceled',
      };

  const batchResultLabels: Record<string, string> = isZh
    ? {
        total: '目标总数',
        pending: '待启动',
        waiting: '等待收信',
        review: '待人工复核',
        confirmed: '已确认',
        missed: '超时未收',
        incomplete: '证据不足',
        stopped: '已停止',
        corrected: '人工更正',
      }
    : {
        total: 'Total targets',
        pending: 'Pending',
        waiting: 'Waiting',
        review: 'Needs review',
        confirmed: 'Confirmed',
        missed: 'Missed',
        incomplete: 'Incomplete',
        stopped: 'Stopped',
        corrected: 'Corrected',
      };

  const exportFileStatusLabels: Record<TaskExportFileStatus, string> = isZh
    ? {
        ready: '可下载',
        expired: '文件已过期',
        revoked: '已撤销',
        unavailable: '不可用',
        none: '未生成',
      }
    : {
        ready: 'Ready',
        expired: 'File expired',
        revoked: 'Revoked',
        unavailable: 'Unavailable',
        none: 'No file',
      };

  const exportDatasetLabels: Record<string, string> = isZh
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

  const exportScopeModeLabels: Record<string, string> = isZh
    ? {
        matching: '当前筛选',
        selected: '本页已选',
      }
    : {
        matching: 'Matching filter',
        selected: 'Selected on page',
      };

  const publicReasonLabels: Record<string, string> = isZh
    ? {
        IMPORT_NOT_RESUMABLE_RESUBMIT: '导入任务中断后不可续跑，请重新提交原文件（已导入项将自动去重跳过）。',
        DOMAIN_CHECK_INTERRUPTED: '巡检在执行期间被中断。',
        DOMAIN_CHECK_ERROR: '巡检过程中出现异常。',
        WORKER_UNAVAILABLE: '当前暂无可用执行节点，任务已排队等待。',
        STOPPED_BY_USER: '已按用户请求停止任务。',
        EXPORT_GENERATION_INTERRUPTED: '生成已中断，无法续跑，请返回原表格重新导出。',
        EXPORT_FILE_EXPIRED: '文件已过期，任务历史保留，可返回原列表重新导出。',
        EXPORT_PERMISSION_REVOKED: '权限或归属范围已变更，相关模块或导出权限已被撤销，无法继续下载。',
        EXPORT_SCOPE_REVOKED: '权限或归属范围已变更，整份导出文件已拒绝交付。',
        EXPORT_PARENT_DELETED: '权限或归属范围已变更，关联的源任务已被删除，文件不再可用。',
        EXPORT_SNAPSHOT_CORRUPTED: '快照校验失败，导出交付已关闭，请返回原表格重新导出。',
        EXPORT_GENERATION_FAILED: '导出文件生成失败，请返回原表格重新导出。',
        EXPORT_NOT_READY: '导出文件尚未生成完成，请稍后刷新查看。',
      }
    : {
        IMPORT_NOT_RESUMABLE_RESUBMIT:
          'Import jobs cannot be resumed after interruption. Resubmit the original file (existing accounts will be deduplicated).',
        DOMAIN_CHECK_INTERRUPTED: 'The domain check run was interrupted.',
        DOMAIN_CHECK_ERROR: 'An error occurred during the domain check run.',
        WORKER_UNAVAILABLE: 'No execution worker is currently available; the task is waiting in queue.',
        STOPPED_BY_USER: 'Stopped by user request.',
        EXPORT_GENERATION_INTERRUPTED:
          'Generation was interrupted and cannot be resumed. Return to the source table to export again.',
        EXPORT_FILE_EXPIRED:
          'File has expired. Task history is preserved; return to the source list to export again.',
        EXPORT_PERMISSION_REVOKED:
          'Permissions or scope changed: module or export permission was revoked, so this file cannot be downloaded.',
        EXPORT_SCOPE_REVOKED:
          'Permissions or target scope changed; delivery of this export file was refused.',
        EXPORT_PARENT_DELETED:
          'Permissions or ownership scope changed: the source task was deleted and the file is no longer available.',
        EXPORT_SNAPSHOT_CORRUPTED:
          'Snapshot integrity verification failed and delivery was closed. Return to the source table to export again.',
        EXPORT_GENERATION_FAILED:
          'Export file generation failed. Return to the source table to export again.',
        EXPORT_NOT_READY: 'The export file is not ready yet. Please refresh shortly.',
      };

  return {
    isZh,
    dash: '—',
    pages: {
      app: {
        title: isZh ? '任务中心' : 'Task Center',
        hint: isZh
          ? '统一查看本人的外部刷新、外部导入、批量核对与数据导出任务进度；关闭抽屉或离开页面不会中断后台任务。'
          : 'Track your remote refresh, remote import, batch review, and data export tasks. Closing the drawer or leaving this page never stops background jobs.',
        toolbarAria: isZh ? '个人任务筛选工具栏' : 'Workspace task toolbar',
        tableAria: isZh ? '个人任务列表' : 'Workspace task table',
        statsAria: isZh ? '个人任务状态统计' : 'Workspace task summary',
        searchPlaceholder: isZh ? '搜索任务标题、引用号、厂商或编号...' : 'Search title, task ref, provider, or ID...',
        emptyTitle: isZh ? '暂无个人任务记录' : 'No personal tasks yet',
        emptyDescription: isZh
          ? '在外部邮箱发起批量刷新/导入、在批量核对中启动任务或发起后台快照导出后，进度会实时汇集到这里。'
          : 'Start a remote refresh/import, batch review, or background export job to track its live progress here.',
      },
      admin: {
        title: isZh ? '站点任务中心' : 'Admin Task Center',
        hint: isZh
          ? '按当前管理模块权限查看全站共享巡检任务与本人发起的管理导出任务（不含他人个人任务，不提供越权停止或重试）。'
          : 'View shared site inspections and your own admin export tasks authorized by your current permissions (personal workspace tasks are excluded).',
        toolbarAria: isZh ? '管理任务筛选工具栏' : 'Admin task toolbar',
        tableAria: isZh ? '管理任务列表' : 'Admin task table',
        statsAria: isZh ? '管理任务状态统计' : 'Admin task summary',
        searchPlaceholder: isZh ? '搜索巡检或导出标题、引用号、触发方式或编号...' : 'Search inspection/export title, task ref, trigger, or ID...',
        emptyTitle: isZh ? '暂无站点任务记录' : 'No site tasks yet',
        emptyDescription: isZh
          ? '手动或定时触发的站点域名巡检以及您发起的管理导出任务会按权限在此展示。'
          : 'Site domain inspections and admin export tasks you initiated appear here according to your permissions.',
        noVisibleSourcesTitle: isZh ? '当前账号暂无可见的站点任务来源' : 'No visible admin task sources',
        noVisibleSourcesDescription: isZh
          ? '管理端任务中心仅按当前业务权限投影站点共享巡检任务与本人发起的管理导出任务（不包含个人工作台任务）。需要「域名管理与巡检 (domains)」或「数据导出 (exports)」权限后才可查看对应任务记录。'
          : 'Admin Task Center only projects shared site inspections and your own admin export tasks allowed by your current module permissions (personal workspace tasks are never included). Domain management (domains) or data export (exports) permission is required.',
      },
    } satisfies Record<
      TaskSide,
      {
        title: string;
        hint: string;
        toolbarAria: string;
        tableAria: string;
        statsAria: string;
        searchPlaceholder: string;
        emptyTitle: string;
        emptyDescription: string;
        noVisibleSourcesTitle?: string;
        noVisibleSourcesDescription?: string;
      }
    >,
    filters: {
      timeRangeAria: isZh ? '按任务受理时间筛选' : 'Filter by accepted time',
      kindLabel: isZh ? '类型' : 'Type',
      statusLabel: isZh ? '状态' : 'Status',
      familyLabel: isZh ? '厂商' : 'Provider',
      originLabel: isZh ? '触发方式' : 'Origin',
      all: isZh ? '全部' : 'All',
      sortAria: isZh ? '任务排序方式' : 'Sort tasks',
      sortAcceptedAt: isZh ? '按受理时间' : 'By accepted time',
      sortUpdatedAt: isZh ? '按更新时间' : 'By updated time',
      sortStatus: isZh ? '按任务状态' : 'By status',
      sortAscTitle: isZh ? '当前升序，点击切换为降序' : 'Ascending — switch to descending',
      sortDescTitle: isZh ? '当前降序，点击切换为升序' : 'Descending — switch to ascending',
      sortToDescAria: isZh ? '切换为降序' : 'Switch to descending',
      sortToAscAria: isZh ? '切换为升序' : 'Switch to ascending',
      reset: isZh ? '重置' : 'Reset',
      refresh: isZh ? '刷新' : 'Refresh',
    },
    stats: {
      total: isZh ? '全部' : 'Total',
      active: isZh ? '进行中' : 'Active',
      completed: isZh ? '已完成' : 'Completed',
      attention: isZh ? '部分失败/异常' : 'Attention',
      stopped: isZh ? '已停止' : 'Stopped',
      unavailable: isZh ? '任务统计不可用' : 'Task stats unavailable',
    },
    columns: {
      task: isZh ? '任务标识' : 'Task',
      status: isZh ? '状态' : 'Status',
      progress: isZh ? '进度与分项' : 'Progress & Breakdown',
      acceptedAt: isZh ? '受理时间' : 'Accepted',
      finishedAt: isZh ? '完成时间 / 耗时' : 'Finished / Duration',
      actions: isZh ? '操作' : 'Actions',
    },
    breakdown: {
      succeeded: isZh ? '成功' : 'OK',
      failed: isZh ? '失败' : 'Fail',
      unknown: isZh ? '未明' : 'Unknown',
      skipped: isZh ? '跳过' : 'Skip',
      total: isZh ? '总量' : 'Total',
      processed: isZh ? '已处理' : 'Done',
      stopRequestedTag: isZh ? '已请求停止' : 'Stop requested',
      unknownHighlight: (count: number) =>
        isZh ? `未明 ${count}` : `${count} unknown`,
    },
    actions: {
      viewDetail: isZh ? '查看详情' : 'Details',
      openSource: isZh ? '前往业务页' : 'Open page',
      openBatchReview: isZh ? '前往核对页' : 'Open batch review',
      openExternalAccounts: isZh ? '前往外部邮箱' : 'Open external accounts',
      openDomainInspections: isZh ? '前往巡检页' : 'Open inspections',
      download: isZh ? '下载' : 'Download',
      downloadFile: isZh ? '下载文件' : 'Download',
      downloading: isZh ? '下载中...' : 'Downloading...',
      stop: isZh ? '停止任务' : 'Stop task',
      stopping: isZh ? '停止中...' : 'Stopping...',
      closeDrawer: isZh ? '关闭详情' : 'Close details',
      retryLoad: isZh ? '重试加载' : 'Retry',
    },
    stream: {
      live: isZh ? '实时同步中' : 'Live',
      reconnecting: isZh ? '重连补读中' : 'Reconnecting',
    },
    drawer: {
      title: isZh ? '任务详情' : 'Task Details',
      closeHint: isZh
        ? '关闭此详情抽屉不会停止后台任务，仅结束当前详情观察。'
        : 'Closing this drawer does not stop any background task; it only closes the inspector.',
      inaccessibleTitle: isZh ? '该任务不可访问或不存在' : 'Task unavailable or not found',
      inaccessibleDescription: isZh
        ? '当前账号无权查看该任务，或任务引用无效。'
        : 'Your account cannot access this task, or the task reference is invalid.',
      loadErrorTitle: isZh ? '加载任务详情失败' : 'Failed to load task details',
      metaTaskRef: isZh ? '任务引用' : 'Task Ref',
      metaRevision: isZh ? '修订号' : 'Revision',
      metaAcceptedAt: isZh ? '受理时间' : 'Accepted At',
      metaStartedAt: isZh ? '开始时间' : 'Started At',
      metaFinishedAt: isZh ? '完成时间' : 'Finished At',
      metaDuration: isZh ? '执行耗时' : 'Duration',
      metaSourceStatus: isZh ? '原始状态' : 'Source Status',
      metaPublicReason: isZh ? '状态说明' : 'Reason',
      stopSuccess: isZh ? '已提交停止请求，任务将安全收尾。' : 'Stop request submitted.',
      stopFailed: isZh ? '停止任务失败，请刷新后重试。' : 'Failed to stop task.',
      refresh: {
        sectionTitle: isZh ? '刷新项七态分布' : 'Refresh Item States (7-State)',
        unknownWarningTitle: isZh ? '存在在途未明项，不会自动重跑，请独立核对' : 'In-flight unknown items will not auto-rerun — please verify separately',
        unknownWarningBody: (count: number) =>
          isZh
            ? `共有 ${count} 项处于「结果未明」状态（可能因节点失租或中断）。系统绝不会自动重跑这些项，也仅会按规则续跑原名单中仍获权且未开始的项。`
            : `${count} item(s) are in an unknown state (e.g., due to worker interruption). They will never be auto-rerun; recovery only continues still-authorized not-started items from the original list.`,
        concurrency: isZh ? '并发度' : 'Concurrency',
        persistedItems: isZh ? '持久化名单' : 'Persisted list',
        yes: isZh ? '是' : 'Yes',
        no: isZh ? '否' : 'No',
        logsTitle: isZh ? '最近脱敏刷新日志' : 'Recent Sanitized Refresh Logs',
        emptyLogs: isZh ? '暂无刷新日志' : 'No refresh logs yet',
        colAddress: isZh ? '邮箱地址' : 'Address',
        colStatus: isZh ? '状态' : 'Status',
        colImported: isZh ? '新增邮件' : 'Imported',
        colError: isZh ? '公开原因' : 'Public Reason',
        colTime: isZh ? '时间' : 'Time',
      },
      import: {
        sectionTitle: isZh ? '导入分项统计' : 'Import Breakdown',
        notResumableTitle: isZh ? '导入任务不可续跑' : 'Import jobs cannot be resumed',
        notResumableBody: isZh
          ? '导入任务不保存待导入凭据，中断后不可继续导入，请前往外部邮箱重新提交原文件（已导入项将自动去重跳过）。'
          : 'Import jobs do not store pending credentials and cannot resume after interruption. Return to External Accounts and resubmit the original file (already imported items will be deduplicated and skipped).',
        created: isZh ? '已创建' : 'Created',
        skipped: isZh ? '去重跳过' : 'Skipped',
        rejected: isZh ? '校验拒绝' : 'Rejected',
        failed: isZh ? '执行失败' : 'Failed',
        degraded: isZh ? '验活降级（子集）' : 'Degraded (subset)',
        storageStopped: isZh ? '存储停拉（子集）' : 'Storage stopped (subset)',
        subsetHint: isZh
          ? '注：「验活降级」与「存储停拉」属于已处理/已创建项中的子集指标，不与主计数重复相加。'
          : 'Note: "Degraded" and "Storage stopped" are subsets of processed/created items and are not double-counted.',
        verifyLive: isZh ? '验活检查' : 'Live verify',
        logsTitle: isZh ? '最近脱敏导入日志' : 'Recent Sanitized Import Logs',
        emptyLogs: isZh ? '暂无导入日志' : 'No import logs yet',
        colLine: isZh ? '行号' : 'Line',
      },
      batchReview: {
        sectionTitle: isZh ? '核对轮次与结果分布' : 'Review Rounds & Result Counts',
        mode: isZh ? '核对模式' : 'Mode',
        modePrecise: isZh ? '精准核对' : 'Precise',
        modeQuick: isZh ? '快速核对' : 'Quick',
        currentRound: isZh ? '当前轮次' : 'Current Round',
        checkUntil: isZh ? '补核截止时间' : 'Check Until',
        durationMinutes: isZh ? '核对窗口' : 'Window',
        minutesUnit: (mins: number) => (isZh ? `${mins} 分钟` : `${mins} min`),
        roundsTitle: isZh ? '轮次记录' : 'Rounds',
        emptyRounds: isZh ? '尚未开轮' : 'No rounds started yet',
        colRoundId: isZh ? '轮次 ID' : 'Round ID',
        colRoundStatus: isZh ? '状态' : 'Status',
        colDeadline: isZh ? '收信截止' : 'Deadline',
        colCheckUntil: isZh ? '补核截止' : 'Check Until',
      },
      domainCheck: {
        sectionTitle: isZh ? '域名巡检概览（跨管理员只读）' : 'Domain Inspection Overview (Read-only)',
        readOnlyNotice: isZh
          ? '共享巡检任务按当前域名模块权限跨管理员只读展示，不提供停止或重试越权控制。'
          : 'Shared domain checks are read-only across administrators with domains permission. No stop or retry controls are granted here.',
        trigger: isZh ? '触发方式' : 'Trigger',
        totalDomains: isZh ? '总域数' : 'Total Domains',
        checkedDomains: isZh ? '已检查' : 'Checked',
        passedDomains: isZh ? '通过' : 'Passed',
        failedDomains: isZh ? '异常' : 'Failed',
        recordsTitle: isZh ? '最近逐域 MX 记录' : 'Recent Per-Domain MX Records',
        emptyRecords: isZh ? '暂无逐域记录' : 'No domain check records yet',
        colDomain: isZh ? '域名' : 'Domain',
        colExpectedMx: isZh ? '期望 MX' : 'Expected MX',
        colMxStatus: isZh ? 'MX / 泛解析' : 'MX / Wildcard',
        colResult: isZh ? '结果' : 'Result',
        colLatency: isZh ? '耗时' : 'Latency',
      },
      export: {
        sectionTitle: isZh ? '快照导出详情与文件状态' : 'Snapshot Export & File Lifecycle',
        dataset: isZh ? '数据集' : 'Dataset',
        format: isZh ? '格式' : 'Format',
        scopeMode: isZh ? '范围模式' : 'Scope',
        rows: isZh ? '导出行数 / 已写行数' : 'Exported / Written Rows',
        filename: isZh ? '文件名' : 'Filename',
        fileSize: isZh ? '文件大小' : 'File Size',
        finishedAt: isZh ? '完成时间' : 'Finished At',
        expiresAt: isZh ? '到期时间' : 'Expires At',
        retentionHours: isZh ? '保留期' : 'Retention',
        retentionHoursValue: (hours: number) => (isZh ? `保留 ${hours} 小时` : `${hours}h retention`),
        fileStatus: isZh ? '文件状态' : 'File Status',
        notResumableTitle: isZh ? '导出任务中断不可续跑' : 'Export cannot be resumed',
        notResumableBody: isZh
          ? '生成已中断，无法续跑，请返回原表格重新导出。'
          : 'Generation was interrupted and cannot be resumed. Return to the source table to export again.',
        expiresInline: (value: string) => (isZh ? `到期 ${value}` : `Expires ${value}`),
        downloadSuccess: (filename: string) =>
          isZh ? `已开始下载 ${filename}` : `Download started: ${filename}`,
        downloadExpired: isZh
          ? '导出文件已过期，无法下载，任务历史保留，请返回原列表重新导出。'
          : 'This export file has expired and can no longer be downloaded. Return to the source list to export again.',
        downloadForbidden: isZh
          ? '无权下载该导出文件，权限或归属范围可能已变更。'
          : 'You are not authorized to download this export file. Permissions or scope may have changed.',
        downloadFailed: isZh
          ? '导出文件下载失败，请稍后刷新后重试。'
          : 'Failed to download export file. Please refresh and try again.',
      },
    },
    statusLabels,
    kindLabels,
    familyLabels,
    originLabels,
    refreshItemStateLabels,
    batchResultLabels,
    exportFileStatusLabels,
    exportDatasetLabels,
    exportScopeModeLabels,
    publicReasonLabels,
    getStatusLabel(status: string): string {
      return statusLabels[status as TaskStatus] ?? status;
    },
    getKindLabel(kind: string): string {
      return kindLabels[kind as TaskKind] ?? kind;
    },
    getFamilyLabel(family: string | undefined): string {
      if (!family) return '';
      return familyLabels[family as TaskFamily] ?? family;
    },
    getOriginLabel(origin: string | undefined): string {
      if (!origin) return '';
      return originLabels[origin as TaskOrigin] ?? origin;
    },
    getExportFileStatusLabel(fileStatus: string | undefined): string {
      if (!fileStatus) return '';
      return exportFileStatusLabels[fileStatus as TaskExportFileStatus] ?? fileStatus;
    },
    getExportDatasetLabel(dataset: string | undefined): string {
      if (!dataset) return '';
      return exportDatasetLabels[dataset] ?? dataset;
    },
    getExportScopeModeLabel(scopeMode: string | undefined): string {
      if (!scopeMode) return '';
      return exportScopeModeLabels[scopeMode] ?? scopeMode;
    },
    getPublicReasonText(code: string | undefined): string {
      if (!code) return '';
      return publicReasonLabels[code] ?? code;
    },
  };
}

export function useTaskCenterCopy() {
  const language = useAppStore((state) => state.language);
  return getTaskCenterCopy(language);
}
