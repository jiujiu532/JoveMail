import type { BusinessAdminPermission } from '../admin/permissions';

/** 统一快照导出归属视角（个人工作台 / 管理后台，两面严格隔离）。 */
export type ConsoleExportSide = 'app' | 'admin';

/** 统一快照导出支持的规范文件格式。 */
export type ConsoleExportFormat = 'xlsx' | 'csv';

/**
 * 规范数据集 ID（与后端 `internal/apispec/internal_contract.go` 的 `ConsoleExportResource` 一一对应）。
 * 严禁将自绑外部邮箱的专用导出混入该集合。
 */
export type ConsoleExportResource =
  | 'admin_users'
  | 'admin_orders'
  | 'admin_transactions'
  | 'admin_donate_ledgers'
  | 'admin_remote_inventory'
  | 'admin_audit_logs'
  | 'app_batch_results';

export type ConsoleExportScopeMode = 'matching' | 'selected';

export type ConsoleExportSortDirection = 'asc' | 'desc';

/** 导出任务状态（与后端任务中心状态枚举及 models.ExportJob 保持一致）。 */
export type ConsoleExportStatus =
  | 'queued'
  | 'claimed'
  | 'running'
  | 'waiting_worker'
  | 'completed'
  | 'failed'
  | 'stopped'
  | 'interrupted'
  | 'partial'
  | 'expired';

/** 独立于任务状态的文件生命周期状态（文件过期或撤权绝不篡改任务已完成终态）。 */
export type ConsoleExportFileStatus =
  | 'ready'
  | 'expired'
  | 'revoked'
  | 'unavailable'
  | 'none';

/** `POST /api/{app,admin}/exports` 规范请求载荷。 */
export type ConsoleExportCreateRequest = {
  resource: ConsoleExportResource;
  scope_mode: ConsoleExportScopeMode;
  filters?: Record<string, unknown>;
  selected_ids?: string[];
  page?: number;
  per_page?: number;
  sort?: string;
  direction?: ConsoleExportSortDirection;
  columns: string[];
  format: ConsoleExportFormat;
  request_id: string;
};

/** `POST /api/{app,admin}/exports` 返回 202 异步受理时的标准响应体。 */
export type ConsoleExportAccepted = {
  task_ref: string;
  export_id: string;
  accepted_at: string;
  row_count: number;
  status: ConsoleExportStatus;
};

/** `GET /api/{app,admin}/exports` 列表项模型。 */
export type ConsoleExportRecord = {
  export_id: string;
  task_ref: string;
  resource: ConsoleExportResource;
  format: ConsoleExportFormat;
  status: ConsoleExportStatus;
  file_status: ConsoleExportFileStatus;
  row_count: number;
  written_rows?: number;
  artifact_filename?: string;
  artifact_size_bytes?: number;
  file_size_bytes?: number;
  scope_mode?: ConsoleExportScopeMode;
  reason_code?: string;
  downloadable: boolean;
  accepted_at?: string | null;
  created_at: string;
  completed_at?: string | null;
  finished_at?: string | null;
  expires_at?: string | null;
};

/** `GET /api/{app,admin}/exports` 分页响应。 */
export type ConsoleExportPage = {
  items: ConsoleExportRecord[];
  page: number;
  per_page: number;
  total: number;
  total_pages: number;
};

/** `submitConsoleExport` 自动分流结果（同步 200 直下 vs 异步 202 后台任务）。 */
export type ConsoleExportSubmitResult =
  | {
      mode: 'sync';
      filename: string;
      contentType: string;
      sizeBytes: number;
    }
  | {
      mode: 'async';
      accepted: ConsoleExportAccepted;
    };

/** `downloadConsoleExport` 二进制安全下载结果。 */
export type ConsoleExportDownloadResult = {
  filename: string;
  contentType: string;
  sizeBytes: number;
};

export type ExportResourceMeta = {
  resource: ConsoleExportResource;
  side: ConsoleExportSide;
  /** 管理端数据集对应的源业务权限；个人端为 null。 */
  sourcePermission: BusinessAdminPermission | null;
};

/** 7 类规范数据集的视角与源权限映射（唯一真源）。 */
export const EXPORT_RESOURCE_META: Readonly<Record<ConsoleExportResource, ExportResourceMeta>> = {
  admin_users: {
    resource: 'admin_users',
    side: 'admin',
    sourcePermission: 'users',
  },
  admin_orders: {
    resource: 'admin_orders',
    side: 'admin',
    sourcePermission: 'orders',
  },
  admin_transactions: {
    resource: 'admin_transactions',
    side: 'admin',
    sourcePermission: 'transactions',
  },
  admin_donate_ledgers: {
    resource: 'admin_donate_ledgers',
    side: 'admin',
    sourcePermission: 'donations',
  },
  admin_remote_inventory: {
    resource: 'admin_remote_inventory',
    side: 'admin',
    sourcePermission: 'inventory',
  },
  admin_audit_logs: {
    resource: 'admin_audit_logs',
    side: 'admin',
    sourcePermission: 'audit',
  },
  app_batch_results: {
    resource: 'app_batch_results',
    side: 'app',
    sourcePermission: null,
  },
};

export function getExportSideForResource(resource: ConsoleExportResource): ConsoleExportSide {
  return EXPORT_RESOURCE_META[resource].side;
}

export function getAdminPermissionForExportResource(
  resource: ConsoleExportResource
): BusinessAdminPermission | null {
  return EXPORT_RESOURCE_META[resource].sourcePermission;
}
