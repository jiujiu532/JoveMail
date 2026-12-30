import type {
  ConsoleTaskDetail,
  ConsoleTaskPage,
  ConsoleTaskSummary,
  TaskStatus,
  TaskStreamDeltaEvent,
  TaskStreamSnapshotEvent,
} from './types';

const TERMINAL_TASK_STATUSES: ReadonlySet<string> = new Set<TaskStatus>([
  'completed',
  'failed',
  'stopped',
  'expired',
]);

const ACTIVE_TASK_STATUSES: ReadonlySet<string> = new Set<TaskStatus>([
  'queued',
  'running',
  'waiting_worker',
]);

/** 判断任务状态是否为终态（completed | failed | stopped | expired）。 */
export function isTerminalTaskStatus(status: string | null | undefined): boolean {
  if (!status) return false;
  return TERMINAL_TASK_STATUSES.has(status);
}

/** 判断任务状态是否为活跃态（queued | running | waiting_worker）。 */
export function isActiveTaskStatus(status: string | null | undefined): boolean {
  if (!status) return false;
  return ACTIVE_TASK_STATUSES.has(status);
}

function parseIsoMs(value: string | null | undefined): number {
  if (!value) return 0;
  const ms = Date.parse(value);
  return Number.isNaN(ms) ? 0 : ms;
}

function sanitizeActionsForMonotonicState(
  actions: readonly string[],
  status: TaskStatus,
  stopRequested: boolean
): string[] {
  if (!stopRequested && isActiveTaskStatus(status)) {
    return [...actions];
  }
  return actions.filter((action) => action !== 'stop');
}

/**
 * 基于 `(task_ref, revision)` 的单调防倒退任务摘要合并器：
 * 1. 仅当 `prev.task_ref === next.task_ref` 才合并，否则原样保留 `prev`；
 * 2. `next.revision < prev.revision` 直接丢弃（迟到事件绝不倒退）；
 * 3. 同 `revision` 时终态（completed/failed/stopped/expired）优先于活跃态（queued/running/waiting_worker），
 *    且 `stop_requested: true` 绝不回退为 `false`。
 */
export function mergeTaskSummary(
  prev: ConsoleTaskSummary,
  next: ConsoleTaskSummary
): ConsoleTaskSummary {
  if (prev.task_ref !== next.task_ref) {
    return prev;
  }

  if (next.revision < prev.revision) {
    return prev;
  }

  if (next.revision > prev.revision) {
    const mergedStopRequested =
      prev.stop_requested && isActiveTaskStatus(prev.status) && prev.kind !== 'batch_review'
        ? true
        : next.stop_requested;
    return {
      ...next,
      stop_requested: mergedStopRequested,
      available_actions: sanitizeActionsForMonotonicState(
        next.available_actions,
        next.status,
        mergedStopRequested
      ),
    };
  }

  // 相同 revision：终态优先于活跃态，且 stop_requested: true 绝不回退为 false
  const stopRequested = Boolean(prev.stop_requested || next.stop_requested);

  if (isTerminalTaskStatus(prev.status) && isActiveTaskStatus(next.status)) {
    return {
      ...prev,
      stop_requested: stopRequested,
      available_actions: sanitizeActionsForMonotonicState(
        prev.available_actions,
        prev.status,
        stopRequested
      ),
    };
  }

  if (isActiveTaskStatus(prev.status) && isTerminalTaskStatus(next.status)) {
    return {
      ...next,
      stop_requested: stopRequested,
      available_actions: sanitizeActionsForMonotonicState(
        next.available_actions,
        next.status,
        stopRequested
      ),
    };
  }

  // 均非终态/活跃态冲突时，若 prev 为 partial 且 next 为活跃态也阻止倒退
  if (prev.status === 'partial' && isActiveTaskStatus(next.status)) {
    return {
      ...prev,
      stop_requested: stopRequested,
      available_actions: sanitizeActionsForMonotonicState(
        prev.available_actions,
        prev.status,
        stopRequested
      ),
    };
  }

  const prevUpdated = parseIsoMs(prev.updated_at);
  const nextUpdated = parseIsoMs(next.updated_at);
  const pickNext =
    nextUpdated > prevUpdated ||
    (nextUpdated === prevUpdated &&
      (next.processed > prev.processed ||
        (next.stop_requested && !prev.stop_requested) ||
        (next.status === 'partial' && isActiveTaskStatus(prev.status))));

  const base = pickNext ? next : prev;
  return {
    ...base,
    stop_requested: stopRequested,
    available_actions: sanitizeActionsForMonotonicState(
      base.available_actions,
      base.status,
      stopRequested
    ),
  };
}

/**
 * 将服务端列表响应与现有缓存页做 `(task_ref, revision)` 单调防倒退合并：
 * - 对 `next.items` 中在 `prev.items` 已存在同 `task_ref` 的行调用 `mergeTaskSummary(prevItem, nextItem)`；
 * - 完整保留服务端分页元信息与 `summary`。
 */
export function mergeTaskPageWithIncoming(
  prev: ConsoleTaskPage | undefined,
  next: ConsoleTaskPage
): ConsoleTaskPage {
  if (!prev || prev.items.length === 0 || next.items.length === 0) {
    return next;
  }
  const prevByRef = new Map<string, ConsoleTaskSummary>();
  for (const item of prev.items) {
    prevByRef.set(item.task_ref, item);
  }
  let changed = false;
  const mergedItems = next.items.map((nextItem) => {
    const prevItem = prevByRef.get(nextItem.task_ref);
    if (!prevItem) return nextItem;
    const merged = mergeTaskSummary(prevItem, nextItem);
    if (merged !== nextItem) {
      changed = true;
    }
    return merged;
  });
  return changed ? { ...next, items: mergedItems } : next;
}

function isPrevAheadAtSameRevision(
  prev: ConsoleTaskSummary,
  next: ConsoleTaskSummary
): boolean {
  if (
    (isTerminalTaskStatus(prev.status) || prev.status === 'partial') &&
    isActiveTaskStatus(next.status)
  ) {
    return true;
  }
  if (
    isActiveTaskStatus(prev.status) &&
    (isTerminalTaskStatus(next.status) || next.status === 'partial')
  ) {
    return false;
  }
  const prevUpdated = parseIsoMs(prev.updated_at);
  const nextUpdated = parseIsoMs(next.updated_at);
  if (nextUpdated !== prevUpdated) {
    return nextUpdated < prevUpdated;
  }
  if (next.processed !== prev.processed) {
    return next.processed < prev.processed;
  }
  return Boolean(prev.stop_requested && !next.stop_requested);
}

/** 计算轻量 delta 合并时的 stop_requested；batch_review 开启新活跃轮时不继承旧轮 stop_requested。 */
export function resolveDeltaStopRequested(
  prev: Pick<ConsoleTaskSummary, 'kind' | 'revision' | 'stop_requested'>,
  delta: Pick<TaskStreamDeltaEvent, 'revision' | 'status' | 'stop_requested'>
): boolean {
  if (
    prev.kind === 'batch_review' &&
    delta.revision > prev.revision &&
    isActiveTaskStatus(delta.status)
  ) {
    return Boolean(delta.stop_requested);
  }
  return Boolean(prev.stop_requested || delta.stop_requested || delta.status === 'stopped');
}

/** 详情对象的单调防倒退合并器，防止迟到详情响应覆盖已推进的状态或拼接较旧的 detail。 */
export function mergeTaskDetail(
  prev: ConsoleTaskDetail | undefined,
  next: ConsoleTaskDetail
): ConsoleTaskDetail {
  if (!prev || prev.task_ref !== next.task_ref) {
    return next;
  }
  if (next.revision < prev.revision) {
    return prev;
  }
  const mergedSummary = mergeTaskSummary(prev, next);
  const keepPrevDetail =
    next.revision === prev.revision && isPrevAheadAtSameRevision(prev, next);
  return {
    ...mergedSummary,
    detail: keepPrevDetail ? prev.detail : next.detail,
  };
}

function isFullTaskSummary(
  event: TaskStreamDeltaEvent | ConsoleTaskSummary
): event is ConsoleTaskSummary {
  return 'source_id' in event && 'accepted_at' in event;
}

export type MergeTaskPageResult = {
  page: ConsoleTaskPage;
  updated: boolean;
  needsRefetch: boolean;
};

/**
 * 将单条任务流事件（或完整摘要）单调合并到分页缓存中：
 * - 若事件比当前缓存旧或同 revision 倒退，则丢弃并返回 `updated: false, needsRefetch: false`；
 * - 若命中当前页并推进状态/修订号，则原地单调更新并返回 `updated: true, needsRefetch: true`；
 * - 若未命中当前页（例如新任务或跨页条目），则保持原页不变并标记 `needsRefetch: true` 交由受控补读。
 */
export function mergeTaskPageWithEvent(
  page: ConsoleTaskPage,
  event: TaskStreamDeltaEvent | ConsoleTaskSummary
): MergeTaskPageResult {
  const index = page.items.findIndex((item) => item.task_ref === event.task_ref);
  if (index < 0) {
    return { page, updated: false, needsRefetch: true };
  }

  const prev = page.items[index];

  if (isFullTaskSummary(event)) {
    if (event.revision < prev.revision) {
      return { page, updated: false, needsRefetch: false };
    }
    if (
      event.revision === prev.revision &&
      isTerminalTaskStatus(prev.status) &&
      isActiveTaskStatus(event.status)
    ) {
      return { page, updated: false, needsRefetch: false };
    }
    const merged = mergeTaskSummary(prev, event);
    const changed =
      merged.revision !== prev.revision ||
      merged.status !== prev.status ||
      merged.stop_requested !== prev.stop_requested ||
      merged.processed !== prev.processed ||
      merged.succeeded !== prev.succeeded ||
      merged.failed !== prev.failed ||
      merged.skipped !== prev.skipped ||
      merged.unknown !== prev.unknown ||
      merged.updated_at !== prev.updated_at;
    if (!changed) {
      return { page, updated: false, needsRefetch: false };
    }
    const nextItems = [...page.items];
    nextItems[index] = merged;
    return {
      page: { ...page, items: nextItems },
      updated: true,
      needsRefetch: merged.status !== prev.status || merged.revision > prev.revision,
    };
  }

  // 轻量 TaskStreamDeltaEvent（仅含 task_ref / revision / status / stop_requested）
  if (event.revision < prev.revision) {
    return { page, updated: false, needsRefetch: false };
  }
  if (
    event.revision === prev.revision &&
    (isTerminalTaskStatus(prev.status) || prev.status === 'partial') &&
    isActiveTaskStatus(event.status)
  ) {
    return { page, updated: false, needsRefetch: false };
  }

  const candidateStopRequested = resolveDeltaStopRequested(prev, event);
  const candidate: ConsoleTaskSummary = {
    ...prev,
    revision: event.revision,
    status: event.status,
    stop_requested: candidateStopRequested,
    available_actions: sanitizeActionsForMonotonicState(
      prev.available_actions,
      event.status,
      candidateStopRequested
    ),
  };
  const merged = mergeTaskSummary(prev, candidate);
  const changed =
    merged.revision !== prev.revision ||
    merged.status !== prev.status ||
    merged.stop_requested !== prev.stop_requested ||
    merged.available_actions.length !== prev.available_actions.length;

  if (!changed) {
    return { page, updated: false, needsRefetch: false };
  }

  const nextItems = [...page.items];
  nextItems[index] = merged;
  return {
    page: { ...page, items: nextItems },
    updated: true,
    needsRefetch: true,
  };
}

/**
 * 将流首帧快照与当前分页缓存做单调合并：
 * - 仅原地更新已存在于当前页的同 `task_ref` 行（受单调防倒退保护）；
 * - 绝不用未筛选的全量 snapshot 覆盖带筛选条件页的 `summary`；
 * - 若快照出现当前页未包含的新任务或更新了已有行，返回 `needsRefetch: true`。
 */
export function mergeTaskPageWithSnapshot(
  page: ConsoleTaskPage,
  snapshot: TaskStreamSnapshotEvent
): MergeTaskPageResult {
  if (!Array.isArray(snapshot.items) || snapshot.items.length === 0) {
    return { page, updated: false, needsRefetch: false };
  }

  let currentPage = page;
  let anyUpdated = false;
  let anyNeedsRefetch = false;

  for (const item of snapshot.items) {
    const result = mergeTaskPageWithEvent(currentPage, item);
    currentPage = result.page;
    if (result.updated) anyUpdated = true;
    if (result.needsRefetch) anyNeedsRefetch = true;
  }

  return {
    page: currentPage,
    updated: anyUpdated,
    needsRefetch: anyNeedsRefetch,
  };
}
