import { getAppRouterBridge, navigateViaRouter } from '../../lib/routerBridge';

const STORAGE_PREFIX = 'jovemail.batchReview.returnSearch';

/** 仅允许回传结构化非敏感查询参数，严禁把自由词搜索参数或 has_q 写入兜底存储。 */
const ALLOWED_RETURN_PARAMS = new Set([
  'page',
  'pageSize',
  'per_page',
  'status',
  'mode',
  'created_from',
  'created_before',
  'sort',
  'direction',
]);

export type BatchReviewHistoryState = {
  fromBatchReviewList?: boolean;
  batchReviewReturnSearch?: string;
};

function storageKeyForUser(userId: number): string {
  return `${STORAGE_PREFIX}:u${Math.floor(userId)}`;
}

/** 剥离所有自由词搜索参数（q/search/keyword/has_q），仅保留结构化列表筛选/排序/分页参数。 */
export function sanitizeBatchReviewReturnSearch(rawSearch: string): string {
  if (!rawSearch) return '';
  const source = new URLSearchParams(rawSearch.startsWith('?') ? rawSearch.slice(1) : rawSearch);
  const clean = new URLSearchParams();
  for (const [key, value] of source.entries()) {
    if (ALLOWED_RETURN_PARAMS.has(key) && value.trim() !== '') {
      clean.set(key, value);
    }
  }
  const serialized = clean.toString();
  return serialized ? `?${serialized}` : '';
}

export function saveBatchReviewReturnSearch(userId: number, rawSearch: string): string {
  const sanitized = sanitizeBatchReviewReturnSearch(rawSearch);
  if (typeof window === 'undefined') return sanitized;
  try {
    const key = storageKeyForUser(userId);
    if (sanitized) {
      window.sessionStorage.setItem(key, sanitized);
    } else {
      window.sessionStorage.removeItem(key);
    }
  } catch {
    // 隐私模式或存储配额满时安全忽略
  }
  return sanitized;
}

export function readBatchReviewReturnSearch(userId: number): string {
  if (typeof window === 'undefined') return '';
  try {
    const raw = window.sessionStorage.getItem(storageKeyForUser(userId)) ?? '';
    return sanitizeBatchReviewReturnSearch(raw);
  } catch {
    return '';
  }
}

/** 从 W05 列表进入 D02 详情：保留历史栈条目以供原生后退恢复完整条件（含 Q7 私密词），同时传递脱敏结构化 query 兜底。 */
export function openBatchReviewDetail(userId: number, taskId: number): void {
  const bridge = getAppRouterBridge();
  const currentSearch =
    bridge?.history.location.search ??
    (typeof window !== 'undefined' ? window.location.search : '');
  const sanitized = saveBatchReviewReturnSearch(userId, currentSearch);
  const state: BatchReviewHistoryState = {
    fromBatchReviewList: true,
    batchReviewReturnSearch: sanitized,
  };
  navigateViaRouter(`/app/batch-review/${taskId}`, { state });
}

/** 从 D02 详情点击「返回任务列表」：若前一项为同源列表则优先原生 history.back() 保留完整状态与 Q7 私密槽，否则回退导航到 /app/batch-review。 */
export function returnToBatchReviewList(userId: number, fallback: () => void): void {
  const bridge = getAppRouterBridge();
  if (bridge) {
    const rawState = (bridge.history.location.state ??
      (typeof window !== 'undefined' ? window.history.state : null)) as
      | BatchReviewHistoryState
      | null
      | undefined;
    if (rawState?.fromBatchReviewList && bridge.history.canGoBack()) {
      bridge.history.back({ ignoreBlocker: true });
      return;
    }
    const savedSearch =
      sanitizeBatchReviewReturnSearch(rawState?.batchReviewReturnSearch ?? '') ||
      readBatchReviewReturnSearch(userId);
    if (savedSearch) {
      navigateViaRouter(`/app/batch-review${savedSearch}`, { ignoreBlocker: true });
      return;
    }
  }
  fallback();
}
