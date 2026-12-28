import { act } from 'react';
import { createRoot, type Root } from 'react-dom/client';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { useAppStore } from '../../store';
import { BulkActionDock } from './BulkActionDock';

describe('BulkActionDock', () => {
  let container: HTMLDivElement;
  let root: Root;

  beforeEach(() => {
    vi.stubGlobal('IS_REACT_ACT_ENVIRONMENT', true);
    useAppStore.setState({ ...useAppStore.getInitialState(), language: 'zh-CN' });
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

  it('renders nothing when count is 0 and shows elevated dock when count >= 1', () => {
    const onClear = vi.fn();
    act(() => {
      root.render(
        <BulkActionDock count={0} onClear={onClear}>
          <button type="button" className="bulk-dock-btn">删除</button>
        </BulkActionDock>
      );
    });
    expect(container.querySelector('.bulk-dock')).toBeNull();

    act(() => {
      root.render(
        <BulkActionDock count={3} onClear={onClear}>
          <button type="button" className="bulk-dock-btn is-danger">删除</button>
        </BulkActionDock>
      );
    });
    const dock = container.querySelector('.bulk-dock');
    expect(dock).not.toBeNull();
    expect(dock?.textContent).toContain('3');
    expect(dock?.textContent).toContain('项已选');
    expect(dock?.textContent).toContain('删除');

    act(() => {
      container.querySelector<HTMLButtonElement>('.bulk-dock-close')?.click();
    });
    expect(onClear).toHaveBeenCalledOnce();
  });

  it('clears selection on Escape unless a modal dialog is open', () => {
    const onClear = vi.fn();
    act(() => {
      root.render(
        <BulkActionDock count={2} onClear={onClear}>
          <button type="button" className="bulk-dock-btn">操作</button>
        </BulkActionDock>
      );
    });

    // 有弹窗存在时 Esc 让位给弹窗
    const dialog = document.createElement('div');
    dialog.setAttribute('role', 'alertdialog');
    document.body.appendChild(dialog);
    act(() => {
      window.dispatchEvent(new KeyboardEvent('keydown', { key: 'Escape', cancelable: true }));
    });
    expect(onClear).not.toHaveBeenCalled();
    dialog.remove();

    // 无弹窗时 Esc 清空选择
    act(() => {
      window.dispatchEvent(new KeyboardEvent('keydown', { key: 'Escape', cancelable: true }));
    });
    expect(onClear).toHaveBeenCalledOnce();
  });

  it('T02-M1: keeps close button and Escape working when disabled=true with clearDisabled=false, and blocks both when clearDisabled=true', () => {
    const onClear = vi.fn();
    act(() => {
      root.render(
        <BulkActionDock count={2} onClear={onClear} disabled={true} clearDisabled={false}>
          <button type="button" className="bulk-dock-btn" disabled>删除</button>
        </BulkActionDock>
      );
    });

    const closeBtn = container.querySelector<HTMLButtonElement>('.bulk-dock-close')!;
    expect(closeBtn.disabled).toBe(false);

    act(() => closeBtn.click());
    expect(onClear).toHaveBeenCalledTimes(1);

    act(() => {
      window.dispatchEvent(new KeyboardEvent('keydown', { key: 'Escape', cancelable: true }));
    });
    expect(onClear).toHaveBeenCalledTimes(2);

    // 真实批量变更执行中（clearDisabled=true）禁止点 × 或按 Esc 清空
    act(() => {
      root.render(
        <BulkActionDock count={2} onClear={onClear} disabled={true} clearDisabled={true}>
          <button type="button" className="bulk-dock-btn" disabled>删除</button>
        </BulkActionDock>
      );
    });

    expect(container.querySelector<HTMLButtonElement>('.bulk-dock-close')?.disabled).toBe(true);
    act(() => {
      window.dispatchEvent(new KeyboardEvent('keydown', { key: 'Escape', cancelable: true }));
    });
    expect(onClear).toHaveBeenCalledTimes(2);
  });
});
