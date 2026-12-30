/**
 * Q7 搜索词隐私保护与历史项恢复模块。
 *
 * 约定：
 * 1. 自由搜索关键词（q / search / domainSearch / feedbackSearch / shareSearch / webhookSearch / csQ）
 *    绝不写入可复制地址栏 URL；URL 仅保留非敏感标记 `has_q=1`。
 * 2. 实际搜索词按「账号 ID × 历史项标识 × 页面路径 × 搜索槽」隔离存于 sessionStorage，
 *    同标签页刷新、后退、前进可精准恢复。
 * 3. 复制带 `has_q=1` 链接到新标签页、换号或本地槽位丢失时，显式返回缺失态，
 *    提示并暂停范围/批量动作，绝不静默放宽筛选范围。
 */

export const HAS_SEARCH_MARKER_PARAM = 'has_q';
export const HAS_SEARCH_MARKER_VALUE = '1';

export const PRIVATE_SEARCH_PARAM_NAMES = new Set<string>([
  'q',
  'search',
  'domainSearch',
  'feedbackSearch',
  'shareSearch',
  'webhookSearch',
  'csQ',
]);

const STORAGE_PREFIX = 'jovemail.q7.search:';
export const HISTORY_ENTRY_KEY_FIELD = 'jovemailEntryKey';

let activeUserId: number | null = null;
let lastNotifiedUserId: number | null = null;
let fallbackCounter = 0;
const userIdListeners = new Set<() => void>();

function notifyUserIdListeners(): void {
  for (const listener of userIdListeners) {
    listener();
  }
}

/** 订阅当前账号 ID 变更（供 useTableUrlState 通过 useSyncExternalStore 响应）。 */
export function subscribeSearchPrivacyUserId(listener: () => void): () => void {
  userIdListeners.add(listener);
  return () => {
    userIdListeners.delete(listener);
  };
}

/**
 * 渲染前置无副作用同步当前账号 ID（仅更新内存快照，不清理 sessionStorage、不触发外部通知），
 * 确保首次 F5 刷新挂载子组件时即可读到真实 `u{id}` 槽；旧账号清理与订阅者通知由 useLayoutEffect 中的 setSearchPrivacyUserId 统一执行。
 */
export function syncSearchPrivacyUserIdQuietly(nextUserId: number | null): void {
  activeUserId = nextUserId;
}

/** 同步当前已登录账号 ID 并可靠通知所有订阅方；换号或登出时清理上一账号槽，确认登录有效账号时顺带清理残留 anon: 槽。 */
export function setSearchPrivacyUserId(nextUserId: number | null): void {
  const prevNotified = lastNotifiedUserId;
  activeUserId = nextUserId;
  if (prevNotified === nextUserId) return;
  lastNotifiedUserId = nextUserId;
  if (prevNotified !== null && prevNotified !== nextUserId) {
    clearPrivateSearchSlotsForUser(prevNotified);
  }
  if (nextUserId !== null) {
    clearPrivateSearchSlotsForUser(null);
  }
  notifyUserIdListeners();
}

export function getSearchPrivacyUserId(): number | null {
  return activeUserId;
}

function accountScopeKey(overrideUserId?: number | null): string {
  const id = overrideUserId !== undefined ? overrideUserId : activeUserId;
  return id === null ? 'anon' : `u${id}`;
}

export function createHistoryEntryKey(): string {
  fallbackCounter += 1;
  if (typeof crypto !== 'undefined' && typeof crypto.randomUUID === 'function') {
    return crypto.randomUUID();
  }
  return `entry-${Date.now().toString(36)}-${fallbackCounter.toString(36)}`;
}

/** 从指定 history state 对象读取历史项标识（优先 jovemailEntryKey，其次 __TSR_key / key）。 */
export function readHistoryEntryKeyFromState(state: unknown): string | null {
  if (!state || typeof state !== 'object') return null;
  const record = state as Record<string, unknown>;
  const existing = record[HISTORY_ENTRY_KEY_FIELD] ?? record.__TSR_key ?? record.key;
  return typeof existing === 'string' && existing.length > 0 ? existing : null;
}

/** 读取当前浏览器历史项的稳定标识（不主动修改 history.state）。 */
export function readCurrentHistoryEntryKey(): string | null {
  if (typeof window === 'undefined') return null;
  return readHistoryEntryKeyFromState(window.history.state);
}

/** 确保当前历史项拥有稳定标识；若尚无则原地补齐，不新增历史栈项。 */
export function ensureCurrentHistoryEntryKey(): string {
  const existing = readCurrentHistoryEntryKey();
  if (existing) return existing;
  const created = createHistoryEntryKey();
  if (typeof window !== 'undefined') {
    try {
      const currentState =
        window.history.state && typeof window.history.state === 'object'
          ? (window.history.state as Record<string, unknown>)
          : {};
      window.history.replaceState(
        { ...currentState, [HISTORY_ENTRY_KEY_FIELD]: created },
        document.title
      );
    } catch {
      // 某些受限环境可能拒绝 replaceState
    }
  }
  return created;
}

/** 在 replace 场景下构造保留原 `jovemailEntryKey` 的 state，防止 replace 换 key 导致槽位丢失。 */
export function preserveHistoryEntryKey(
  baseState?: unknown,
  explicitKey?: string | null
): Record<string, unknown> {
  const existing =
    baseState && typeof baseState === 'object' ? { ...(baseState as Record<string, unknown>) } : {};
  const entryKey =
    (explicitKey && explicitKey.length > 0 ? explicitKey : null) ??
    readHistoryEntryKeyFromState(existing) ??
    readCurrentHistoryEntryKey() ??
    createHistoryEntryKey();
  return {
    ...existing,
    [HISTORY_ENTRY_KEY_FIELD]: entryKey,
  };
}

/** 为 pushState 构造携带全新历史项标识的 state，避免与前一项串槽。 */
export function nextPushedHistoryState(
  baseState?: unknown,
  explicitKey?: string
): { state: Record<string, unknown>; entryKey: string } {
  const existing =
    baseState && typeof baseState === 'object' ? { ...(baseState as Record<string, unknown>) } : {};
  const entryKey = explicitKey && explicitKey.length > 0 ? explicitKey : createHistoryEntryKey();
  return {
    entryKey,
    state: {
      ...existing,
      [HISTORY_ENTRY_KEY_FIELD]: entryKey,
    },
  };
}

function buildSlotStorageKey(
  pathname: string,
  slot: string,
  entryKey: string,
  overrideUserId?: number | null
): string {
  const normalizedPath = pathname.replace(/\/+$/, '') || '/';
  return `${STORAGE_PREFIX}${accountScopeKey(overrideUserId)}:${entryKey}:${normalizedPath}:${slot}`;
}

export function savePrivateSearchKeyword(
  pathname: string,
  slot: string,
  keyword: string,
  entryKey?: string,
  overrideUserId?: number | null
): void {
  if (typeof window === 'undefined') return;
  const resolvedEntryKey = entryKey || ensureCurrentHistoryEntryKey();
  const storageKey = buildSlotStorageKey(pathname, slot, resolvedEntryKey, overrideUserId);
  const trimmed = keyword.trim();
  try {
    if (!trimmed) {
      window.sessionStorage.removeItem(storageKey);
    } else {
      window.sessionStorage.setItem(storageKey, keyword);
    }
  } catch {
    // sessionStorage 不可用或已满时静默降级，不阻断页面
  }
}

export function readPrivateSearchKeyword(
  pathname: string,
  slot: string,
  entryKey?: string | null,
  overrideUserId?: number | null
): string | null {
  if (typeof window === 'undefined') return null;
  const resolvedEntryKey = entryKey ?? readCurrentHistoryEntryKey();
  if (!resolvedEntryKey) return null;
  const storageKey = buildSlotStorageKey(pathname, slot, resolvedEntryKey, overrideUserId);
  try {
    return window.sessionStorage.getItem(storageKey);
  } catch {
    return null;
  }
}

export function clearPrivateSearchKeyword(
  pathname: string,
  slot: string,
  entryKey?: string | null,
  overrideUserId?: number | null
): void {
  if (typeof window === 'undefined') return;
  const resolvedEntryKey = entryKey ?? readCurrentHistoryEntryKey();
  if (!resolvedEntryKey) return;
  const storageKey = buildSlotStorageKey(pathname, slot, resolvedEntryKey, overrideUserId);
  try {
    window.sessionStorage.removeItem(storageKey);
  } catch {
    // ignore
  }
}

/** 清理指定账号（或全部）的本地私密搜索槽，防止换号/登出残留。 */
export function clearPrivateSearchSlotsForUser(userId?: number | null): void {
  if (typeof window === 'undefined') return;
  const prefix =
    userId === undefined ? STORAGE_PREFIX : `${STORAGE_PREFIX}${accountScopeKey(userId)}:`;
  try {
    for (let index = window.sessionStorage.length - 1; index >= 0; index -= 1) {
      const key = window.sessionStorage.key(index);
      if (key?.startsWith(prefix)) {
        window.sessionStorage.removeItem(key);
      }
    }
  } catch {
    // ignore
  }
}

/** 判断 query 字符串或 hash 中是否包含自由搜索明文参数。 */
export function hasPlaintextSearchParams(params: URLSearchParams): boolean {
  for (const name of PRIVATE_SEARCH_PARAM_NAMES) {
    const val = params.get(name);
    if (val !== null && val.trim().length > 0) return true;
  }
  return false;
}

/**
 * 从 URLSearchParams 中提取并剥离所有自由搜索关键词参数，
 * 返回被剥离的（参数名 -> 关键词）集合以及是否携带了非空词。
 */
export function stripPrivateSearchParams(
  params: URLSearchParams,
  extraParamNames?: readonly string[]
): { stripped: Array<{ name: string; value: string }>; hadKeyword: boolean } {
  const names = new Set(PRIVATE_SEARCH_PARAM_NAMES);
  if (extraParamNames) {
    for (const extra of extraParamNames) {
      if (extra) names.add(extra);
    }
  }
  const stripped: Array<{ name: string; value: string }> = [];
  for (const name of names) {
    if (!params.has(name)) continue;
    const raw = params.get(name) ?? '';
    params.delete(name);
    if (raw.trim()) {
      stripped.push({ name, value: raw });
    }
  }
  return { stripped, hadKeyword: stripped.length > 0 };
}

/**
 * 将首次从旧链接或手动粘贴带入的明文搜索词接管到本地私密槽，
 * 并在参数中仅保留非敏感的 `has_q=1` 标记。
 */
export function absorbLegacySearchParams(
  pathname: string,
  params: URLSearchParams,
  entryKey?: string,
  extraParamNames?: readonly string[]
): { absorbed: boolean; entryKey?: string } {
  const { stripped, hadKeyword } = stripPrivateSearchParams(params, extraParamNames);
  if (!hadKeyword) return { absorbed: false };
  const resolvedEntryKey = entryKey || ensureCurrentHistoryEntryKey();
  for (const item of stripped) {
    savePrivateSearchKeyword(pathname, item.name, item.value, resolvedEntryKey);
  }
  params.set(HAS_SEARCH_MARKER_PARAM, HAS_SEARCH_MARKER_VALUE);
  return { absorbed: true, entryKey: resolvedEntryKey };
}

export function hasSearchMarker(params: URLSearchParams): boolean {
  return params.get(HAS_SEARCH_MARKER_PARAM) === HAS_SEARCH_MARKER_VALUE;
}
