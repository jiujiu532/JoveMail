import type { components } from '../../types/internal.generated';

export type TaskSide = components['schemas']['ConsoleTaskSide'];
export type TaskKind = components['schemas']['ConsoleTaskKind'];
export type TaskStatus = components['schemas']['ConsoleTaskStatus'];
export type TaskFamily = 'gmail' | 'outlook';
export type TaskOrigin = 'manual' | 'system';
export type TaskSortKey = 'accepted_at' | 'updated_at' | 'status';
export type TaskSortDirection = 'asc' | 'desc';

export type ConsoleTaskSummary = components['schemas']['ConsoleTaskSummary'];
export type ConsoleTaskStatsSummary = components['schemas']['ConsoleTaskStatsSummary'];
export type ConsoleTaskPage = components['schemas']['ConsoleTaskPage'];
export type ConsoleTaskDetail = components['schemas']['ConsoleTaskDetail'];

export type TaskListQueryParams = {
  page: number;
  perPage: number;
  kind?: string;
  status?: string;
  family?: string;
  origin?: string;
  q?: string;
  createdFrom?: string;
  createdBefore?: string;
  sort?: TaskSortKey;
  direction?: TaskSortDirection;
};

export type TaskRemoteRefreshLogDTO = {
  id: number;
  connection_id: number;
  address: string;
  status: string;
  imported: number;
  source?: string;
  error?: string;
  created_at: string;
};

export type TaskRemoteRefreshDetail = {
  family: TaskFamily | string;
  concurrency: number;
  has_persisted_items: boolean;
  request_id?: string;
  item_counts: Record<string, number>;
  recent_logs: TaskRemoteRefreshLogDTO[];
};

export type TaskRemoteImportLogDTO = {
  id: number;
  line: number;
  address: string;
  status: string;
  connection_id?: number | null;
  imported_messages: number;
  error?: string;
  created_at: string;
};

export type TaskRemoteImportDetail = {
  family: TaskFamily | string;
  verify_live: boolean;
  concurrency: number;
  total: number;
  processed: number;
  created: number;
  skipped: number;
  rejected: number;
  degraded: number;
  storage_stopped: number;
  failed: number;
  resumable: boolean;
  resubmit_hint_code: string;
  recent_logs: TaskRemoteImportLogDTO[];
};

export type TaskBatchRoundDTO = {
  id: number;
  status: string;
  started_at: string;
  deadline: string;
  check_until: string;
  ended_at?: string | null;
};

export type TaskBatchReviewDetail = {
  mode: string;
  duration_minutes: number;
  round_id?: number | null;
  check_until?: string | null;
  result_counts: Record<string, number>;
  rounds: TaskBatchRoundDTO[];
};

export type TaskDomainCheckRecordDTO = {
  id: number;
  domain_id: number;
  domain: string;
  expected_mx: string;
  mx_verified: boolean;
  wildcard_ok: boolean;
  status: string;
  duration_ms: number;
  created_at: string;
};

export type TaskDomainCheckDetail = {
  trigger: string;
  origin: TaskOrigin | string;
  total: number;
  checked: number;
  passed: number;
  failed: number;
  recent_records: TaskDomainCheckRecordDTO[];
};

export type TaskStreamSnapshotEvent = {
  side: TaskSide;
  items: ConsoleTaskSummary[];
  summary: ConsoleTaskStatsSummary;
  server_time: string;
};

export type TaskStreamDeltaEvent = {
  side: TaskSide;
  owner_id?: number;
  required_perm?: string;
  task_ref: string;
  kind: TaskKind;
  revision: number;
  status: TaskStatus;
  stop_requested?: boolean;
};

export type TaskStreamAuthzChangedEvent = {
  reason: string;
  authz_revision: number;
};

export type TaskStreamPayload =
  | TaskStreamSnapshotEvent
  | TaskStreamDeltaEvent
  | TaskStreamAuthzChangedEvent;
