import { api, postJSON } from '../../api';
import type {
  ConsoleTaskDetail,
  ConsoleTaskPage,
  ConsoleTaskSummary,
  TaskListQueryParams,
  TaskSide,
} from './types';

/** 构造统一任务中心列表查询参数（自动剔除默认值 all/空串）。 */
export function buildTaskListQuery(side: TaskSide, params: TaskListQueryParams): string {
  const search = new URLSearchParams();
  search.set('page', String(Math.max(1, Math.floor(params.page || 1))));
  search.set('per_page', String(Math.max(1, Math.floor(params.perPage || 50))));

  if (params.kind && params.kind !== 'all') {
    search.set('kind', params.kind);
  }
  if (params.status && params.status !== 'all') {
    search.set('status', params.status);
  }
  if (side === 'app' && params.family && params.family !== 'all') {
    search.set('family', params.family);
  }
  if (side === 'admin' && params.origin && params.origin !== 'all') {
    search.set('origin', params.origin);
  }
  const trimmedQ = params.q?.trim();
  if (trimmedQ) {
    search.set('q', trimmedQ);
  }
  if (params.createdFrom?.trim()) {
    search.set('created_from', params.createdFrom.trim());
  }
  if (params.createdBefore?.trim()) {
    search.set('created_before', params.createdBefore.trim());
  }
  if (params.sort) {
    search.set('sort', params.sort);
  }
  if (params.direction) {
    search.set('direction', params.direction);
  }
  return search.toString();
}

export function fetchAppTasks(params: TaskListQueryParams, signal?: AbortSignal) {
  return api<ConsoleTaskPage>(`/api/app/tasks?${buildTaskListQuery('app', params)}`, { signal });
}

export function fetchAdminTasks(params: TaskListQueryParams, signal?: AbortSignal) {
  return api<ConsoleTaskPage>(`/api/admin/tasks?${buildTaskListQuery('admin', params)}`, { signal });
}

export function fetchAppTaskDetail(taskRef: string, signal?: AbortSignal) {
  return api<ConsoleTaskDetail>(`/api/app/tasks/${encodeURIComponent(taskRef)}`, { signal });
}

export function fetchAdminTaskDetail(taskRef: string, signal?: AbortSignal) {
  return api<ConsoleTaskDetail>(`/api/admin/tasks/${encodeURIComponent(taskRef)}`, { signal });
}

export function getTaskStreamUrl(side: TaskSide): string {
  return side === 'admin' ? '/api/admin/tasks/stream' : '/api/app/tasks/stream';
}

export type StopTaskTarget = Pick<
  ConsoleTaskSummary,
  'side' | 'kind' | 'source_id' | 'family' | 'round_id' | 'available_actions'
>;

/**
 * 仅对显式声明 `available_actions.includes('stop')` 的本人任务执行对应领域的受权停止命令：
 * - 绝不对管理端共享巡检（domain_check）发起任何控制请求；
 * - 绝不提供通用重试命令；
 * - 批量核对停止时强制附带 `round_id`，防止旧轮指令误停新轮。
 */
export async function stopConsoleTask(task: StopTaskTarget): Promise<void> {
  if (task.side !== 'app' || !task.available_actions.includes('stop')) {
    throw new Error('This task does not permit stopping.');
  }

  if (task.kind === 'remote_refresh') {
    const family = task.family?.trim();
    if (!family) {
      throw new Error('Missing remote mailbox family for refresh job stop.');
    }
    await postJSON(
      `/api/remote-connections/refresh-jobs/${task.source_id}/stop?family=${encodeURIComponent(family)}`,
      {}
    );
    return;
  }

  if (task.kind === 'remote_import') {
    const family = task.family?.trim();
    if (!family) {
      throw new Error('Missing remote mailbox family for import job stop.');
    }
    await postJSON(
      `/api/remote-connections/import-jobs/${task.source_id}/stop?family=${encodeURIComponent(family)}`,
      {}
    );
    return;
  }

  if (task.kind === 'batch_review') {
    if (task.round_id == null || task.round_id <= 0) {
      throw new Error('Missing active round_id for batch review stop.');
    }
    await postJSON(`/api/batch-tasks/${task.source_id}/stop`, {
      round_id: task.round_id,
    });
    return;
  }

  throw new Error(`Unsupported stop action for task kind: ${task.kind}`);
}
