import { useCallback, useEffect, useMemo, useRef, useState } from 'react';

export type TableRowId = string | number;

export type UseTableSelectionOptions<TId extends TableRowId = TableRowId> = {
  /** 当前页全体成员的稳定 ID 列表（包含已选与未选行） */
  pageItemIds: readonly TId[];
  /** 当前筛选条件下跨页匹配总数（未就绪/加载失败传 null 或 undefined） */
  matchingCount: number | null | undefined;
  /** 查询范围键（含页码、页容量、搜索词、筛选、时间范围、账号与视角）；变更立即清空选择 */
  scopeKey: string;
  /** 首次加载或刷新中 */
  loading?: boolean;
  /** 读取失败态 */
  error?: boolean;
  /** TanStack Query 占位数据过渡态（为 true 时禁止把旧页成员绑定到新 scopeKey 或允许误选） */
  isPlaceholderData?: boolean;
  /** Q7 缺词或查询降级导致的暂停态 */
  scopeActionsPaused?: boolean;
  /** 同页成员 ID 集合变化导致原有非空勾选被清空时的通知回调（如轻提示 toast.info） */
  onMembersInvalidated?: (clearedCount: number) => void;
};

export type UseTableSelectionResult<TId extends TableRowId = TableRowId> = {
  /** 跨页匹配总数（供工具栏按条件范围动作展示，如 150）；不可用或占位过渡时为 null */
  matchingCount: number | null;
  /** 当前页已选行 ID 列表（供底部 BulkActionDock 展示，如 5），与 matchingCount 互不混淆 */
  selectedIds: TId[];
  /** 当前页已选数量 */
  selectedCount: number;
  /** 当前页全体成员 ID 集合签名（按规范化 ID 排序去重，反映全页成员构成） */
  pageMemberSignature: string;
  /** 选择确认代次：查询范围变更或全页任意成员 ID 变更时自动递增，使旧确认失效 */
  selectionEpoch: number;
  /** 当前页是否全部勾选 */
  allPageSelected: boolean;
  /** 当前页是否部分勾选（用于表头三态复选框 indeterminate） */
  somePageSelected: boolean;
  /** 工具栏按条件范围动作是否可执行（零匹配/未就绪/占位/失败/暂停均禁止） */
  canRunScopeAction: boolean;
  /** 浮动栏所选动作是否可执行 */
  canRunSelectionAction: boolean;
  isSelected: (id: TId) => boolean;
  toggleRow: (id: TId, options?: { shiftKey?: boolean }) => void;
  toggleAllOnPage: () => void;
  selectPage: () => void;
  clearSelection: () => void;
  /** 核对旧确认弹窗捕获的 epoch 是否仍有效 */
  isEpochCurrent: (capturedEpoch: number) => boolean;
};

/** 生成当前页全体成员 ID 集合的规范签名（忽略顺序，精确区分任意增删或替换） */
export function buildPageMemberSignature(ids: readonly TableRowId[]): string {
  if (ids.length === 0) return '';
  const uniqueTokens = new Set<string>();
  for (const id of ids) {
    uniqueTokens.add(`${typeof id}:${String(id)}`);
  }
  return JSON.stringify([...uniqueTokens].sort());
}

type SelectionState<TId extends TableRowId> = {
  scopeKey: string;
  pageMemberSignature: string;
  /** 在当前 scope 下是否已观测到非空加载页，防止 [1,2] -> [] -> [3,4] 漏递增 selectionEpoch */
  hasObservedLoadedMembers: boolean;
  selectedIds: TId[];
  anchorId: TId | null;
  epoch: number;
  /** 最近一次因同页成员变化而被清空的勾选数量及序号（供 useEffect 触发 onMembersInvalidated） */
  invalidationNotice: { seq: number; clearedCount: number } | null;
};

/**
 * 通用数据工作台双入口选择与全页 ID 集合失效 Hook（T05.1）：
 * 1. 同时暴露跨页 matchingCount 与当前页 selectedIds/selectedCount，互不混淆；
 * 2. isPlaceholderData 过渡帧下视为无有效成员与无匹配数，彻底杜绝旧范围数据误选；
 * 3. 翻页、纠页、换每页条数、改搜索/筛选/时间（scopeKey 变化）立即清空勾选并递增 selectionEpoch；
 * 4. 同页刷新或重排对比全体成员 ID 集合（不仅是已选行）：
 *    - 哪怕总数不变、已选行仍在，只要任意 1 条未选行被替换/增删，立即清空全部勾选、递增 selectionEpoch 并触发 onMembersInvalidated；
 *    - 若全页成员 ID 集合完全不变、仅行内非 ID 字段变化，保留已有勾选。
 */
export function useTableSelection<TId extends TableRowId = TableRowId>({
  pageItemIds,
  matchingCount,
  scopeKey,
  loading = false,
  error = false,
  isPlaceholderData = false,
  scopeActionsPaused = false,
  onMembersInvalidated,
}: UseTableSelectionOptions<TId>): UseTableSelectionResult<TId> {
  const uniquePageIds = useMemo(() => {
    if (isPlaceholderData) return [] as TId[];
    const result: TId[] = [];
    const seen = new Set<TId>();
    for (const id of pageItemIds) {
      if (!seen.has(id)) {
        seen.add(id);
        result.push(id);
      }
    }
    return result;
  }, [isPlaceholderData, pageItemIds]);

  const pageMemberSignature = useMemo(
    () => buildPageMemberSignature(uniquePageIds),
    [uniquePageIds]
  );

  const [state, setState] = useState<SelectionState<TId>>(() => ({
    scopeKey,
    pageMemberSignature,
    hasObservedLoadedMembers: pageMemberSignature !== '',
    selectedIds: [],
    anchorId: null,
    epoch: 0,
    invalidationNotice: null,
  }));

  const onMembersInvalidatedRef = useRef(onMembersInvalidated);
  onMembersInvalidatedRef.current = onMembersInvalidated;
  const lastDispatchedNoticeSeqRef = useRef(0);

  // 在渲染期同步检测 scopeKey 或当前页全体成员 ID 集合变化，零延迟清空勾选并递增代次
  const scopeChanged = state.scopeKey !== scopeKey;
  const membersChanged = state.pageMemberSignature !== pageMemberSignature;

  if (scopeChanged || membersChanged) {
    const hadPreviousMembers = state.hasObservedLoadedMembers || state.pageMemberSignature !== '';
    const hadSelection = state.selectedIds.length > 0;
    const shouldBumpEpoch = scopeChanged || hadPreviousMembers || hadSelection;
    const nextObserved = scopeChanged
      ? pageMemberSignature !== ''
      : hadPreviousMembers || pageMemberSignature !== '';
    const nextInvalidationNotice =
      !scopeChanged && membersChanged && hadSelection && !isPlaceholderData
        ? {
            seq: (state.invalidationNotice?.seq ?? 0) + 1,
            clearedCount: state.selectedIds.length,
          }
        : state.invalidationNotice;

    setState({
      scopeKey,
      pageMemberSignature,
      hasObservedLoadedMembers: nextObserved,
      selectedIds: [],
      anchorId: null,
      epoch: shouldBumpEpoch ? state.epoch + 1 : state.epoch,
      invalidationNotice: nextInvalidationNotice,
    });
  }

  useEffect(() => {
    const notice = state.invalidationNotice;
    if (!notice || notice.seq <= lastDispatchedNoticeSeqRef.current) return;
    lastDispatchedNoticeSeqRef.current = notice.seq;
    onMembersInvalidatedRef.current?.(notice.clearedCount);
  }, [state.invalidationNotice]);

  const effectiveSelectedIds = useMemo<TId[]>(
    () => (isPlaceholderData || scopeChanged || membersChanged ? [] : state.selectedIds),
    [isPlaceholderData, membersChanged, scopeChanged, state.selectedIds]
  );

  const effectiveEpoch =
    scopeChanged || membersChanged
      ? state.epoch +
        (scopeChanged || state.hasObservedLoadedMembers || state.pageMemberSignature !== '' || state.selectedIds.length > 0
          ? 1
          : 0)
      : state.epoch;

  const selectedSet = useMemo(() => new Set(effectiveSelectedIds), [effectiveSelectedIds]);

  const normalizedMatchingCount =
    !error &&
    !isPlaceholderData &&
    typeof matchingCount === 'number' &&
    Number.isFinite(matchingCount) &&
    matchingCount >= 0
      ? Math.floor(matchingCount)
      : null;

  const selectedCount = effectiveSelectedIds.length;
  const allPageSelected =
    !isPlaceholderData && uniquePageIds.length > 0 && selectedCount === uniquePageIds.length;
  const somePageSelected = !isPlaceholderData && selectedCount > 0 && !allPageSelected;

  const canRunScopeAction =
    !loading &&
    !error &&
    !isPlaceholderData &&
    !scopeActionsPaused &&
    normalizedMatchingCount !== null &&
    normalizedMatchingCount > 0;

  const canRunSelectionAction =
    !loading && !error && !isPlaceholderData && !scopeActionsPaused && selectedCount > 0;

  const interactionBlocked = isPlaceholderData || loading || error;

  const isSelected = useCallback((id: TId) => selectedSet.has(id), [selectedSet]);

  const toggleRow = useCallback(
    (id: TId, options?: { shiftKey?: boolean }) => {
      if (interactionBlocked || !uniquePageIds.includes(id)) return;
      setState((prev) => {
        const currentSelected = new Set(prev.selectedIds);
        const willSelect = !currentSelected.has(id);

        if (options?.shiftKey && prev.anchorId !== null) {
          const anchorIdx = uniquePageIds.indexOf(prev.anchorId);
          const targetIdx = uniquePageIds.indexOf(id);
          if (anchorIdx >= 0 && targetIdx >= 0) {
            const [start, end] = anchorIdx <= targetIdx ? [anchorIdx, targetIdx] : [targetIdx, anchorIdx];
            for (let i = start; i <= end; i += 1) {
              if (willSelect) currentSelected.add(uniquePageIds[i]);
              else currentSelected.delete(uniquePageIds[i]);
            }
            const ordered = uniquePageIds.filter((item) => currentSelected.has(item));
            return {
              ...prev,
              selectedIds: ordered,
              anchorId: id,
            };
          }
        }

        if (willSelect) currentSelected.add(id);
        else currentSelected.delete(id);
        const ordered = uniquePageIds.filter((item) => currentSelected.has(item));
        return {
          ...prev,
          selectedIds: ordered,
          anchorId: id,
        };
      });
    },
    [interactionBlocked, uniquePageIds]
  );

  const selectPage = useCallback(() => {
    if (interactionBlocked) return;
    setState((prev) => ({
      ...prev,
      selectedIds: [...uniquePageIds],
      anchorId: uniquePageIds.length > 0 ? uniquePageIds[uniquePageIds.length - 1] : null,
    }));
  }, [interactionBlocked, uniquePageIds]);

  const clearSelection = useCallback(() => {
    setState((prev) => {
      if (prev.selectedIds.length === 0 && prev.anchorId === null) return prev;
      return {
        ...prev,
        selectedIds: [],
        anchorId: null,
      };
    });
  }, []);

  const toggleAllOnPage = useCallback(() => {
    if (interactionBlocked) return;
    if (allPageSelected) {
      clearSelection();
    } else {
      selectPage();
    }
  }, [allPageSelected, clearSelection, interactionBlocked, selectPage]);

  const isEpochCurrent = useCallback(
    (capturedEpoch: number) => capturedEpoch === effectiveEpoch,
    [effectiveEpoch]
  );

  return {
    matchingCount: normalizedMatchingCount,
    selectedIds: effectiveSelectedIds,
    selectedCount,
    pageMemberSignature,
    selectionEpoch: effectiveEpoch,
    allPageSelected,
    somePageSelected,
    canRunScopeAction,
    canRunSelectionAction,
    isSelected,
    toggleRow,
    toggleAllOnPage,
    selectPage,
    clearSelection,
    isEpochCurrent,
  };
}
