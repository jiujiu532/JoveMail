import { readFileSync } from 'node:fs';
import { act, useRef, useState } from 'react';
import { createRoot, type Root } from 'react-dom/client';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { useTableSelection } from '../../hooks/useTableSelection';
import { useTableViewPreferences } from '../../hooks/useTableViewPreferences';
import { useAppStore } from '../../store';
import { BulkActionDock } from './BulkActionDock';
import { DataTable, type DataTableColumn } from './DataTable';
import { DataTableViewOptions } from './DataTableToolbar';
import { DataWorkbenchToolbar } from './DataWorkbenchToolbar';
import { FloatingDropdown } from './FloatingDropdown';
import { PaginationControls } from './PaginationControls';

function mockRect(partial: Partial<DOMRect>): DOMRect {
  const left = partial.left ?? 0;
  const top = partial.top ?? 0;
  const width = partial.width ?? 0;
  const height = partial.height ?? 0;
  const right = partial.right ?? left + width;
  const bottom = partial.bottom ?? top + height;
  return {
    x: left,
    y: top,
    left,
    top,
    right,
    bottom,
    width,
    height,
    toJSON: () => ({}),
  };
}

function setInputValue(input: HTMLInputElement, value: string) {
  const setter = Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, 'value')?.set;
  setter?.call(input, value);
  input.dispatchEvent(new Event('input', { bubbles: true }));
}

describe('DataTableViewOptions & FloatingDropdown', () => {
  let root: Root;
  let container: HTMLElement;
  const originalInnerWidth = window.innerWidth;
  const originalInnerHeight = window.innerHeight;

  const sampleColumns: DataTableColumn[] = [
    { key: 'domain', header: '域名' },
    { key: 'status', header: '状态' },
    { key: 'mx', header: 'MX 状态' },
    { key: 'actions', header: '操作', hideable: false },
  ];

  beforeEach(() => {
    vi.stubGlobal('IS_REACT_ACT_ENVIRONMENT', true);
    localStorage.clear();
    useAppStore.setState({ ...useAppStore.getInitialState(), language: 'zh-CN' });
    Object.defineProperty(window, 'innerWidth', { configurable: true, value: 1280 });
    Object.defineProperty(window, 'innerHeight', { configurable: true, value: 800 });
    container = document.createElement('div');
    document.body.append(container);
    root = createRoot(container);
  });

  afterEach(() => {
    act(() => root.unmount());
    container.remove();
    localStorage.clear();
    Object.defineProperty(window, 'innerWidth', { configurable: true, value: originalInnerWidth });
    Object.defineProperty(window, 'innerHeight', { configurable: true, value: originalInnerHeight });
    vi.restoreAllMocks();
    vi.unstubAllGlobals();
  });

  it('renders shadcn checkbox-item view menu with sr-only checkboxes, check indicators, and reset', () => {
    function Harness() {
      const [hidden, setHidden] = useState<string[]>(['mx']);
      return (
        <DataTableViewOptions
          columns={sampleColumns}
          hiddenColumnKeys={hidden}
          onHiddenColumnKeysChange={setHidden}
          label="视图"
          menuLabel="切换列"
          resetLabel="重置"
        />
      );
    }

    act(() => {
      root.render(<Harness />);
    });

    const trigger = container.querySelector<HTMLButtonElement>('.data-table-view-trigger')!;
    expect(trigger).not.toBeNull();
    expect(trigger.getAttribute('aria-expanded')).toBe('false');

    act(() => {
      trigger.click();
    });

    const menu = document.body.querySelector<HTMLDivElement>('.data-table-view-menu')!;
    expect(menu).not.toBeNull();
    expect(menu.getAttribute('data-floating')).toBe('true');
    expect(menu.style.width).toBe('204px');
    expect(menu.querySelector('.data-table-view-count')?.textContent).toBe('2/3');

    const options = Array.from(menu.querySelectorAll<HTMLLabelElement>('.data-table-view-option'));
    expect(options).toHaveLength(3);

    // 保留真实 sr-only checkbox 且选中项渲染 Check 图标、未选中项干净留空
    const inputs = options.map((option) => option.querySelector<HTMLInputElement>('input[type="checkbox"]')!);
    expect(inputs.every((input) => input.classList.contains('sr-only'))).toBe(true);
    expect(inputs[0].checked).toBe(true);
    expect(inputs[1].checked).toBe(true);
    expect(inputs[2].checked).toBe(false);
    expect(options[0].querySelector('.data-table-view-option-indicator svg')).not.toBeNull();
    expect(options[2].querySelector('.data-table-view-option-indicator svg')).toBeNull();

    // 点击取消勾选第一列
    act(() => {
      inputs[0].click();
    });
    expect(menu.querySelector('.data-table-view-count')?.textContent).toBe('1/3');
    expect(options[0].querySelector('.data-table-view-option-indicator svg')).toBeNull();

    // 点击重置恢复全部列并禁用重置按钮
    const resetBtn = menu.querySelector<HTMLButtonElement>('.data-table-view-reset')!;
    expect(resetBtn.disabled).toBe(false);
    act(() => {
      resetBtn.click();
    });
    expect(menu.querySelector('.data-table-view-count')?.textContent).toBe('3/3');
    expect(resetBtn.disabled).toBe(true);
  });

  it('flips align="end" to "start" when trigger is near sidebar / content left edge', () => {
    function Harness() {
      const anchorRef = useRef<HTMLButtonElement>(null);
      const menuRef = useRef<HTMLDivElement>(null);
      return (
        <main data-testid="workspace">
          <button ref={anchorRef} type="button">视图</button>
          <FloatingDropdown open anchorRef={anchorRef} menuRef={menuRef} align="end" width={204} className="data-table-view-menu">
            <div>选项</div>
          </FloatingDropdown>
        </main>
      );
    }

    const origGetRect = HTMLElement.prototype.getBoundingClientRect;
    vi.spyOn(HTMLElement.prototype, 'getBoundingClientRect').mockImplementation(function (this: HTMLElement) {
      if (this.tagName === 'MAIN') {
        return mockRect({ left: 208, top: 48, width: 1060, height: 740 });
      }
      if (this.tagName === 'BUTTON') {
        return mockRect({ left: 224, top: 120, width: 84, height: 36 });
      }
      if (this.classList.contains('data-table-view-menu')) {
        return mockRect({ left: 224, top: 162, width: 204, height: 220 });
      }
      return origGetRect.call(this);
    });

    act(() => {
      root.render(<Harness />);
    });

    const menu = document.body.querySelector<HTMLDivElement>('.data-table-view-menu')!;
    expect(menu.getAttribute('data-align')).toBe('start');
    expect(menu.style.left).toBe('224px');
  });

  it('keeps align="end" when trigger sits on the right side with ample space', () => {
    function Harness() {
      const anchorRef = useRef<HTMLButtonElement>(null);
      const menuRef = useRef<HTMLDivElement>(null);
      return (
        <main>
          <button ref={anchorRef} type="button">视图</button>
          <FloatingDropdown open anchorRef={anchorRef} menuRef={menuRef} align="end" width={204} className="data-table-view-menu">
            <div>选项</div>
          </FloatingDropdown>
        </main>
      );
    }

    const origGetRect = HTMLElement.prototype.getBoundingClientRect;
    vi.spyOn(HTMLElement.prototype, 'getBoundingClientRect').mockImplementation(function (this: HTMLElement) {
      if (this.tagName === 'MAIN') {
        return mockRect({ left: 208, top: 48, width: 1060, height: 740 });
      }
      if (this.tagName === 'BUTTON') {
        return mockRect({ left: 1120, top: 120, width: 84, height: 36 });
      }
      if (this.classList.contains('data-table-view-menu')) {
        return mockRect({ left: 1000, top: 162, width: 204, height: 220 });
      }
      return origGetRect.call(this);
    });

    act(() => {
      root.render(<Harness />);
    });

    const menu = document.body.querySelector<HTMLDivElement>('.data-table-view-menu')!;
    expect(menu.getAttribute('data-align')).toBe('end');
    expect(menu.style.left).toBe('1000px');
  });

  it('flips vertically above the trigger when bottom space is insufficient', () => {
    function Harness() {
      const anchorRef = useRef<HTMLButtonElement>(null);
      const menuRef = useRef<HTMLDivElement>(null);
      return (
        <div>
          <button ref={anchorRef} type="button">视图</button>
          <FloatingDropdown open anchorRef={anchorRef} menuRef={menuRef} align="start" width={204} className="data-table-view-menu">
            <div>选项</div>
          </FloatingDropdown>
        </div>
      );
    }

    const origGetRect = HTMLElement.prototype.getBoundingClientRect;
    vi.spyOn(HTMLElement.prototype, 'getBoundingClientRect').mockImplementation(function (this: HTMLElement) {
      if (this.tagName === 'BUTTON') {
        return mockRect({ left: 320, top: 720, width: 84, height: 36 });
      }
      if (this.classList.contains('data-table-view-menu')) {
        return mockRect({ left: 320, top: 494, width: 204, height: 220 });
      }
      return origGetRect.call(this);
    });

    act(() => {
      root.render(<Harness />);
    });

    const menu = document.body.querySelector<HTMLDivElement>('.data-table-view-menu')!;
    expect(menu.getAttribute('data-placement')).toBe('top');
    expect(menu.style.top).toBe('494px');
    expect(Number.parseInt(menu.style.maxHeight, 10)).toBeGreaterThanOrEqual(600);
  });

  it('supports compact size="sm" on DataTableViewOptions and renders centered non-sticky empty stage in DataTable', () => {
    act(() => {
      root.render(
        <div>
          <DataTableViewOptions
            size="sm"
            columns={sampleColumns}
            hiddenColumnKeys={[]}
            onHiddenColumnKeysChange={vi.fn()}
          />
          <DataTable
            columns={[
              { key: 'name', header: '名称', minWidth: '18rem' },
              { key: 'url', header: 'URL', minWidth: '24rem' },
              { key: 'actions', role: 'actions', header: '操作', minWidth: '14rem', hideable: false },
            ]}
            rows={[]}
            emptyLabel="暂无数据"
            emptyDescription="配置第一条记录后即可展示。"
          />
        </div>
      );
    });

    const viewRoot = container.querySelector('.data-table-view');
    expect(viewRoot?.getAttribute('data-size')).toBe('sm');
    const viewTrigger = container.querySelector('.data-table-view-trigger');
    expect(viewTrigger?.getAttribute('data-active')).toBeNull();

    const shell = container.querySelector('.data-table-shell');
    expect(shell?.classList.contains('data-table-shell-empty')).toBe(true);
    const table = container.querySelector('table.data-table');
    expect(table?.classList.contains('data-table-empty')).toBe(true);
    expect(table?.classList.contains('data-table-sticky-last')).toBe(false);
    expect(table?.querySelector('tbody')).toBeNull();
    const ths = Array.from(container.querySelectorAll<HTMLTableCellElement>('thead th'));
    expect(ths).toHaveLength(3);
    expect(ths.every((th) => !th.style.minWidth)).toBe(true);
    const emptyStage = container.querySelector('.data-table-empty-stage');
    expect(emptyStage?.textContent).toContain('暂无数据');
    expect(emptyStage?.textContent).toContain('配置第一条记录后即可展示。');
  });

  it('enforces unified visual contract and forbids pure black/white in form-controls, data-table, and data-workspace CSS', () => {
    const formCss = readFileSync('src/styles/form-controls.css', 'utf8');
    const tableCss = readFileSync('src/styles/data-table.css', 'utf8');
    const workspaceCss = readFileSync('src/styles/data-workspace.css', 'utf8');

    expect(formCss).toContain('input[type="checkbox"]:not(.sr-only)');
    expect(formCss).toContain('input[type="checkbox"]:not(.sr-only):checked::after');
    expect(formCss).toContain('input[type="checkbox"]:not(.sr-only):indeterminate::after');
    expect(formCss).toContain('border-radius: 0.65rem;');
    expect(tableCss).toContain('border-radius: 0.65rem;');
    expect(tableCss).toContain('.data-table-view-option-indicator');
    expect(workspaceCss).toContain('@media (max-width: 640px)');
    expect(workspaceCss).toContain('@media (min-width: 1024px)');
    expect(workspaceCss).toContain('@media (max-width: 1023px)');
    expect(workspaceCss).toContain('@media (prefers-reduced-motion: reduce)');
    expect(workspaceCss).toContain('.dwb-workspace:has(.bulk-dock) .data-table-shell');
    expect(workspaceCss).toContain('.dtr-chevron');

    for (const css of [formCss, tableCss, workspaceCss]) {
      expect(css).not.toMatch(/#(?:000000|ffffff|000|fff)\b/i);
      expect(css).not.toMatch(/rgba\(\s*(?:0\s*,\s*0\s*,\s*0|255\s*,\s*255\s*,\s*255)\s*,/i);
    }
  });

  it('T05.2 & R2-H1: blocks IME composition Enter (including Safari same-tick compositionend Enter), allows next Enter/button submit, keeps draft non-blocking, and guards disabled clear', async () => {
    const onSubmit = vi.fn();
    const onFilterClick = vi.fn();
    const onReset = vi.fn();

    function Harness({ disabled = false }: { disabled?: boolean }) {
      const [committed, setCommitted] = useState('initial');
      return (
        <DataWorkbenchToolbar
          ariaLabel="测试工作台"
          search={{
            value: committed,
            disabled,
            onSubmit: (next) => {
              onSubmit(next);
              setCommitted(next);
            },
          }}
          filters={
            <button type="button" data-testid="filter-btn" onClick={() => onFilterClick(committed)}>
              切换状态
            </button>
          }
          hasActiveFilters={Boolean(committed)}
          onReset={() => {
            onReset();
            setCommitted('');
          }}
        />
      );
    }

    act(() => root.render(<Harness />));

    const input = container.querySelector<HTMLInputElement>('.dwb-search-input')!;
    expect(input.value).toBe('initial');

    // 输入草稿但不提交：绝不触发 onSubmit
    act(() => setInputValue(input, '中文草稿'));
    expect(onSubmit).not.toHaveBeenCalled();
    expect(container.querySelector('.dwb-search-box')?.getAttribute('data-draft-dirty')).toBe('true');

    // 1. 输入法组词态按回车（compositionstart + Enter）绝不提交
    act(() => {
      input.dispatchEvent(new Event('compositionstart', { bubbles: true }));
      input.dispatchEvent(new KeyboardEvent('keydown', { key: 'Enter', bubbles: true, cancelable: true }));
    });
    expect(onSubmit).not.toHaveBeenCalled();

    // 2. R2-H1 Safari/WebKit：compositionend 后同周期紧跟的 Enter 仍必须拦截不提交
    act(() => {
      input.dispatchEvent(new Event('compositionend', { bubbles: true }));
      input.dispatchEvent(new KeyboardEvent('keydown', { key: 'Enter', bubbles: true, cancelable: true }));
    });
    expect(onSubmit).not.toHaveBeenCalled();

    // 3. keyCode === 229 同样被拦截
    await act(async () => {
      await new Promise((resolve) => setTimeout(resolve, 60));
    });
    act(() => {
      const imeEvent = new KeyboardEvent('keydown', { key: 'Enter', bubbles: true, cancelable: true });
      Object.defineProperty(imeEvent, 'keyCode', { value: 229 });
      input.dispatchEvent(imeEvent);
    });
    expect(onSubmit).not.toHaveBeenCalled();

    // 未提交草稿绝不阻断其他筛选操作，且沿用上次生效搜索词 'initial'
    act(() => container.querySelector<HTMLButtonElement>('[data-testid="filter-btn"]')!.click());
    expect(onFilterClick).toHaveBeenCalledWith('initial');

    // 4. 结束组词保护窗之后的正常下一次 Enter 立即提交
    act(() => {
      input.dispatchEvent(new KeyboardEvent('keydown', { key: 'Enter', bubbles: true, cancelable: true }));
    });
    expect(onSubmit).toHaveBeenCalledTimes(1);
    expect(onSubmit).toHaveBeenLastCalledWith('中文草稿');

    // 修改草稿后点击显式搜索按钮提交
    act(() => setInputValue(input, 'second-query'));
    act(() => container.querySelector<HTMLButtonElement>('[data-search-submit="true"]')!.click());
    expect(onSubmit).toHaveBeenCalledTimes(2);
    expect(onSubmit).toHaveBeenLastCalledWith('second-query');

    // R2-L1：disabled=true 时清空按钮禁用且不触发 onSubmit
    act(() => root.render(<Harness disabled={true} />));
    const disabledClearBtn = container.querySelector<HTMLButtonElement>('.dwb-search-clear')!;
    expect(disabledClearBtn.disabled).toBe(true);
    act(() => disabledClearBtn.click());
    expect(onSubmit).toHaveBeenCalledTimes(2);

    // 恢复可用后点击重置同时清空局部草稿与生效词
    act(() => root.render(<Harness disabled={false} />));
    act(() => setInputValue(input, 'dirty-draft'));
    act(() => container.querySelector<HTMLButtonElement>('[data-workbench-reset="true"]')!.click());
    expect(onReset).toHaveBeenCalledOnce();
    expect(input.value).toBe('');
  });

  it('T05.1 & T05.2: shows 150 matching scope action and 5 selected dock simultaneously, clears on unselected swap, and never renders 0 when stats are unavailable', () => {
    const onScopeAction = vi.fn();

    function DualEntryHarness({
      pageIds,
      matchingCount,
      statsUnavailable = false,
      refreshing = false,
    }: {
      pageIds: number[];
      matchingCount: number | null;
      statsUnavailable?: boolean;
      refreshing?: boolean;
    }) {
      const selection = useTableSelection<number>({
        pageItemIds: pageIds,
        matchingCount,
        scopeKey: 'p1|s50',
        error: statsUnavailable,
      });

      return (
        <div className="dwb-workspace">
          <DataWorkbenchToolbar
            ariaLabel="双入口工作台"
            scopeAction={{
              label: '按条件处理',
              matchingCount: selection.matchingCount,
              disabled: !selection.canRunScopeAction,
              onClick: onScopeAction,
            }}
            stats={[
              { key: 'total', label: '总数', value: statsUnavailable ? null : matchingCount },
              { key: 'warn', label: '异常', value: statsUnavailable ? null : 3, tone: 'warn' },
            ]}
            statsUnavailable={statsUnavailable}
            refreshing={refreshing}
          />
          <DataTable
            columns={[
              { key: 'select', header: '选', hideable: false },
              { key: 'name', header: '名称' },
            ]}
            refreshing={refreshing}
            rows={pageIds.map((id) => ({
              key: id,
              selected: selection.isSelected(id),
              cells: [
                <input
                  key="cb"
                  type="checkbox"
                  data-row-select={id}
                  checked={selection.isSelected(id)}
                  onChange={() => selection.toggleRow(id)}
                />,
                `Record #${id}`,
              ],
            }))}
          />
          <BulkActionDock
            count={selection.selectedCount}
            onClear={selection.clearSelection}
            disabled={!selection.canRunSelectionAction}
            clearDisabled={false}
          >
            <button type="button" className="bulk-dock-btn">处理所选</button>
          </BulkActionDock>
        </div>
      );
    }

    act(() => root.render(<DualEntryHarness pageIds={[1, 2, 3, 4, 5, 6]} matchingCount={150} />));

    // 勾选 5 条，同时验证工具栏「匹配 150 条」与底栏「5 项已选」并存
    for (const id of [1, 2, 3, 4, 5]) {
      act(() => container.querySelector<HTMLInputElement>(`[data-row-select="${id}"]`)!.click());
    }
    const scopeBtn = container.querySelector<HTMLButtonElement>('[data-scope-action="true"]')!;
    const dock = container.querySelector('.bulk-dock')!;
    expect(scopeBtn.disabled).toBe(false);
    expect(scopeBtn.textContent).toContain('匹配 150 条');
    expect(dock.textContent).toContain('5');
    expect(dock.textContent).toContain('项已选');

    // 刷新中保留已有行并显示「刷新中」胶囊
    act(() =>
      root.render(<DualEntryHarness pageIds={[1, 2, 3, 4, 5, 6]} matchingCount={150} refreshing />)
    );
    expect(container.querySelector('[data-refreshing-badge="true"]')?.textContent).toContain('刷新中');
    expect(container.querySelectorAll('tbody tr')).toHaveLength(6);
    expect(container.querySelector('.bulk-dock')?.textContent).toContain('5');

    // 替换未勾选的第 6 条为 7 -> 立即清空 5 条勾选，底栏收起，但工具栏「匹配 150 条」仍可见
    act(() => root.render(<DualEntryHarness pageIds={[1, 2, 3, 4, 5, 7]} matchingCount={150} />));
    expect(container.querySelector('.bulk-dock')).toBeNull();
    expect(container.querySelector('[data-scope-action="true"]')?.textContent).toContain('匹配 150 条');

    // 失败/不可用态：统计胶囊显式标「—」+ 不可用徽章，绝不冒充 0，且范围动作禁用
    act(() =>
      root.render(<DualEntryHarness pageIds={[]} matchingCount={0} statsUnavailable />)
    );
    const statValues = Array.from(container.querySelectorAll('.dwb-stat-value')).map((el) => el.textContent);
    expect(statValues).toEqual(['—', '—']);
    expect(container.querySelector('[data-stats-unavailable="true"]')?.textContent).toContain('统计不可用');
    expect(container.querySelector<HTMLButtonElement>('[data-scope-action="true"]')?.disabled).toBe(true);
  });

  it('T05.2: supports column reorder, width presets, density toggle, Esc focus return, and resetView in DataTableViewOptions + DataTable', () => {
    const columns: DataTableColumn[] = [
      { key: 'domain', header: '域名', hideable: false },
      { key: 'status', header: '状态' },
      { key: 'mx', header: 'MX 状态' },
      { key: 'actions', role: 'actions', header: '操作', hideable: false },
    ];

    function LayoutHarness() {
      const prefs = useTableViewPreferences({
        tableId: 'layout-demo',
        mode: 'admin',
        userId: 55,
        columns,
        defaultDensity: 'default',
      });
      return (
        <div>
          <DataTableViewOptions
            columns={columns}
            hiddenColumnKeys={prefs.hiddenColumnKeys}
            onHiddenColumnKeysChange={prefs.setHiddenColumnKeys}
            columnOrder={prefs.columnOrder}
            onMoveColumn={prefs.moveColumn}
            columnWidths={prefs.columnWidths}
            onColumnWidthChange={prefs.setColumnWidth}
            density={prefs.density}
            onDensityChange={prefs.setDensity}
            isCustomized={prefs.isCustomized}
            onResetView={prefs.resetView}
          />
          <DataTable
            columns={columns}
            columnOrder={prefs.columnOrder}
            columnWidths={prefs.columnWidths}
            hiddenColumnKeys={prefs.hiddenColumnKeys}
            density={prefs.density}
            rows={[{ key: 1, cells: ['a.test', 'active', 'ok', 'edit'] }]}
          />
        </div>
      );
    }

    act(() => root.render(<LayoutHarness />));

    const trigger = container.querySelector<HTMLButtonElement>('.data-table-view-trigger')!;
    act(() => trigger.click());
    const menuEl = document.body.querySelector<HTMLDivElement>('.data-table-view-menu')!;
    expect(menuEl.contains(document.activeElement)).toBe(true);

    // 1. 切换紧凑密度
    const compactBtn = Array.from(document.body.querySelectorAll<HTMLButtonElement>('.dwb-density-btn'))
      .find((b) => b.textContent === '紧凑')!;
    act(() => compactBtn.click());
    expect(container.querySelector('.data-table-shell')?.getAttribute('data-density')).toBe('compact');

    // 2. 上移 mx 列（越过 status）并核验表头与单元格同步重排
    const moveMxUp = document.body.querySelector<HTMLButtonElement>('[aria-label="上移列：MX 状态"]')!;
    act(() => moveMxUp.click());
    const headerKeys = Array.from(container.querySelectorAll<HTMLTableCellElement>('thead th'))
      .map((th) => th.getAttribute('data-column-key'));
    expect(headerKeys).toEqual(['domain', 'mx', 'status', 'actions']);
    const cellTexts = Array.from(container.querySelectorAll<HTMLTableCellElement>('tbody td'))
      .map((td) => td.textContent);
    expect(cellTexts).toEqual(['a.test', 'ok', 'active', 'edit']);

    // 3. 设 status 列为宽（260px）
    const statusRow = document.body.querySelector('[data-view-column-key="status"]')!;
    const wideBtn = Array.from(statusRow.querySelectorAll<HTMLButtonElement>('.dwb-view-width-btn'))
      .find((b) => b.textContent === '宽')!;
    act(() => wideBtn.click());
    const statusTh = container.querySelector<HTMLTableCellElement>('thead th[data-column-key="status"]')!;
    expect(statusTh.style.width).toBe('260px');

    // 4. 按 Esc 关闭菜单并将焦点还原到触发按钮
    act(() => {
      document.dispatchEvent(new KeyboardEvent('keydown', { key: 'Escape', bubbles: true, cancelable: true }));
    });
    expect(document.body.querySelector('.data-table-view-menu')).toBeNull();
    expect(document.activeElement).toBe(trigger);

    // 5. 再次打开并点击「恢复默认视图」
    act(() => trigger.click());
    const resetBtn = document.body.querySelector<HTMLButtonElement>('.data-table-view-reset')!;
    expect(resetBtn.textContent).toContain('恢复默认视图');
    expect(resetBtn.disabled).toBe(false);
    act(() => resetBtn.click());
    expect(container.querySelector('.data-table-shell')?.getAttribute('data-density')).toBe('default');
    const restoredHeaders = Array.from(container.querySelectorAll<HTMLTableCellElement>('thead th'))
      .map((th) => th.getAttribute('data-column-key'));
    expect(restoredHeaders).toEqual(['domain', 'status', 'mx', 'actions']);
  });

  it('R2-H3 & R1-L4 & R2-L4 & R2-M3: keeps full-row colSpan intact under column reorder + hidden col 0, disables lockedOrder move + marks non-hideable, matches clamped width aria-pressed, and clamps PaginationControls at totalItems=0', () => {
    const columns: DataTableColumn[] = [
      { key: 'first', header: '首列', minWidthPx: 150, maxWidthPx: 220 },
      { key: 'locked', header: '锁定列', hideable: false, lockedOrder: true },
      { key: 'third', header: '第三列' },
      { key: 'actions', role: 'actions', header: '操作', hideable: false },
    ];

    function EdgeHarness() {
      const [widths, setWidths] = useState<Record<string, number>>({ first: 150 });
      return (
        <div>
          <DataTableViewOptions
            columns={columns}
            hiddenColumnKeys={['first']}
            onHiddenColumnKeysChange={vi.fn()}
            columnOrder={['third', 'locked', 'first', 'actions']}
            onMoveColumn={vi.fn()}
            columnWidths={widths}
            onColumnWidthChange={(key, w) =>
              setWidths((prev) => {
                const next = { ...prev };
                if (w === null) delete next[key];
                else next[key] = w;
                return next;
              })
            }
          />
          <DataTable
            columns={columns}
            hiddenColumnKeys={['first']}
            columnOrder={['third', 'locked', 'first', 'actions']}
            rows={[
              { key: 'normal', cells: ['v1', 'v2', 'v3', 'act'] },
              { key: 'expanded', cells: [{ content: '展开详情正文', colSpan: 4 }] },
            ]}
          />
          <PaginationControls
            page={5}
            totalPages={12}
            totalItems={0}
            onPageChange={vi.fn()}
          />
        </div>
      );
    }

    act(() => root.render(<EdgeHarness />));

    // R2-H3：隐藏第 0 列且重排列顺序后，全行 colSpan 展开行在桌面端和移动端均不消失且跨满可见列数（3 列）
    const expandedRow = container.querySelector<HTMLTableRowElement>('tbody tr[data-row-key="expanded"]')!;
    const expandedTd = expandedRow.querySelector<HTMLTableCellElement>('td')!;
    expect(expandedTd.textContent).toBe('展开详情正文');
    expect(expandedTd.colSpan).toBe(3);
    const mobileExpanded = container.querySelector('.data-table-mobile-card-span')!;
    expect(mobileExpanded.textContent).toBe('展开详情正文');

    // R2-M3：totalItems=0 时强制钳制为第 1 页且总页数 1，全部翻页按钮禁用
    const pageButtons = Array.from(container.querySelectorAll<HTMLButtonElement>('.pagination-pages-full .pagination-page'));
    expect(pageButtons).toHaveLength(1);
    expect(pageButtons[0].textContent).toBe('1');
    expect(pageButtons[0].getAttribute('aria-current')).toBe('page');
    const navButtons = Array.from(container.querySelectorAll<HTMLButtonElement>('.pagination-btn'));
    expect(navButtons.every((b) => b.disabled)).toBe(true);

    // 打开视图菜单检查 R1-L4（锁定列移动禁用 + 必显列 data-disabled）与 R2-L4（钳制列宽 150px 命中「窄」按钮）
    act(() => container.querySelector<HTMLButtonElement>('.data-table-view-trigger')!.click());
    const lockedRow = document.body.querySelector('[data-view-column-key="locked"]')!;
    expect(lockedRow.querySelector('.data-table-view-option')?.getAttribute('data-disabled')).toBe('true');
    const lockedMoveBtns = Array.from(lockedRow.querySelectorAll<HTMLButtonElement>('.dwb-view-move-btn'));
    expect(lockedMoveBtns.every((btn) => btn.disabled)).toBe(true);

    const firstRow = document.body.querySelector('[data-view-column-key="first"]')!;
    const narrowBtn = Array.from(firstRow.querySelectorAll<HTMLButtonElement>('.dwb-view-width-btn'))
      .find((b) => b.textContent === '窄')!;
    expect(narrowBtn.getAttribute('aria-pressed')).toBe('true');
  });
});
