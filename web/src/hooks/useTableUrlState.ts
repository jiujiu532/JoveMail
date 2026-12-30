import { useCallback, useEffect, useMemo, useState, useSyncExternalStore } from 'react';
import {
  clearPrivateSearchKeyword,
  createHistoryEntryKey,
  ensureCurrentHistoryEntryKey,
  getSearchPrivacyUserId,
  HAS_SEARCH_MARKER_PARAM,
  HAS_SEARCH_MARKER_VALUE,
  hasSearchMarker,
  nextPushedHistoryState,
  preserveHistoryEntryKey,
  PRIVATE_SEARCH_PARAM_NAMES,
  readCurrentHistoryEntryKey,
  readHistoryEntryKeyFromState,
  readPrivateSearchKeyword,
  savePrivateSearchKeyword,
  stripPrivateSearchParams,
  subscribeSearchPrivacyUserId,
} from '../lib/searchPrivacy';
import { getAppRouterBridge } from '../lib/routerBridge';
import { isValidIsoTimeRange, type TimeRangeIsoValue } from '../lib/timeRange';

type HistoryMode = 'push' | 'replace';
type SortDirection = 'asc' | 'desc';
type HashSearchSetter = (params: URLSearchParams) => void;
type TableFilterValues = Record<string, string>;
type Updater<T> = T | ((current: T) => T);
type ExplicitStateChanges<TFilters extends TableFilterValues> = {
  search?: boolean;
  pageSize?: boolean;
  filters?: ReadonlyArray<keyof TFilters>;
  sort?: boolean;
  direction?: boolean;
  timeRange?: boolean;
  resetAll?: boolean;
};

const HASH_SEARCH_CHANGE_EVENT = 'jovemail:hash-search-change';
const EMPTY_FILTER_VALUES = {} as TableFilterValues;
const EMPTY_FILTER_PARAMS = {} as Partial<Record<string, string>>;
const EMPTY_FILTER_OPTIONS = {} as Partial<Record<string, readonly string[]>>;
const EMPTY_FILTER_VALIDATORS = {} as Partial<Record<string, (value: string) => boolean>>;
const SORT_DIRECTIONS: readonly SortDirection[] = ['asc', 'desc'];

export type UseTableUrlStateOptions<TFilters extends TableFilterValues = Record<string, never>> = {
  defaultPage?: number;
  defaultPageSize?: number;
  defaultSearch?: string;
  defaultFilters?: TFilters;
  defaultSort?: string;
  defaultDirection?: SortDirection;
  /** 可选按排序字段解析默认方向（未传时统一回退 defaultDirection），同时用于 URL 缺失 direction 的默认解析与写回省略判定 */
  defaultDirectionForSort?: (sort: string) => SortDirection;
  pageParam?: string;
  pageSizeParam?: string;
  searchParam?: string;
  sortParam?: string;
  directionParam?: string;
  sortOptions?: readonly string[];
  createdFromParam?: string;
  createdBeforeParam?: string;
  filterParams?: Partial<Record<keyof TFilters, string>>;
  filterOptions?: Partial<{ [K in keyof TFilters]: readonly TFilters[K][] }>;
  /** 可选动态筛选值校验器（适用于动态正整数 ID 等无法穷举枚举的筛选字段，满足校验即视为合法并可解除该项降级态） */
  filterValidators?: Partial<{ [K in keyof TFilters]: (value: string) => boolean }>;
  pageSizeOptions?: readonly number[];
  historyMode?: HistoryMode;
};

export type ResetTableUrlStateOptions = {
  /** 重置条件时默认保留当前每页条数（T05.1 / UX Q7），传 false 时恢复 defaultPageSize */
  keepPageSize?: boolean;
  /** 重置条件时默认保留当前排序，传 true 时恢复默认排序 */
  resetSort?: boolean;
  mode?: HistoryMode;
};

export type SetSortOptions =
  | HistoryMode
  | {
      mode?: HistoryMode;
      resetPage?: boolean;
    };

export type UseTableUrlStateResult<TFilters extends TableFilterValues> = {
  page: number;
  setPage: (page: Updater<number>, mode?: HistoryMode) => void;
  pageSize: number;
  setPageSize: (pageSize: Updater<number>, mode?: HistoryMode) => void;
  search: string;
  setSearch: (search: Updater<string>, mode?: HistoryMode) => void;
  filters: TFilters;
  setFilters: (filters: Updater<TFilters>, mode?: HistoryMode) => void;
  setFilter: <K extends keyof TFilters>(key: K, value: Updater<TFilters[K]>, mode?: HistoryMode) => void;
  /** 可选 URL 同步排序键（未配置 sortParam 时返回 defaultSort） */
  sort: string;
  /** 可选 URL 同步排序方向 */
  direction: SortDirection;
  setSort: (sort: string, direction?: SortDirection, options?: SetSortOptions) => void;
  /** 可选秒级创建时间范围起点 ISO（仅当配置 createdFromParam 时同步到 URL） */
  createdFrom: string;
  /** 可选秒级创建时间范围排他上界 ISO（仅当配置 createdBeforeParam 时同步到 URL） */
  createdBefore: string;
  /** 便捷组合对象：当且仅当起止均非空时非 null */
  timeRange: TimeRangeIsoValue | null;
  setTimeRange: (range: TimeRangeIsoValue | null, mode?: HistoryMode) => void;
  /** 一键重置搜索词（含私密槽与 has_q=1）、全部下拉筛选与时间范围，回第 1 页并默认保留每页条数 */
  resetAll: (options?: ResetTableUrlStateOptions) => void;
  /** 越界页码纠回最后有效页（使用 replace，不污染浏览器历史） */
  clampPage: (totalPages: number) => void;
  /** Q7：URL 带 `has_q=1` 但当前标签页/账号/历史项未能恢复私密搜索词。 */
  missingSearchKeyword: boolean;
  /** Q7：URL 含非法筛选值、非法时间或不支持的分页容量导致结果范围可能变宽。 */
  queryScopeDegraded: boolean;
  /** Q7：缺词或范围降级且尚未获用户明确确认前，必须暂停依赖筛选范围的批量/范围动作。 */
  scopeActionsPaused: boolean;
  /** 用户明确确认接受放宽后的范围（清除 URL 中的 `has_q=1` 并解除范围动作暂停）。 */
  confirmBroadenedScope: () => void;
};

export function useHashSearchState() {
  const [snapshot, setSnapshot] = useState(() => readCurrentQuerySnapshot());

  useEffect(() => {
    const sync = () => setSnapshot(readCurrentQuerySnapshot());
    window.addEventListener('hashchange', sync);
    window.addEventListener('popstate', sync);
    window.addEventListener(HASH_SEARCH_CHANGE_EVENT, sync);
    const unsubscribeRouter = getAppRouterBridge()?.history.subscribe(sync);
    return () => {
      window.removeEventListener('hashchange', sync);
      window.removeEventListener('popstate', sync);
      window.removeEventListener(HASH_SEARCH_CHANGE_EVENT, sync);
      unsubscribeRouter?.();
    };
  }, []);

  const params = useMemo(() => new URLSearchParams(snapshot.search), [snapshot.search]);
  const setParams = useCallback(
    (
      setter: HashSearchSetter,
      mode: HistoryMode = 'replace',
      explicitEntryKey?: string
    ) => {
      const current = readLocationParts();
      const nextParams = new URLSearchParams(current.search);
      setter(nextParams);
      writeLocationSearch(nextParams, mode, explicitEntryKey);
      setSnapshot(readCurrentQuerySnapshot());
    },
    []
  );

  return {
    params,
    setParams,
    pathname: snapshot.pathname,
    entryKey: snapshot.entryKey,
  };
}

export function useTableUrlState<TFilters extends TableFilterValues = Record<string, never>>(
  options: UseTableUrlStateOptions<TFilters> = {}
): UseTableUrlStateResult<TFilters> {
  const defaultPage = options.defaultPage ?? 1;
  const defaultPageSize = options.defaultPageSize ?? 10;
  const defaultSearch = options.defaultSearch ?? '';
  const defaultFilters = (options.defaultFilters ?? EMPTY_FILTER_VALUES) as TFilters;
  const defaultSort = options.defaultSort ?? '';
  const defaultDirection: SortDirection = options.defaultDirection ?? 'desc';
  const defaultDirectionForSort = options.defaultDirectionForSort;
  const resolveDefaultDirection = useCallback(
    (sortKey: string): SortDirection =>
      defaultDirectionForSort ? defaultDirectionForSort(sortKey) : defaultDirection,
    [defaultDirection, defaultDirectionForSort]
  );
  const pageParam = options.pageParam ?? 'page';
  const pageSizeParam = options.pageSizeParam ?? 'pageSize';
  const searchParam = options.searchParam ?? 'search';
  const sortParam = options.sortParam;
  const directionParam = options.directionParam;
  const sortOptions = options.sortOptions;
  const createdFromParam = options.createdFromParam;
  const createdBeforeParam = options.createdBeforeParam;
  const filterParams = (options.filterParams ?? EMPTY_FILTER_PARAMS) as Partial<Record<keyof TFilters, string>>;
  const filterOptions = (options.filterOptions ?? EMPTY_FILTER_OPTIONS) as Partial<{ [K in keyof TFilters]: readonly TFilters[K][] }>;
  const filterValidators = (options.filterValidators ?? EMPTY_FILTER_VALIDATORS) as Partial<{
    [K in keyof TFilters]: (value: string) => boolean;
  }>;
  const isAllowedFilterValue = useCallback(
    <K extends keyof TFilters>(key: K, value: TFilters[K]): boolean => {
      const validator = filterValidators[key];
      if (validator) return validator(value);
      const allowedValues = filterOptions[key];
      if (allowedValues) return allowedValues.includes(value);
      return true;
    },
    [filterOptions, filterValidators]
  );
  const pageSizeOptions = options.pageSizeOptions;
  // Q2/Q3：查询、排序、翻页、重置默认 replace 当前历史项，不污染后退栈
  const historyMode = options.historyMode ?? 'replace';
  const { params, setParams, pathname, entryKey } = useHashSearchState();
  // 响应式订阅当前账号 ID：换号/登出或首次身份确认后立即重算私密槽
  const privacyUserId = useSyncExternalStore(
    subscribeSearchPrivacyUserId,
    getSearchPrivacyUserId,
    getSearchPrivacyUserId
  );
  const [broadenedConfirmedForKey, setBroadenedConfirmedForKey] = useState<string | null>(null);
  const [privateVersion, setPrivateVersion] = useState(0);

  // Q7：若地址栏仍携带明文搜索词（如直接打开带参链接），首次进入即接管到本地私密槽并立即从 URL 剥离
  useEffect(() => {
    const current = readLocationParts();
    const nextParams = new URLSearchParams(current.search);
    const { stripped, hadKeyword } = stripPrivateSearchParams(nextParams, [searchParam]);
    if (!hadKeyword) return;

    const ensuredEntryKey = ensureCurrentHistoryEntryKey();
    for (const item of stripped) {
      savePrivateSearchKeyword(current.pathname, item.name, item.value, ensuredEntryKey, privacyUserId);
      if (item.name !== searchParam) {
        savePrivateSearchKeyword(current.pathname, searchParam, item.value, ensuredEntryKey, privacyUserId);
      }
    }
    nextParams.set(HAS_SEARCH_MARKER_PARAM, HAS_SEARCH_MARKER_VALUE);
    writeLocationSearch(nextParams, 'replace', ensuredEntryKey);
    setPrivateVersion((v) => v + 1);
  }, [params, pathname, privacyUserId, searchParam]);

  const scopeSnapshotKey = `${privacyUserId ?? 'anon'}|${pathname}|${entryKey ?? 'none'}|${params.toString()}|${privateVersion}`;

  const state = useMemo(() => {
    void privateVersion;
    const rawPage = params.get(pageParam);
    const rawPageSize = params.get(pageSizeParam);
    const page = normalizePositiveInteger(rawPage, defaultPage);
    const { value: pageSize, invalid: invalidPageSize } = normalizePageSizeWithStatus(
      rawPageSize,
      defaultPageSize,
      pageSizeOptions
    );

    const invalidFilterKeys = new Set<keyof TFilters>();
    const filters = Object.keys(defaultFilters).reduce<TFilters>((result, filterKey) => {
      const key = filterKey as keyof TFilters;
      const param = filterParams[key] || filterKey;
      const raw = params.get(param);
      const defaultValue = defaultFilters[key];
      if (raw === null) {
        result[key] = defaultValue;
        return result;
      }
      const value = raw as TFilters[typeof key];
      if (!isAllowedFilterValue(key, value)) {
        invalidFilterKeys.add(key);
        result[key] = defaultValue;
        return result;
      }
      result[key] = value;
      return result;
    }, { ...defaultFilters });

    // 可选排序参数解析
    let sort = defaultSort;
    let invalidSort = false;
    if (sortParam) {
      const rawSort = params.get(sortParam);
      if (rawSort !== null && rawSort.trim() !== '') {
        const trimmed = rawSort.trim();
        if (sortOptions && !sortOptions.includes(trimmed)) {
          invalidSort = true;
        } else {
          sort = trimmed;
        }
      }
    }

    let direction: SortDirection = resolveDefaultDirection(sort);
    let invalidDirection = false;
    if (directionParam) {
      const rawDirection = params.get(directionParam);
      if (rawDirection !== null && rawDirection.trim() !== '') {
        const trimmed = rawDirection.trim() as SortDirection;
        if (!SORT_DIRECTIONS.includes(trimmed)) {
          invalidDirection = true;
        } else {
          direction = trimmed;
        }
      }
    }

    // 可选秒级时间范围参数解析（created_from / created_before）
    let createdFrom = '';
    let createdBefore = '';
    let invalidTimeRange = false;
    if (createdFromParam && createdBeforeParam) {
      const rawFrom = (params.get(createdFromParam) ?? '').trim();
      const rawBefore = (params.get(createdBeforeParam) ?? '').trim();
      if (rawFrom || rawBefore) {
        if (isValidIsoTimeRange(rawFrom, rawBefore)) {
          createdFrom = rawFrom;
          createdBefore = rawBefore;
        } else {
          invalidTimeRange = true;
        }
      }
    }

    const transientPlaintext = readTransientPlaintext(params, searchParam);
    const marked = hasSearchMarker(params);
    const storedKeyword =
      readPrivateSearchKeyword(pathname, searchParam, entryKey, privacyUserId) ??
      readFallbackPrivateKeyword(pathname, searchParam, entryKey, privacyUserId);

    let search = defaultSearch;
    let missingSearchKeyword = false;

    if (transientPlaintext !== null) {
      search = transientPlaintext;
    } else if (marked) {
      if (storedKeyword && storedKeyword.trim()) {
        search = storedKeyword;
      } else {
        search = defaultSearch;
        missingSearchKeyword = true;
      }
    }

    const queryScopeDegraded =
      invalidFilterKeys.size > 0 ||
      invalidPageSize ||
      invalidSort ||
      invalidDirection ||
      invalidTimeRange;

    return {
      page,
      pageSize,
      search,
      filters,
      sort,
      direction,
      createdFrom,
      createdBefore,
      missingSearchKeyword,
      queryScopeDegraded,
      invalidPageSize,
      invalidFilterKeys,
      invalidSort,
      invalidDirection,
      invalidTimeRange,
    };
  }, [
    createdBeforeParam,
    createdFromParam,
    defaultFilters,
    defaultPage,
    defaultPageSize,
    defaultSearch,
    defaultSort,
    directionParam,
    entryKey,
    filterParams,
    isAllowedFilterValue,
    pageParam,
    pageSizeOptions,
    pageSizeParam,
    params,
    pathname,
    privacyUserId,
    privateVersion,
    resolveDefaultDirection,
    searchParam,
    sortOptions,
    sortParam,
  ]);

  const confirmedCurrent = broadenedConfirmedForKey === scopeSnapshotKey;
  const missingSearchKeyword = state.missingSearchKeyword && !confirmedCurrent;
  const queryScopeDegraded = state.queryScopeDegraded && !confirmedCurrent;
  const scopeActionsPaused = missingSearchKeyword || queryScopeDegraded;

  const writeState = useCallback(
    (
      nextState: Pick<
        typeof state,
        'page' | 'pageSize' | 'search' | 'filters' | 'sort' | 'direction' | 'createdFrom' | 'createdBefore'
      >,
      mode: HistoryMode = historyMode,
      explicitChanges?: ExplicitStateChanges<TFilters>
    ) => {
      const isResetAll = Boolean(explicitChanges?.resetAll);
      const normalizedSearch = nextState.search.trim();
      const hasEffectiveSearch = Boolean(normalizedSearch) && normalizedSearch !== defaultSearch;
      const explicitNonEmptySearch = Boolean(explicitChanges?.search) && hasEffectiveSearch;
      // T02-H1：未确认的缺词态下，翻页/切每页条数/切下拉筛选或空搜索不得静默抹掉 has_q=1；
      // 仅允许用户重输非空关键词、显式点击「确认放宽范围」或显式执行全量「重置」解除缺词警示。
      const preserveMissingMarker = !isResetAll && missingSearchKeyword && !explicitNonEmptySearch;
      const preserveInvalidPageSize =
        !isResetAll && queryScopeDegraded && state.invalidPageSize && !explicitChanges?.pageSize;
      const preserveInvalidSort =
        !isResetAll && queryScopeDegraded && state.invalidSort && !explicitChanges?.sort;
      const preserveInvalidDirection =
        !isResetAll && queryScopeDegraded && state.invalidDirection && !explicitChanges?.direction;
      const preserveInvalidTimeRange =
        !isResetAll && queryScopeDegraded && state.invalidTimeRange && !explicitChanges?.timeRange;
      const explicitFilterSet = explicitChanges?.filters
        ? new Set<keyof TFilters>(explicitChanges.filters)
        : null;

      // H7：在写入历史之前先确定本次 entryKey 并写入 sessionStorage，消除 push/replace 后的瞬态缺词闪烁
      const targetEntryKey =
        mode === 'push' ? createHistoryEntryKey() : (entryKey ?? ensureCurrentHistoryEntryKey());

      if (hasEffectiveSearch) {
        clearAllPrivateSearchSlotsForEntry(pathname, searchParam, targetEntryKey, privacyUserId);
        savePrivateSearchKeyword(pathname, searchParam, nextState.search, targetEntryKey, privacyUserId);
      } else if (!preserveMissingMarker) {
        clearAllPrivateSearchSlotsForEntry(pathname, searchParam, targetEntryKey, privacyUserId);
      }

      setParams(
        (nextParams) => {
          stripPrivateSearchParams(nextParams, [searchParam]);
          setOptionalParam(nextParams, pageParam, String(nextState.page), String(defaultPage));
          if (!preserveInvalidPageSize) {
            setOptionalParam(nextParams, pageSizeParam, String(nextState.pageSize), String(defaultPageSize));
          }

          if (hasEffectiveSearch || preserveMissingMarker) {
            nextParams.set(HAS_SEARCH_MARKER_PARAM, HAS_SEARCH_MARKER_VALUE);
          } else {
            nextParams.delete(HAS_SEARCH_MARKER_PARAM);
          }

          for (const filterKey of Object.keys(defaultFilters)) {
            const key = filterKey as keyof TFilters;
            if (
              !isResetAll &&
              queryScopeDegraded &&
              state.invalidFilterKeys.has(key) &&
              !explicitFilterSet?.has(key)
            ) {
              continue;
            }
            const param = filterParams[key] || filterKey;
            setOptionalParam(nextParams, param, nextState.filters[key], defaultFilters[key]);
          }

          if (sortParam && !preserveInvalidSort) {
            setOptionalParam(nextParams, sortParam, nextState.sort, defaultSort);
          }
          if (directionParam && !preserveInvalidDirection) {
            setOptionalParam(
              nextParams,
              directionParam,
              nextState.direction,
              resolveDefaultDirection(nextState.sort)
            );
          }
          if (createdFromParam && createdBeforeParam && !preserveInvalidTimeRange) {
            setOptionalParam(nextParams, createdFromParam, nextState.createdFrom, '');
            setOptionalParam(nextParams, createdBeforeParam, nextState.createdBefore, '');
          }
        },
        mode,
        targetEntryKey
      );

      setBroadenedConfirmedForKey(null);
      setPrivateVersion((v) => v + 1);
    },
    [
      createdBeforeParam,
      createdFromParam,
      defaultFilters,
      defaultPage,
      defaultPageSize,
      defaultSearch,
      defaultSort,
      directionParam,
      entryKey,
      filterParams,
      historyMode,
      missingSearchKeyword,
      pageParam,
      pageSizeParam,
      pathname,
      privacyUserId,
      queryScopeDegraded,
      resolveDefaultDirection,
      searchParam,
      setParams,
      sortParam,
      state.invalidDirection,
      state.invalidFilterKeys,
      state.invalidPageSize,
      state.invalidSort,
      state.invalidTimeRange,
    ]
  );

  const confirmBroadenedScope = useCallback(() => {
    const resolvedEntryKey = entryKey ?? ensureCurrentHistoryEntryKey();
    if (state.missingSearchKeyword) {
      clearAllPrivateSearchSlotsForEntry(pathname, searchParam, resolvedEntryKey, privacyUserId);
    }
    setParams(
      (nextParams) => {
        if (state.missingSearchKeyword) {
          stripPrivateSearchParams(nextParams, [searchParam]);
          nextParams.delete(HAS_SEARCH_MARKER_PARAM);
        }
        if (state.queryScopeDegraded) {
          setOptionalParam(nextParams, pageSizeParam, String(state.pageSize), String(defaultPageSize));
          for (const filterKey of Object.keys(defaultFilters)) {
            const key = filterKey as keyof TFilters;
            const param = filterParams[key] || filterKey;
            setOptionalParam(nextParams, param, state.filters[key], defaultFilters[key]);
          }
          if (sortParam) {
            setOptionalParam(nextParams, sortParam, state.sort, defaultSort);
          }
          if (directionParam) {
            setOptionalParam(
              nextParams,
              directionParam,
              state.direction,
              resolveDefaultDirection(state.sort)
            );
          }
          if (createdFromParam && createdBeforeParam) {
            setOptionalParam(nextParams, createdFromParam, state.createdFrom, '');
            setOptionalParam(nextParams, createdBeforeParam, state.createdBefore, '');
          }
        }
      },
      'replace',
      resolvedEntryKey
    );
    setBroadenedConfirmedForKey(scopeSnapshotKey);
    setPrivateVersion((v) => v + 1);
  }, [
    createdBeforeParam,
    createdFromParam,
    defaultFilters,
    defaultPageSize,
    defaultSort,
    directionParam,
    entryKey,
    filterParams,
    pageSizeParam,
    pathname,
    privacyUserId,
    resolveDefaultDirection,
    scopeSnapshotKey,
    searchParam,
    setParams,
    sortParam,
    state.createdBefore,
    state.createdFrom,
    state.direction,
    state.filters,
    state.missingSearchKeyword,
    state.pageSize,
    state.queryScopeDegraded,
    state.sort,
  ]);

  const setPage = useCallback(
    (page: Updater<number>, mode?: HistoryMode) => {
      const nextPage = normalizePositiveInteger(resolveUpdater(page, state.page), defaultPage);
      writeState({ ...state, page: nextPage }, mode);
    },
    [defaultPage, state, writeState]
  );

  const setPageSize = useCallback(
    (pageSize: Updater<number>, mode?: HistoryMode) => {
      const parsed = normalizePageSizeWithStatus(
        resolveUpdater(pageSize, state.pageSize),
        defaultPageSize,
        pageSizeOptions
      );
      writeState(
        { ...state, page: defaultPage, pageSize: parsed.value },
        mode,
        parsed.invalid ? undefined : { pageSize: true }
      );
    },
    [defaultPage, defaultPageSize, pageSizeOptions, state, writeState]
  );

  const setSearch = useCallback(
    (search: Updater<string>, mode?: HistoryMode) => {
      const nextSearch = resolveUpdater(search, state.search);
      writeState({ ...state, page: defaultPage, search: nextSearch }, mode, { search: true });
    },
    [defaultPage, state, writeState]
  );

  const setFilters = useCallback(
    (filters: Updater<TFilters>, mode?: HistoryMode) => {
      const nextFilters = resolveUpdater(filters, state.filters);
      const changedFilterKeys = (Object.keys(defaultFilters) as Array<keyof TFilters>).filter((key) => {
        if (nextFilters[key] === state.filters[key] && !state.invalidFilterKeys.has(key)) return false;
        return isAllowedFilterValue(key, nextFilters[key]);
      });
      writeState(
        { ...state, page: defaultPage, filters: nextFilters },
        mode,
        changedFilterKeys.length > 0 ? { filters: changedFilterKeys } : undefined
      );
    },
    [defaultFilters, defaultPage, isAllowedFilterValue, state, writeState]
  );

  const setFilter = useCallback(
    <K extends keyof TFilters>(key: K, value: Updater<TFilters[K]>, mode?: HistoryMode) => {
      const nextValue = resolveUpdater(value, state.filters[key]);
      const validNext = isAllowedFilterValue(key, nextValue);
      writeState(
        {
          ...state,
          page: defaultPage,
          filters: {
            ...state.filters,
            [key]: nextValue,
          },
        },
        mode,
        validNext ? { filters: [key] } : undefined
      );
    },
    [defaultPage, isAllowedFilterValue, state, writeState]
  );

  const setSort = useCallback(
    (nextSort: string, nextDirection?: SortDirection, sortCallOptions?: SetSortOptions) => {
      const resolvedMode = typeof sortCallOptions === 'string' ? sortCallOptions : sortCallOptions?.mode;
      const shouldResetPage =
        typeof sortCallOptions === 'object' && sortCallOptions !== null && Boolean(sortCallOptions.resetPage);
      const hasExplicitDirection = nextDirection !== undefined;
      const resolvedDirection = hasExplicitDirection ? nextDirection : state.direction;
      const validSort = !sortOptions || sortOptions.includes(nextSort);
      const targetSort = validSort ? nextSort : defaultSort;
      const validDirection = hasExplicitDirection && SORT_DIRECTIONS.includes(resolvedDirection);
      writeState(
        {
          ...state,
          page: shouldResetPage ? defaultPage : state.page,
          sort: targetSort,
          direction: hasExplicitDirection
            ? validDirection
              ? resolvedDirection
              : resolveDefaultDirection(targetSort)
            : state.direction,
        },
        resolvedMode,
        { sort: validSort, direction: validDirection }
      );
    },
    [defaultPage, defaultSort, resolveDefaultDirection, sortOptions, state, writeState]
  );

  const setTimeRange = useCallback(
    (range: TimeRangeIsoValue | null, mode?: HistoryMode) => {
      const nextFrom = range?.createdFrom?.trim() ?? '';
      const nextBefore = range?.createdBefore?.trim() ?? '';
      if (!isValidIsoTimeRange(nextFrom, nextBefore)) return;
      writeState(
        {
          ...state,
          page: defaultPage,
          createdFrom: nextFrom,
          createdBefore: nextBefore,
        },
        mode,
        { timeRange: true }
      );
    },
    [defaultPage, state, writeState]
  );

  const resetAll = useCallback(
    (resetOptions?: ResetTableUrlStateOptions) => {
      const keepPageSize = resetOptions?.keepPageSize ?? true;
      const resetSort = resetOptions?.resetSort ?? false;
      const mode = resetOptions?.mode ?? historyMode;
      writeState(
        {
          page: defaultPage,
          pageSize: keepPageSize ? state.pageSize : defaultPageSize,
          search: defaultSearch,
          filters: { ...defaultFilters },
          sort: resetSort ? defaultSort : state.sort,
          direction: resetSort ? resolveDefaultDirection(defaultSort) : state.direction,
          createdFrom: '',
          createdBefore: '',
        },
        mode,
        { resetAll: true }
      );
    },
    [
      defaultFilters,
      defaultPage,
      defaultPageSize,
      defaultSearch,
      defaultSort,
      historyMode,
      resolveDefaultDirection,
      state.direction,
      state.pageSize,
      state.sort,
      writeState,
    ]
  );

  const clampPage = useCallback(
    (totalPages: number) => {
      const safeTotal = Math.max(1, Math.floor(totalPages || 1));
      if (state.page > safeTotal) {
        writeState({ ...state, page: safeTotal }, 'replace');
      }
    },
    [state, writeState]
  );

  const timeRange = useMemo<TimeRangeIsoValue | null>(
    () =>
      state.createdFrom && state.createdBefore
        ? { createdFrom: state.createdFrom, createdBefore: state.createdBefore }
        : null,
    [state.createdBefore, state.createdFrom]
  );

  return {
    page: state.page,
    setPage,
    pageSize: state.pageSize,
    setPageSize,
    search: state.search,
    setSearch,
    filters: state.filters,
    setFilters,
    setFilter,
    sort: state.sort,
    direction: state.direction,
    setSort,
    createdFrom: state.createdFrom,
    createdBefore: state.createdBefore,
    timeRange,
    setTimeRange,
    resetAll,
    clampPage,
    missingSearchKeyword,
    queryScopeDegraded,
    scopeActionsPaused,
    confirmBroadenedScope,
  };
}

function readTransientPlaintext(params: URLSearchParams, searchParam: string): string | null {
  const direct = params.get(searchParam);
  if (direct !== null && direct.trim()) return direct;
  for (const name of PRIVATE_SEARCH_PARAM_NAMES) {
    const val = params.get(name);
    if (val !== null && val.trim()) return val;
  }
  return null;
}

function clearAllPrivateSearchSlotsForEntry(
  pathname: string,
  primarySlot: string,
  entryKey: string | null,
  userId: number | null
) {
  clearPrivateSearchKeyword(pathname, primarySlot, entryKey, userId);
  for (const candidate of PRIVATE_SEARCH_PARAM_NAMES) {
    if (candidate === primarySlot) continue;
    clearPrivateSearchKeyword(pathname, candidate, entryKey, userId);
  }
}

function readFallbackPrivateKeyword(
  pathname: string,
  primarySlot: string,
  entryKey: string | null,
  userId: number | null
): string | null {
  for (const candidate of PRIVATE_SEARCH_PARAM_NAMES) {
    if (candidate === primarySlot) continue;
    const found = readPrivateSearchKeyword(pathname, candidate, entryKey, userId);
    if (found && found.trim()) return found;
  }
  return null;
}

function readCurrentQuerySnapshot() {
  if (typeof window === 'undefined') {
    return { pathname: '/', search: '', entryKey: null as string | null };
  }
  const routerBridge = getAppRouterBridge();
  if (routerBridge) {
    const loc = routerBridge.history.location;
    const rawSearch = loc.search.startsWith('?') ? loc.search.slice(1) : loc.search;
    return {
      pathname: loc.pathname || '/',
      search: rawSearch,
      entryKey: readHistoryEntryKeyFromState(loc.state) ?? readCurrentHistoryEntryKey(),
    };
  }
  const parts = readLocationParts();
  return {
    pathname: parts.pathname,
    search: parts.search,
    entryKey: readCurrentHistoryEntryKey(),
  };
}

function isLegacyHashMode() {
  return window.location.pathname === '/' && window.location.hash.startsWith('#/');
}

function readLocationParts() {
  const routerBridge = getAppRouterBridge();
  if (routerBridge && !isLegacyHashMode()) {
    const loc = routerBridge.history.location;
    const rawSearch = loc.search.startsWith('?') ? loc.search.slice(1) : loc.search;
    return {
      pathname: loc.pathname || '/',
      search: rawSearch,
      legacyHash: false,
    };
  }
  if (isLegacyHashMode()) {
    const rawHash = window.location.hash.slice(1);
    const queryIndex = rawHash.indexOf('?');
    const hashPath = queryIndex >= 0 ? rawHash.slice(0, queryIndex) : rawHash;
    const hashSearch = queryIndex >= 0 ? rawHash.slice(queryIndex + 1) : '';
    return {
      pathname: hashPath || '/',
      search: hashSearch,
      legacyHash: true,
    };
  }
  const rawSearch = window.location.search.startsWith('?')
    ? window.location.search.slice(1)
    : window.location.search;
  return {
    pathname: window.location.pathname || '/',
    search: rawSearch,
    legacyHash: false,
  };
}

function writeLocationSearch(params: URLSearchParams, mode: HistoryMode, explicitEntryKey?: string) {
  if (typeof window === 'undefined') return;
  const parts = readLocationParts();
  const search = params.toString();

  let nextUrl: string;
  if (parts.legacyHash) {
    const nextHash = `${parts.pathname || '/'}${search ? `?${search}` : ''}`;
    nextUrl = `${window.location.pathname}${window.location.search}#${nextHash}`;
  } else {
    nextUrl = `${parts.pathname}${search ? `?${search}` : ''}${window.location.hash}`;
  }

  const routerBridge = getAppRouterBridge();
  const currentUrl = routerBridge
    ? routerBridge.history.location.href
    : `${window.location.pathname}${window.location.search}${window.location.hash}`;
  // push 模式下若存在私密搜索标记 has_q=1，即使 URL 形态相同也需分配新历史项以隔离不同搜索词
  if (nextUrl === currentUrl && !(mode === 'push' && hasSearchMarker(params))) return;

  // H7：TanStack Router 激活时统一走 routerBridge.history，不绕过 history 破坏 __TSR_index
  if (routerBridge && !parts.legacyHash) {
    if (mode === 'push') {
      const { state: pushedState } = nextPushedHistoryState(
        routerBridge.history.location.state,
        explicitEntryKey
      );
      routerBridge.history.push(nextUrl, pushedState, { ignoreBlocker: true });
    } else {
      const replacedState = preserveHistoryEntryKey(
        routerBridge.history.location.state,
        explicitEntryKey
      );
      routerBridge.history.replace(nextUrl, replacedState, { ignoreBlocker: true });
    }
    routerBridge.history.flush();
    window.dispatchEvent(new Event(HASH_SEARCH_CHANGE_EVENT));
    return;
  }

  const baseState =
    window.history.state && typeof window.history.state === 'object'
      ? { ...(window.history.state as Record<string, unknown>) }
      : {};
  const nextState =
    mode === 'push'
      ? nextPushedHistoryState(baseState, explicitEntryKey).state
      : preserveHistoryEntryKey(baseState, explicitEntryKey);

  if (mode === 'replace') {
    window.history.replaceState(nextState, document.title, nextUrl);
  } else {
    window.history.pushState(nextState, document.title, nextUrl);
  }
  window.dispatchEvent(new Event(HASH_SEARCH_CHANGE_EVENT));
}

function setOptionalParam(params: URLSearchParams, key: string, value: string, defaultValue: string) {
  const normalized = value.trim();
  if (!normalized || normalized === defaultValue) {
    params.delete(key);
    return;
  }
  params.set(key, normalized);
}

function normalizePositiveInteger(value: string | number | null | undefined, fallback: number) {
  const parsed = typeof value === 'number' ? value : Number.parseInt(value || '', 10);
  return Number.isFinite(parsed) && parsed > 0 ? Math.floor(parsed) : fallback;
}

function normalizePageSizeWithStatus(
  value: string | number | null | undefined,
  fallback: number,
  options?: readonly number[]
): { value: number; invalid: boolean } {
  if (value === null || value === undefined || value === '') {
    return { value: fallback, invalid: false };
  }
  const parsed = typeof value === 'number' ? value : Number.parseInt(value, 10);
  if (!Number.isFinite(parsed) || parsed <= 0) {
    return { value: fallback, invalid: true };
  }
  const intVal = Math.floor(parsed);
  if (!options?.length) return { value: intVal, invalid: false };
  if (options.includes(intVal)) return { value: intVal, invalid: false };
  return { value: fallback, invalid: true };
}

function resolveUpdater<T>(updater: Updater<T>, current: T) {
  return typeof updater === 'function' ? (updater as (current: T) => T)(current) : updater;
}
