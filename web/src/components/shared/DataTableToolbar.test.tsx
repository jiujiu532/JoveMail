import { readFileSync } from 'node:fs';
import { act, useRef, useState } from 'react';
import { createRoot, type Root } from 'react-dom/client';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { DataTable, type DataTableColumn } from './DataTable';
import { DataTableViewOptions } from './DataTableToolbar';
import { FloatingDropdown } from './FloatingDropdown';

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
    Object.defineProperty(window, 'innerWidth', { configurable: true, value: 1280 });
    Object.defineProperty(window, 'innerHeight', { configurable: true, value: 800 });
    container = document.createElement('div');
    document.body.append(container);
    root = createRoot(container);
  });

  afterEach(() => {
    act(() => root.unmount());
    container.remove();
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
        // 按钮在主工作区最左侧，若向右对齐会向左探出到 x=104 压在侧栏上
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
    // 720 - 6 - 220 = 494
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

  it('enforces unified visual contract and forbids pure black/white in form-controls and data-table CSS', () => {
    const formCss = readFileSync('src/styles/form-controls.css', 'utf8');
    const tableCss = readFileSync('src/styles/data-table.css', 'utf8');

    expect(formCss).toContain('input[type="checkbox"]:not(.sr-only)');
    expect(formCss).toContain('input[type="checkbox"]:not(.sr-only):checked::after');
    expect(formCss).toContain('input[type="checkbox"]:not(.sr-only):indeterminate::after');
    expect(formCss).toContain('border-radius: 0.65rem;');
    expect(tableCss).toContain('border-radius: 0.65rem;');
    expect(tableCss).toContain('.data-table-view-option-indicator');

    for (const css of [formCss, tableCss]) {
      expect(css).not.toMatch(/#(?:000000|ffffff|000|fff)\b/i);
      expect(css).not.toMatch(/rgba\(\s*(?:0\s*,\s*0\s*,\s*0|255\s*,\s*255\s*,\s*255)\s*,/i);
    }
  });
});
