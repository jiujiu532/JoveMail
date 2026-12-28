import { useCallback, useMemo, useState } from 'react';

export type TableViewDensity = 'default' | 'compact';
export type TableViewConsoleMode = 'workspace' | 'admin';

export type TableViewColumnDescriptor = {
  key: string;
  role?: 'actions';
  hideable?: boolean;
  /** 默认是否隐藏 */
  defaultHidden?: boolean;
  /** 是否锁定列顺序（默认 select 与 actions 列自动锁定在首/尾；任意列设 lockedOrder: true 均锁定默认槽位） */
  lockedOrder?: boolean;
  /** 允许的最小列宽（px），默认 80 */
  minWidthPx?: number;
  /** 允许的最大列宽（px），默认 520 */
  maxWidthPx?: number;
};

export type StoredTableViewPreferences = {
  hiddenColumnKeys: string[];
  columnOrder: string[];
  columnWidths: Record<string, number>;
  density: TableViewDensity;
};

export type UseTableViewPreferencesOptions = {
  /** 表格稳定标识（如 admin-orders / admin-quota-alerts） */
  tableId: string;
  /** 控制台视角（workspace | admin），跨视角严格隔离 */
  mode: TableViewConsoleMode;
  /** 当前账号 ID（空/未登录时隔离为 anon），跨账号严格隔离 */
  userId?: number | null;
  /** 当前表布局 schema 版本，升级时自动隔离旧版本 */
  schemaVersion?: number;
  /** 当前获权且已登记的列集合 */
  columns: readonly TableViewColumnDescriptor[];
  /** 默认行密度 */
  defaultDensity?: TableViewDensity;
  /** 可选自定义 origin（默认 window.location.origin） */
  origin?: string;
};

export type UseTableViewPreferencesResult = {
  storageKey: string;
  hiddenColumnKeys: string[];
  columnOrder: string[];
  columnWidths: Record<string, number>;
  density: TableViewDensity;
  /** 是否相对默认视图存在任意自定义（列显隐 / 顺序 / 宽度 / 密度） */
  isCustomized: boolean;
  setHiddenColumnKeys: (keys: string[]) => void;
  setColumnOrder: (order: string[]) => void;
  moveColumn: (columnKey: string, direction: 'up' | 'down') => void;
  setColumnWidth: (columnKey: string, widthPx: number | null) => void;
  setDensity: (density: TableViewDensity) => void;
  /** 仅清除并恢复当前表视图偏好，绝不影响其他表或账号 */
  resetView: () => void;
};

export const TABLE_VIEW_STORAGE_PREFIX = 'jovemail.tableView';
export const DEFAULT_MIN_COLUMN_WIDTH_PX = 80;
export const DEFAULT_MAX_COLUMN_WIDTH_PX = 520;

function resolveOrigin(overrideOrigin?: string): string {
  if (overrideOrigin && overrideOrigin.trim()) return overrideOrigin.trim();
  if (typeof window !== 'undefined' && window.location?.origin) {
    return window.location.origin;
  }
  return 'local';
}

export function buildTableViewStorageKey(params: {
  origin?: string;
  userId?: number | null;
  mode: TableViewConsoleMode;
  tableId: string;
  schemaVersion?: number;
}): string {
  const version = Math.max(1, Math.floor(params.schemaVersion ?? 1));
  const origin = resolveOrigin(params.origin);
  const userScope =
    typeof params.userId === 'number' && Number.isFinite(params.userId)
      ? `u${Math.floor(params.userId)}`
      : 'anon';
  return `${TABLE_VIEW_STORAGE_PREFIX}.v${version}:${origin}:${userScope}:${params.mode}:${params.tableId}`;
}

function isPinnedLeading(column: TableViewColumnDescriptor): boolean {
  return column.key === 'select' && column.lockedOrder !== false;
}

function isPinnedTrailing(column: TableViewColumnDescriptor): boolean {
  return column.role === 'actions' && column.lockedOrder !== false;
}

export function isTableColumnOrderLocked(column: TableViewColumnDescriptor): boolean {
  return column.lockedOrder === true || isPinnedLeading(column) || isPinnedTrailing(column);
}

function isHideable(column: TableViewColumnDescriptor): boolean {
  if (column.key === 'select' || column.role === 'actions') return false;
  return column.hideable !== false;
}

/** 按列的 minWidthPx/maxWidthPx 钳制列宽像素值 */
export function clampTableColumnWidthPx(
  value: unknown,
  column: Pick<TableViewColumnDescriptor, 'minWidthPx' | 'maxWidthPx'>
): number | null {
  if (typeof value !== 'number' || !Number.isFinite(value)) return null;
  const min = Math.max(40, Math.floor(column.minWidthPx ?? DEFAULT_MIN_COLUMN_WIDTH_PX));
  const max = Math.max(min, Math.floor(column.maxWidthPx ?? DEFAULT_MAX_COLUMN_WIDTH_PX));
  return Math.min(max, Math.max(min, Math.round(value)));
}

export function createDefaultTableViewPreferences(
  columns: readonly TableViewColumnDescriptor[],
  defaultDensity: TableViewDensity = 'default'
): StoredTableViewPreferences {
  return {
    hiddenColumnKeys: columns
      .filter((column) => isHideable(column) && Boolean(column.defaultHidden))
      .map((column) => column.key),
    columnOrder: columns.map((column) => column.key),
    columnWidths: {},
    density: defaultDensity,
  };
}

/**
 * 读取/写入前的安全归一化：
 * - 与当前获权且已登记列集合取交集，剔除失效/越权列；
 * - 不可隐藏列绝不进入 hiddenColumnKeys；
 * - 所有 lockedOrder 列（含 select、actions 与任意显式 lockedOrder: true 列）均严格固定在其默认槽位；
 * - 可重排列按存储顺序排列，新增列按默认相对位置补入；
 * - 列宽按 [minWidthPx, maxWidthPx] 钳制，严格丢弃任何非白名单字段（查询词、行数据、勾选 ID、凭据等）。
 */
export function sanitizeTableViewPreferences(
  raw: unknown,
  columns: readonly TableViewColumnDescriptor[],
  defaultDensity: TableViewDensity = 'default'
): StoredTableViewPreferences {
  const defaults = createDefaultTableViewPreferences(columns, defaultDensity);
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) {
    return defaults;
  }

  const record = raw as Record<string, unknown>;
  const columnMap = new Map(columns.map((column) => [column.key, column]));

  // 1. 可见/隐藏列：仅保留获权且可隐藏列
  const hiddenColumnKeys: string[] = [];
  if (Array.isArray(record.hiddenColumnKeys)) {
    for (const item of record.hiddenColumnKeys) {
      if (typeof item !== 'string') continue;
      const column = columnMap.get(item);
      if (!column || !isHideable(column)) continue;
      if (!hiddenColumnKeys.includes(item)) hiddenColumnKeys.push(item);
    }
  } else {
    hiddenColumnKeys.push(...defaults.hiddenColumnKeys);
  }

  // 2. 列顺序：固定全部 lockedOrder 列在各自默认槽位，仅对可重排列套用存储顺序并按默认位置补入新列
  const lockedSlots = new Map<number, string>();
  const movableDefaultKeys: string[] = [];
  columns.forEach((column, index) => {
    if (isTableColumnOrderLocked(column)) {
      lockedSlots.set(index, column.key);
    } else {
      movableDefaultKeys.push(column.key);
    }
  });
  const movableKeySet = new Set(movableDefaultKeys);

  const storedMovableKeys: string[] = [];
  if (Array.isArray(record.columnOrder)) {
    for (const item of record.columnOrder) {
      if (typeof item !== 'string') continue;
      if (!movableKeySet.has(item)) continue;
      if (!storedMovableKeys.includes(item)) storedMovableKeys.push(item);
    }
  }

  const mergedMovable = [...storedMovableKeys];
  for (let defaultIdx = 0; defaultIdx < movableDefaultKeys.length; defaultIdx += 1) {
    const key = movableDefaultKeys[defaultIdx];
    if (mergedMovable.includes(key)) continue;
    let inserted = false;
    for (let prev = defaultIdx - 1; prev >= 0; prev -= 1) {
      const prevIdx = mergedMovable.indexOf(movableDefaultKeys[prev]);
      if (prevIdx >= 0) {
        mergedMovable.splice(prevIdx + 1, 0, key);
        inserted = true;
        break;
      }
    }
    if (!inserted) {
      mergedMovable.splice(Math.min(defaultIdx, mergedMovable.length), 0, key);
    }
  }

  const columnOrder: string[] = [];
  let movableCursor = 0;
  for (let slot = 0; slot < columns.length; slot += 1) {
    const lockedKey = lockedSlots.get(slot);
    if (lockedKey !== undefined) {
      columnOrder.push(lockedKey);
    } else if (movableCursor < mergedMovable.length) {
      columnOrder.push(mergedMovable[movableCursor]);
      movableCursor += 1;
    }
  }

  // 3. 列宽：仅保留获权列并按上下界钳制
  const columnWidths: Record<string, number> = {};
  if (record.columnWidths && typeof record.columnWidths === 'object' && !Array.isArray(record.columnWidths)) {
    const rawWidths = record.columnWidths as Record<string, unknown>;
    for (const column of columns) {
      if (!(column.key in rawWidths)) continue;
      const clamped = clampTableColumnWidthPx(rawWidths[column.key], column);
      if (clamped !== null) {
        columnWidths[column.key] = clamped;
      }
    }
  }

  // 4. 密度
  const density: TableViewDensity =
    record.density === 'default' || record.density === 'compact'
      ? record.density
      : defaultDensity;

  return {
    hiddenColumnKeys,
    columnOrder,
    columnWidths,
    density,
  };
}

function readStoredPreferences(
  storageKey: string,
  columns: readonly TableViewColumnDescriptor[],
  defaultDensity: TableViewDensity
): StoredTableViewPreferences {
  if (typeof window === 'undefined') {
    return createDefaultTableViewPreferences(columns, defaultDensity);
  }
  try {
    const serialized = window.localStorage.getItem(storageKey);
    if (!serialized) {
      return createDefaultTableViewPreferences(columns, defaultDensity);
    }
    const parsed: unknown = JSON.parse(serialized);
    return sanitizeTableViewPreferences(parsed, columns, defaultDensity);
  } catch {
    // JSON 损坏或 localStorage 拒绝访问时安全回退默认视图
    return createDefaultTableViewPreferences(columns, defaultDensity);
  }
}

function writeStoredPreferences(storageKey: string, prefs: StoredTableViewPreferences): void {
  if (typeof window === 'undefined') return;
  try {
    // 严格按白名单序列化，绝不写入任何额外字段
    const payload: StoredTableViewPreferences = {
      hiddenColumnKeys: [...prefs.hiddenColumnKeys],
      columnOrder: [...prefs.columnOrder],
      columnWidths: { ...prefs.columnWidths },
      density: prefs.density,
    };
    window.localStorage.setItem(storageKey, JSON.stringify(payload));
  } catch {
    // 存储配额满或隐私模式禁止写入时保持内存态可用
  }
}

function removeStoredPreferences(storageKey: string): void {
  if (typeof window === 'undefined') return;
  try {
    window.localStorage.removeItem(storageKey);
  } catch {
    // ignore
  }
}

function arePreferencesEqual(
  a: StoredTableViewPreferences,
  b: StoredTableViewPreferences
): boolean {
  if (a.density !== b.density) return false;
  if (a.hiddenColumnKeys.length !== b.hiddenColumnKeys.length) return false;
  if (a.columnOrder.length !== b.columnOrder.length) return false;

  const hiddenSetA = new Set(a.hiddenColumnKeys);
  if (b.hiddenColumnKeys.some((key) => !hiddenSetA.has(key))) return false;
  for (let i = 0; i < a.columnOrder.length; i += 1) {
    if (a.columnOrder[i] !== b.columnOrder[i]) return false;
  }

  const widthKeysA = Object.keys(a.columnWidths);
  const widthKeysB = Object.keys(b.columnWidths);
  if (widthKeysA.length !== widthKeysB.length) return false;
  for (const key of widthKeysA) {
    if (a.columnWidths[key] !== b.columnWidths[key]) return false;
  }
  return true;
}

/**
 * 当前浏览器表格视图偏好 Hook（T05.2）：
 * - 存储键按 origin × userId × mode × tableId × schemaVersion 严格隔离；
 * - 切换账号/视角/表（含 A -> B -> A）时同步更新作用域并重读最新 localStorage，绝不串写或复活已清除旧态；
 * - 持久化写入发生在显式用户交互回调内（不在 React state updater 内执行副作用），严格符合 StrictMode。
 */
export function useTableViewPreferences({
  tableId,
  mode,
  userId = null,
  schemaVersion = 1,
  columns,
  defaultDensity = 'default',
  origin,
}: UseTableViewPreferencesOptions): UseTableViewPreferencesResult {
  const storageKey = useMemo(
    () => buildTableViewStorageKey({ origin, userId, mode, tableId, schemaVersion }),
    [mode, origin, schemaVersion, tableId, userId]
  );

  // 用列签名感知获权列集合变化，确保撤权或新增列即时重新对齐
  const columnsSignature = useMemo(
    () =>
      columns
        .map(
          (col) =>
            `${col.key}:${col.role ?? ''}:${col.hideable ?? ''}:${col.defaultHidden ?? ''}:${col.lockedOrder ?? ''}:${col.minWidthPx ?? ''}:${col.maxWidthPx ?? ''}`
        )
        .join('|'),
    [columns]
  );

  const scopeVersionKey = `${storageKey}@@${columnsSignature}@@${defaultDensity}`;

  const [scopedState, setScopedState] = useState<{
    scope: string;
    prefs: StoredTableViewPreferences;
  }>(() => ({
    scope: scopeVersionKey,
    prefs: readStoredPreferences(storageKey, columns, defaultDensity),
  }));

  // 账号/视角/表/获权列变化时立即同步重读目标键偏好，防止 A -> B -> A 切回时复活旧内存态
  let currentPrefs = scopedState.prefs;
  if (scopedState.scope !== scopeVersionKey) {
    currentPrefs = readStoredPreferences(storageKey, columns, defaultDensity);
    setScopedState({ scope: scopeVersionKey, prefs: currentPrefs });
  }

  const defaults = useMemo(
    () => createDefaultTableViewPreferences(columns, defaultDensity),
    [columns, defaultDensity]
  );

  const commitUpdate = useCallback(
    (updater: (prev: StoredTableViewPreferences) => StoredTableViewPreferences) => {
      const next = sanitizeTableViewPreferences(updater(currentPrefs), columns, defaultDensity);
      writeStoredPreferences(storageKey, next);
      setScopedState({ scope: scopeVersionKey, prefs: next });
    },
    [columns, currentPrefs, defaultDensity, scopeVersionKey, storageKey]
  );

  const setHiddenColumnKeys = useCallback(
    (keys: string[]) => {
      commitUpdate((prev) => ({
        ...prev,
        hiddenColumnKeys: keys,
      }));
    },
    [commitUpdate]
  );

  const setColumnOrder = useCallback(
    (order: string[]) => {
      commitUpdate((prev) => ({
        ...prev,
        columnOrder: order,
      }));
    },
    [commitUpdate]
  );

  const moveColumn = useCallback(
    (columnKey: string, direction: 'up' | 'down') => {
      const targetColumn = columns.find((col) => col.key === columnKey);
      if (!targetColumn || isTableColumnOrderLocked(targetColumn)) return;

      commitUpdate((prev) => {
        const lockedKeys = new Set(columns.filter(isTableColumnOrderLocked).map((col) => col.key));
        const movableIndices: number[] = [];
        prev.columnOrder.forEach((key, index) => {
          if (!lockedKeys.has(key)) movableIndices.push(index);
        });
        const pos = movableIndices.findIndex((orderIdx) => prev.columnOrder[orderIdx] === columnKey);
        if (pos < 0) return prev;
        const swapPos = direction === 'up' ? pos - 1 : pos + 1;
        if (swapPos < 0 || swapPos >= movableIndices.length) return prev;

        const nextOrder = [...prev.columnOrder];
        const idxA = movableIndices[pos];
        const idxB = movableIndices[swapPos];
        [nextOrder[idxA], nextOrder[idxB]] = [nextOrder[idxB], nextOrder[idxA]];
        return {
          ...prev,
          columnOrder: nextOrder,
        };
      });
    },
    [columns, commitUpdate]
  );

  const setColumnWidth = useCallback(
    (columnKey: string, widthPx: number | null) => {
      const targetColumn = columns.find((col) => col.key === columnKey);
      if (!targetColumn) return;

      commitUpdate((prev) => {
        const nextWidths = { ...prev.columnWidths };
        if (widthPx === null) {
          delete nextWidths[columnKey];
        } else {
          const clamped = clampTableColumnWidthPx(widthPx, targetColumn);
          if (clamped !== null) {
            nextWidths[columnKey] = clamped;
          }
        }
        return {
          ...prev,
          columnWidths: nextWidths,
        };
      });
    },
    [columns, commitUpdate]
  );

  const setDensity = useCallback(
    (density: TableViewDensity) => {
      commitUpdate((prev) => ({
        ...prev,
        density,
      }));
    },
    [commitUpdate]
  );

  const resetView = useCallback(() => {
    removeStoredPreferences(storageKey);
    const freshDefaults = createDefaultTableViewPreferences(columns, defaultDensity);
    setScopedState({
      scope: scopeVersionKey,
      prefs: freshDefaults,
    });
  }, [columns, defaultDensity, scopeVersionKey, storageKey]);

  const isCustomized = useMemo(
    () => !arePreferencesEqual(currentPrefs, defaults),
    [currentPrefs, defaults]
  );

  return {
    storageKey,
    hiddenColumnKeys: currentPrefs.hiddenColumnKeys,
    columnOrder: currentPrefs.columnOrder,
    columnWidths: currentPrefs.columnWidths,
    density: currentPrefs.density,
    isCustomized,
    setHiddenColumnKeys,
    setColumnOrder,
    moveColumn,
    setColumnWidth,
    setDensity,
    resetView,
  };
}
