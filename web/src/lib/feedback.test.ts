import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { dissolveElement } from './dissolve';
import { runDeleteRowsEffect } from './feedback';

vi.mock('./dissolve', () => ({
  dissolveElement: vi.fn().mockResolvedValue(undefined),
  dissolveContainer: vi.fn().mockResolvedValue(undefined)
}));

function mockVisibleRect(el: HTMLElement) {
  vi.spyOn(el, 'getBoundingClientRect').mockReturnValue({
    x: 0,
    y: 0,
    top: 0,
    left: 0,
    right: 320,
    bottom: 40,
    width: 320,
    height: 40,
    toJSON: () => ({})
  });
}

function createTableFixture(id: string, rowKeys: Array<string | number>) {
  const box = document.createElement('div');
  box.dataset.tableId = id;
  const table = document.createElement('table');
  const tbody = document.createElement('tbody');
  const rows = new Map<string, HTMLTableRowElement>();

  for (const key of rowKeys) {
    const tr = document.createElement('tr');
    tr.setAttribute('data-row-key', String(key));
    const td = document.createElement('td');
    td.textContent = `${id}-row-${key}`;
    tr.appendChild(td);
    mockVisibleRect(tr);
    tbody.appendChild(tr);
    rows.set(String(key), tr);
  }

  table.appendChild(tbody);
  box.appendChild(table);
  document.body.appendChild(box);
  return { box, rows };
}

describe('runDeleteRowsEffect', () => {
  let hostCleanups: Array<() => void> = [];

  beforeEach(() => {
    vi.clearAllMocks();
    hostCleanups = [];
  });

  afterEach(() => {
    for (const cleanup of hostCleanups) {
      cleanup();
    }
    hostCleanups = [];
    vi.restoreAllMocks();
  });

  function mountTwoSiblingTables() {
    const tableA = createTableFixture('table-a', [1, 2]);
    const tableB = createTableFixture('table-b', [1, 2]);
    hostCleanups.push(
      () => tableA.box.remove(),
      () => tableB.box.remove()
    );
    return { tableA, tableB };
  }

  it('单项删除仅作用于 scope 指定表格容器，绝不串表到同 data-row-key 的兄弟表格', async () => {
    const { tableA, tableB } = mountTwoSiblingTables();
    const dissolveMock = vi.mocked(dissolveElement);

    await runDeleteRowsEffect([2], { scope: tableA.box, waitForModalExit: false });

    expect(dissolveMock).toHaveBeenCalledTimes(1);
    const [targetEl, options] = dissolveMock.mock.calls[0];
    expect(targetEl).toBe(tableA.rows.get('2'));
    expect(tableA.box.contains(targetEl)).toBe(true);
    expect(tableB.box.contains(targetEl)).toBe(false);
    expect(targetEl).not.toBe(tableB.rows.get('2'));
    expect(options).toMatchObject({ duration: 400, blockSize: 4, direction: 'out' });
  });

  it('整组批量删除仅消散 scope 内匹配行，不触碰兄弟表格同名行', async () => {
    const { tableA, tableB } = mountTwoSiblingTables();
    const dissolveMock = vi.mocked(dissolveElement);

    await runDeleteRowsEffect([1, 2], { scope: tableA.box, waitForModalExit: false });

    expect(dissolveMock).toHaveBeenCalledTimes(2);
    const calledElements = dissolveMock.mock.calls.map(([el]) => el);
    expect(calledElements).toEqual([tableA.rows.get('1'), tableA.rows.get('2')]);
    expect(calledElements.every((el) => tableA.box.contains(el))).toBe(true);
    expect(calledElements.some((el) => tableB.box.contains(el))).toBe(false);
    for (const [, options] of dissolveMock.mock.calls) {
      expect(options).toMatchObject({ duration: 320, blockSize: 4, direction: 'up' });
    }
  });

  it('DOM 序靠后的兄弟表作为 scope 时，单项与整组均严格命中该表而非前表（封堵 document.querySelector 退化盲区）', async () => {
    const { tableA, tableB } = mountTwoSiblingTables();
    const dissolveMock = vi.mocked(dissolveElement);

    // 单项指定 DOM 中靠后的 tableB
    await runDeleteRowsEffect([2], { scope: tableB.box, waitForModalExit: false });
    expect(dissolveMock).toHaveBeenCalledTimes(1);
    expect(dissolveMock.mock.calls[0][0]).toBe(tableB.rows.get('2'));
    expect(tableA.box.contains(dissolveMock.mock.calls[0][0])).toBe(false);

    dissolveMock.mockClear();

    // 整组指定 DOM 中靠后的 tableB
    await runDeleteRowsEffect([1, 2], { scope: tableB.box, waitForModalExit: false });
    expect(dissolveMock).toHaveBeenCalledTimes(2);
    const calledElements = dissolveMock.mock.calls.map(([el]) => el);
    expect(calledElements).toEqual([tableB.rows.get('1'), tableB.rows.get('2')]);
    expect(calledElements.some((el) => tableA.box.contains(el))).toBe(false);
  });

  it('默认 waitForModalExit=true：存在可见确认框遮罩时等待其卸载后再启动行消散', async () => {
    const { tableA, tableB } = mountTwoSiblingTables();
    const dissolveMock = vi.mocked(dissolveElement);

    const visibleModal = document.createElement('div');
    visibleModal.className = 'confirm-dialog-panel';
    mockVisibleRect(visibleModal);
    document.body.appendChild(visibleModal);
    hostCleanups.push(() => visibleModal.remove());

    let finished = false;
    const effectPromise = runDeleteRowsEffect([2], { scope: tableB.box }).then(() => {
      finished = true;
    });

    // 遮罩仍在 DOM 且可见期间，消散动画尚未触发
    await new Promise<void>((resolve) => setTimeout(resolve, 40));
    expect(finished).toBe(false);
    expect(dissolveMock).toHaveBeenCalledTimes(0);

    // 遮罩从 DOM 卸载后，消散动画立即放行且严格只作用于 tableB
    visibleModal.remove();
    await effectPromise;
    expect(finished).toBe(true);
    expect(dissolveMock).toHaveBeenCalledTimes(1);
    expect(dissolveMock.mock.calls[0][0]).toBe(tableB.rows.get('2'));
    expect(tableA.box.contains(dissolveMock.mock.calls[0][0])).toBe(false);
  });

  it('反例：空键列表、未知键不触发消散且不抛错，excludeSelector 跳过容器内被排除行', async () => {
    const { tableA, tableB } = mountTwoSiblingTables();
    const dissolveMock = vi.mocked(dissolveElement);

    await expect(runDeleteRowsEffect([], { scope: tableA.box, waitForModalExit: false })).resolves.toBeUndefined();
    await expect(runDeleteRowsEffect([999], { scope: tableA.box, waitForModalExit: false })).resolves.toBeUndefined();
    expect(dissolveMock).toHaveBeenCalledTimes(0);

    // 即使位于目标 scope 内，命中 excludeSelector 的行也必须跳过
    const rowA1 = tableA.rows.get('1')!;
    rowA1.classList.add('is-excluded-row');
    await runDeleteRowsEffect([1, 2], {
      scope: tableA.box,
      excludeSelector: '.is-excluded-row',
      waitForModalExit: false
    });

    expect(dissolveMock).toHaveBeenCalledTimes(1);
    const [targetEl] = dissolveMock.mock.calls[0];
    expect(targetEl).toBe(tableA.rows.get('2'));
    expect(targetEl).not.toBe(rowA1);
    expect(tableB.box.contains(targetEl)).toBe(false);
  });
});
