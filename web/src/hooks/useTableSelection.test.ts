import { act, createElement } from 'react';
import { createRoot, type Root } from 'react-dom/client';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { useTableSelection, type UseTableSelectionResult } from './useTableSelection';

type HarnessProps = {
  pageItemIds: number[];
  matchingCount: number | null;
  scopeKey: string;
  loading?: boolean;
  error?: boolean;
  isPlaceholderData?: boolean;
  scopeActionsPaused?: boolean;
  onMembersInvalidated?: (clearedCount: number) => void;
};

describe('useTableSelection (T05.1 dual counts & full-page ID set invalidation)', () => {
  let root: Root;
  let container: HTMLDivElement;
  let latest: UseTableSelectionResult<number>;

  function Harness(props: HarnessProps) {
    latest = useTableSelection<number>(props);
    return createElement(
      'div',
      null,
      createElement('span', { 'data-testid': 'matching' }, String(latest.matchingCount)),
      createElement('span', { 'data-testid': 'selected' }, String(latest.selectedCount)),
      createElement('span', { 'data-testid': 'epoch' }, String(latest.selectionEpoch))
    );
  }

  beforeEach(() => {
    vi.stubGlobal('IS_REACT_ACT_ENVIRONMENT', true);
    container = document.createElement('div');
    document.body.appendChild(container);
    root = createRoot(container);
  });

  afterEach(() => {
    act(() => root.unmount());
    container.remove();
    vi.restoreAllMocks();
    vi.unstubAllGlobals();
  });

  it('T05.1: exposes 150 matching and 5 selected simultaneously, preserves selection when members are unchanged, and clears all selections + bumps epoch when 1 unselected row is swapped', () => {
    const initialIds = [1, 2, 3, 4, 5, 6];
    act(() =>
      root.render(
        createElement(Harness, {
          pageItemIds: initialIds,
          matchingCount: 150,
          scopeKey: 'p1|s50|all',
        })
      )
    );

    // 勾选前 5 条（第 6 条未勾选）
    act(() => {
      latest.toggleRow(1);
      latest.toggleRow(2);
      latest.toggleRow(3);
      latest.toggleRow(4);
      latest.toggleRow(5);
    });

    expect(latest.matchingCount).toBe(150);
    expect(latest.selectedCount).toBe(5);
    expect(latest.selectedIds).toEqual([1, 2, 3, 4, 5]);
    expect(latest.somePageSelected).toBe(true);
    expect(latest.allPageSelected).toBe(false);
    expect(latest.canRunScopeAction).toBe(true);
    expect(latest.canRunSelectionAction).toBe(true);

    const capturedEpoch = latest.selectionEpoch;
    expect(latest.isEpochCurrent(capturedEpoch)).toBe(true);

    // 同页刷新，成员 ID 集合完全不变（仅非 ID 字段如状态/金额变化）-> 保留已有 5 条勾选且 epoch 不变
    act(() =>
      root.render(
        createElement(Harness, {
          pageItemIds: [1, 2, 3, 4, 5, 6],
          matchingCount: 150,
          scopeKey: 'p1|s50|all',
        })
      )
    );
    expect(latest.selectedIds).toEqual([1, 2, 3, 4, 5]);
    expect(latest.selectedCount).toBe(5);
    expect(latest.selectionEpoch).toBe(capturedEpoch);
    expect(latest.isEpochCurrent(capturedEpoch)).toBe(true);

    // 同页刷新，总数仍为 150、本页仍 6 条、5 条已选行均在，但仅 1 条未选行 6 被替换为 7 -> 立即清空全部勾选并递增 epoch
    act(() =>
      root.render(
        createElement(Harness, {
          pageItemIds: [1, 2, 3, 4, 5, 7],
          matchingCount: 150,
          scopeKey: 'p1|s50|all',
        })
      )
    );
    expect(latest.matchingCount).toBe(150);
    expect(latest.selectedIds).toEqual([]);
    expect(latest.selectedCount).toBe(0);
    expect(latest.selectionEpoch).toBeGreaterThan(capturedEpoch);
    expect(latest.isEpochCurrent(capturedEpoch)).toBe(false);
    expect(latest.canRunScopeAction).toBe(true);
    expect(latest.canRunSelectionAction).toBe(false);
  });

  it('clears selection and bumps epoch immediately when scopeKey changes (page, pageSize, filter, search, timeRange)', () => {
    act(() =>
      root.render(
        createElement(Harness, {
          pageItemIds: [10, 20, 30],
          matchingCount: 30,
          scopeKey: 'p1|s50|status=all',
        })
      )
    );
    act(() => latest.toggleAllOnPage());
    expect(latest.selectedIds).toEqual([10, 20, 30]);
    expect(latest.allPageSelected).toBe(true);
    const epochBefore = latest.selectionEpoch;

    // 即使新范围碰巧返回相同 ID 集合，只要 scopeKey 变化仍必须立即清空勾选并递增 epoch
    act(() =>
      root.render(
        createElement(Harness, {
          pageItemIds: [10, 20, 30],
          matchingCount: 30,
          scopeKey: 'p2|s50|status=all',
        })
      )
    );
    expect(latest.selectedIds).toEqual([]);
    expect(latest.allPageSelected).toBe(false);
    expect(latest.selectionEpoch).toBeGreaterThan(epochBefore);
  });

  it('supports Shift-click contiguous range selection and enforces disabled gates on zero match, loading, error, or Q7 pause', () => {
    act(() =>
      root.render(
        createElement(Harness, {
          pageItemIds: [1, 2, 3, 4, 5],
          matchingCount: 5,
          scopeKey: 'p1|s50',
        })
      )
    );

    act(() => latest.toggleRow(2));
    act(() => latest.toggleRow(5, { shiftKey: true }));
    expect(latest.selectedIds).toEqual([2, 3, 4, 5]);

    // Q7 暂停态：禁止范围与所选动作
    act(() =>
      root.render(
        createElement(Harness, {
          pageItemIds: [1, 2, 3, 4, 5],
          matchingCount: 5,
          scopeKey: 'p1|s50',
          scopeActionsPaused: true,
        })
      )
    );
    expect(latest.canRunScopeAction).toBe(false);
    expect(latest.canRunSelectionAction).toBe(false);

    // 错误态：matchingCount 变为 null，禁止动作
    act(() =>
      root.render(
        createElement(Harness, {
          pageItemIds: [1, 2, 3, 4, 5],
          matchingCount: 5,
          scopeKey: 'p1|s50',
          error: true,
        })
      )
    );
    expect(latest.matchingCount).toBeNull();
    expect(latest.canRunScopeAction).toBe(false);
    expect(latest.canRunSelectionAction).toBe(false);

    // 零匹配态：禁止范围动作
    act(() =>
      root.render(
        createElement(Harness, {
          pageItemIds: [],
          matchingCount: 0,
          scopeKey: 'p1|s50|empty',
        })
      )
    );
    expect(latest.matchingCount).toBe(0);
    expect(latest.canRunScopeAction).toBe(false);
    expect(latest.canRunSelectionAction).toBe(false);
  });

  it('R1-H1 & R1-M1 & R2-M1: blocks placeholderData mis-selection, bumps epoch on [1,2] -> [] -> [3,4], and invokes onMembersInvalidated on unselected swap', () => {
    const onMembersInvalidated = vi.fn();

    // 1. 占位过渡态：绝不把旧页成员绑定到新 scope，且 toggleRow/selectPage/toggleAllOnPage 全部被拦截
    act(() =>
      root.render(
        createElement(Harness, {
          pageItemIds: [1, 2, 3],
          matchingCount: 99,
          scopeKey: 'p2|s50',
          isPlaceholderData: true,
          onMembersInvalidated,
        })
      )
    );
    expect(latest.matchingCount).toBeNull();
    expect(latest.pageMemberSignature).toBe('');
    expect(latest.canRunScopeAction).toBe(false);
    expect(latest.canRunSelectionAction).toBe(false);
    act(() => {
      latest.toggleRow(1);
      latest.selectPage();
      latest.toggleAllOnPage();
    });
    expect(latest.selectedIds).toEqual([]);
    expect(onMembersInvalidated).not.toHaveBeenCalled();

    // 2. 真实页加载 [1, 2, 3]，勾选 [1, 2]
    act(() =>
      root.render(
        createElement(Harness, {
          pageItemIds: [1, 2, 3],
          matchingCount: 30,
          scopeKey: 'p2|s50',
          isPlaceholderData: false,
          onMembersInvalidated,
        })
      )
    );
    act(() => {
      latest.toggleRow(1);
      latest.toggleRow(2);
    });
    expect(latest.selectedIds).toEqual([1, 2]);
    const epochAfterSelect = latest.selectionEpoch;

    // 同页替换未选行 3 -> 4：清空 2 条勾选、递增 epoch 并回调 onMembersInvalidated(2)
    act(() =>
      root.render(
        createElement(Harness, {
          pageItemIds: [1, 2, 4],
          matchingCount: 30,
          scopeKey: 'p2|s50',
          onMembersInvalidated,
        })
      )
    );
    expect(latest.selectedIds).toEqual([]);
    expect(latest.selectionEpoch).toBe(epochAfterSelect + 1);
    expect(onMembersInvalidated).toHaveBeenCalledTimes(1);
    expect(onMembersInvalidated).toHaveBeenLastCalledWith(2);

    // 3. R1-M1：[1, 2, 4] -> [] -> [5, 6] 两次变更都必须递增 epoch，不得漏增
    const epochBeforeEmpty = latest.selectionEpoch;
    act(() =>
      root.render(
        createElement(Harness, {
          pageItemIds: [],
          matchingCount: 0,
          scopeKey: 'p2|s50',
          onMembersInvalidated,
        })
      )
    );
    expect(latest.selectionEpoch).toBe(epochBeforeEmpty + 1);

    act(() =>
      root.render(
        createElement(Harness, {
          pageItemIds: [5, 6],
          matchingCount: 2,
          scopeKey: 'p2|s50',
          onMembersInvalidated,
        })
      )
    );
    expect(latest.selectionEpoch).toBe(epochBeforeEmpty + 2);
    // 空选变迁不重复弹失效通知
    expect(onMembersInvalidated).toHaveBeenCalledTimes(1);
  });
});
