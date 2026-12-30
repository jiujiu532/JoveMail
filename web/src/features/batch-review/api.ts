import { api, ApiError, postJSON } from '../../api';
import type { MailboxInfo, PaginatedResponse } from '../../api';
import type {
  AppBatchTaskItemsPageResponse,
  AppBatchTasksPageResponse,
  Candidate,
  Correction,
  Draft,
  TargetInput,
  Task,
} from './types';

const base = '/api/batch-tasks';
const appBase = '/api/app/batch-tasks';
export const taskPath = (id: number) => `${base}/${id}`;
export const taskKey = (userId: number, id: number) => ['batch-tasks', userId, id] as const;
export const appBatchTasksRootKey = (userId: number) =>
  ['batch-tasks', userId, 'app-list'] as const;
export const appBatchTaskItemsRootKey = (userId: number, id: number) =>
  ['batch-tasks', userId, id, 'items'] as const;
export const isActive = (task?: Task) => task?.status === 'running' || task?.status === 'checking';

export function isRejection(error: unknown): error is ApiError {
  return (
    error instanceof ApiError &&
    (error.kind === 'business' ||
      (error.kind === 'http' && error.status >= 400 && error.status < 500))
  );
}

export function listTasks(signal?: AbortSignal) {
  return api<Task[]>(base, signal ? { signal } : undefined);
}

export function fetchAppBatchTasks(params: URLSearchParams, signal?: AbortSignal) {
  const qs = params.toString();
  return api<AppBatchTasksPageResponse>(
    qs ? `${appBase}?${qs}` : appBase,
    signal ? { signal } : undefined
  );
}

export function fetchAppBatchTaskItems(
  taskId: number,
  params: URLSearchParams,
  signal?: AbortSignal
) {
  const qs = params.toString();
  return api<AppBatchTaskItemsPageResponse>(
    qs ? `${appBase}/${taskId}/items?${qs}` : `${appBase}/${taskId}/items`,
    signal ? { signal } : undefined
  );
}

export function listMailboxes(page: number, query: string, signal?: AbortSignal) {
  const params = new URLSearchParams({ scope: 'own', page: String(page), per_page: '10' });
  if (query) params.set('q', query);
  return api<PaginatedResponse<MailboxInfo>>(
    `/api/mailboxes?${params}`,
    signal ? { signal } : undefined
  );
}

export function listCandidates(id: number, targetId: number, signal?: AbortSignal) {
  return api<Candidate[]>(
    `${taskPath(id)}/candidates?target_id=${targetId}`,
    signal ? { signal } : undefined
  );
}

// 摘要不能用来开轮，缺行或响应归属不符时只允许重新读取。
function checkDetail(task: Task, id: number) {
  if (
    !task ||
    task.id !== id ||
    !Number.isSafeInteger(id) ||
    id <= 0 ||
    !Array.isArray(task.targets) ||
    task.total < 1 ||
    task.targets.length !== task.total ||
    new Set(task.targets.map((target) => target.id)).size !== task.total
  ) {
    throw new Error('Incomplete task detail');
  }
  return task;
}

export async function getTask(id: number, signal?: AbortSignal) {
  return checkDetail(await api<Task>(taskPath(id), signal ? { signal } : undefined), id);
}

export async function createDraft(body: Draft) {
  const task = await postJSON<Task>(base, body);
  checkDetail(task, task.id);
  const requested = new Set(body.targets.map(({ email }) => email.toLowerCase()));
  if (
    task.status !== 'draft' ||
    task.total !== requested.size ||
    !task.targets?.every(({ email }) => requested.delete(email.toLowerCase()))
  ) {
    throw new Error('Unexpected draft scope');
  }
  return task;
}

export type TaskChange =
  | { action: 'start'; body: { split: boolean; targets?: TargetInput[] } }
  | { action: 'stop'; body: { round_id: number } }
  | { action: 'correct'; body: Correction }
  | { action: 'delete' };

export async function changeTask(id: number, change: TaskChange) {
  if (change.action === 'delete') {
    await removeResource(taskPath(id));
    return null;
  }
  return checkDetail(await postJSON<Task>(`${taskPath(id)}/${change.action}`, change.body), id);
}

export async function removeResource(path: string) {
  const result = await api<{ ok: boolean }>(path, { method: 'DELETE' });
  if (result?.ok !== true) throw new Error('Deletion not confirmed');
}
