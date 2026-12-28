import { act, createElement } from 'react';
import { createRoot, type Root } from 'react-dom/client';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import {
  buildTableViewStorageKey,
  sanitizeTableViewPreferences,
  useTableViewPreferences,
  type TableViewColumnDescriptor,
  type UseTableViewPreferencesResult,
} from './useTableViewPreferences';

const SAMPLE_COLUMNS: TableViewColumnDescriptor[] = [
  { key: 'select', hideable: false },
  { key: 'order_no', hideable: false },
  { key: 'user', minWidthPx: 100, maxWidthPx: 320 },
  { key: 'amount', minWidthPx: 90, maxWidthPx: 280 },
  { key: 'status' },
  { key: 'actions', role: 'actions', hideable: false },
];

describe('useTableViewPreferences (T05.2 cross-account isolation & safe fallback)', () => {
  let root: Root;
  let container: HTMLDivElement;

  beforeEach(() => {
    vi.stubGlobal('IS_REACT_ACT_ENVIRONMENT', true);
    localStorage.clear();
    container = document.createElement('div');
    document.body.appendChild(container);
    root = createRoot(container);
  });

  afterEach(() => {
    act(() => root.unmount());
    container.remove();
    localStorage.clear();
    vi.restoreAllMocks();
    vi.unstubAllGlobals();
  });

  it('builds storage keys strictly isolated by origin × userId × mode × tableId × schemaVersion', () => {
    const k1 = buildTableViewStorageKey({
      origin: 'https://mail.example.test',
      userId: 101,
      mode: 'admin',
      tableId: 'admin-orders',
      schemaVersion: 1,
    });
    const k2 = buildTableViewStorageKey({
      origin: 'https://mail.example.test',
      userId: 202,
      mode: 'admin',
      tableId: 'admin-orders',
      schemaVersion: 1,
    });
    const kAnon = buildTableViewStorageKey({
      origin: 'https://mail.example.test',
      userId: null,
      mode: 'admin',
      tableId: 'admin-orders',
      schemaVersion: 1,
    });
    const kWorkspace = buildTableViewStorageKey({
      origin: 'https://mail.example.test',
      userId: 101,
      mode: 'workspace',
      tableId: 'admin-orders',
      schemaVersion: 1,
    });
    const kV2 = buildTableViewStorageKey({
      origin: 'https://mail.example.test',
      userId: 101,
      mode: 'admin',
      tableId: 'admin-orders',
      schemaVersion: 2,
    });

    expect(new Set([k1, k2, kAnon, kWorkspace, kV2]).size).toBe(5);
    expect(k1).toContain(':u101:admin:admin-orders');
    expect(kAnon).toContain(':anon:admin:admin-orders');
  });

  it('isolates preferences across accounts, modes, and tables without leaking or overwriting on switch', () => {
    let latest!: UseTableViewPreferencesResult;

    function Harness({
      userId,
      mode = 'admin',
      tableId = 'admin-orders',
    }: {
      userId: number | null;
      mode?: 'admin' | 'workspace';
      tableId?: string;
    }) {
      latest = useTableViewPreferences({
        tableId,
        mode,
        userId,
        columns: SAMPLE_COLUMNS,
        defaultDensity: 'compact',
      });
      return null;
    }

    // 账号 101 自定义隐藏列、列序、列宽与密度
    act(() => root.render(createElement(Harness, { userId: 101 })));
    act(() => latest.setHiddenColumnKeys(['status']));
    act(() => latest.moveColumn('amount', 'up')); // order_no, amount, user, status
    act(() => latest.setColumnWidth('user', 240));
    act(() => latest.setDensity('default'));

    expect(latest.hiddenColumnKeys).toEqual(['status']);
    expect(latest.columnOrder).toEqual(['select', 'order_no', 'amount', 'user', 'status', 'actions']);
    expect(latest.columnWidths).toEqual({ user: 240 });
    expect(latest.density).toBe('default');
    expect(latest.isCustomized).toBe(true);

    // 核验写入 localStorage 的 JSON 仅含白名单 4 键，无查询/行数据/勾选/凭据
    const storedRaw = localStorage.getItem(latest.storageKey);
    expect(storedRaw).not.toBeNull();
    const parsed = JSON.parse(storedRaw!);
    expect(Object.keys(parsed).sort()).toEqual([
      'columnOrder',
      'columnWidths',
      'density',
      'hiddenColumnKeys',
    ]);

    // 切换到账号 202：读到默认视图且绝不把 101 的偏好写入 202
    act(() => root.render(createElement(Harness, { userId: 202 })));
    expect(latest.hiddenColumnKeys).toEqual([]);
    expect(latest.columnOrder).toEqual(['select', 'order_no', 'user', 'amount', 'status', 'actions']);
    expect(latest.columnWidths).toEqual({});
    expect(latest.density).toBe('compact');
    expect(latest.isCustomized).toBe(false);
    expect(localStorage.getItem(latest.storageKey)).toBeNull();

    // 账号 202 设置独立偏好
    act(() => latest.setHiddenColumnKeys(['amount']));
    expect(latest.hiddenColumnKeys).toEqual(['amount']);

    // 切回账号 101：原偏好完整保留
    act(() => root.render(createElement(Harness, { userId: 101 })));
    expect(latest.hiddenColumnKeys).toEqual(['status']);
    expect(latest.columnOrder).toEqual(['select', 'order_no', 'amount', 'user', 'status', 'actions']);
    expect(latest.columnWidths).toEqual({ user: 240 });
    expect(latest.density).toBe('default');

    // 恢复当前表默认视图：仅清理账号 101 当前表，绝不清空账号 202
    const key101 = latest.storageKey;
    act(() => latest.resetView());
    expect(latest.isCustomized).toBe(false);
    expect(localStorage.getItem(key101)).toBeNull();

    act(() => root.render(createElement(Harness, { userId: 202 })));
    expect(latest.hiddenColumnKeys).toEqual(['amount']);
  });

  it('intersects with authorized columns, drops stale columns, inserts new columns, clamps widths, and strips forbidden fields', () => {
    const sanitized = sanitizeTableViewPreferences(
      {
        hiddenColumnKeys: ['select', 'order_no', 'status', 'revoked_secret_col', 'actions'],
        columnOrder: ['actions', 'status', 'revoked_secret_col', 'user', 'order_no', 'select'],
        columnWidths: {
          user: 9999, // 超出 maxWidthPx=320 -> 钳制 320
          amount: 12, // 低于 minWidthPx=90 -> 钳制 90
          revoked_secret_col: 200,
        },
        density: 'bogus',
        // 恶意/越界字段必须全部丢弃
        search: 'secret',
        selectedIds: [1, 2, 3],
        token: 'key-jovemail-xxx',
      },
      SAMPLE_COLUMNS,
      'compact'
    );

    expect(sanitized.hiddenColumnKeys).toEqual(['status']); // select/order_no/actions 不可隐藏，revoked 剔除
    expect(sanitized.columnOrder).toEqual([
      'select', // 始终锁定在首位
      'status',
      'user',
      'amount', // 新增列按默认位置补入在 user 之后
      'order_no',
      'actions', // 始终锁定在末尾
    ]);
    expect(sanitized.columnWidths).toEqual({ user: 320, amount: 90 });
    expect(sanitized.density).toBe('compact');
    expect('search' in sanitized).toBe(false);
    expect('selectedIds' in sanitized).toBe(false);
    expect('token' in sanitized).toBe(false);
  });

  it('falls back safely to default view when stored JSON is corrupted or localStorage throws', () => {
    const key = buildTableViewStorageKey({
      userId: 7,
      mode: 'admin',
      tableId: 'admin-orders',
      schemaVersion: 1,
    });
    localStorage.setItem(key, '{broken-json!!!');

    let latest!: UseTableViewPreferencesResult;
    function Harness() {
      latest = useTableViewPreferences({
        tableId: 'admin-orders',
        mode: 'admin',
        userId: 7,
        columns: SAMPLE_COLUMNS,
        defaultDensity: 'compact',
      });
      return null;
    }

    act(() => root.render(createElement(Harness)));
    expect(latest.hiddenColumnKeys).toEqual([]);
    expect(latest.columnOrder).toEqual(SAMPLE_COLUMNS.map((c) => c.key));
    expect(latest.density).toBe('compact');
    expect(latest.isCustomized).toBe(false);

    // 模拟 localStorage 拒绝访问（如浏览器隐私模式报错）
    vi.spyOn(Storage.prototype, 'getItem').mockImplementation(() => {
      throw new Error('SecurityError');
    });
    vi.spyOn(Storage.prototype, 'setItem').mockImplementation(() => {
      throw new Error('QuotaExceededError');
    });

    act(() => root.unmount());
    root = createRoot(container);
    act(() => root.render(createElement(Harness)));
    expect(latest.density).toBe('compact');

    // 写入报错时内存态仍正常工作不崩溃
    act(() => latest.setDensity('default'));
    expect(latest.density).toBe('default');
  });

  it('R1-M2 & R1-L2: pins arbitrary lockedOrder columns to exact default slots and reloads fresh localStorage across A -> B -> A switches', () => {
    const columnsWithMiddleLock: TableViewColumnDescriptor[] = [
      { key: 'select', hideable: false },
      { key: 'a' },
      { key: 'pinned_mid', lockedOrder: true, hideable: false },
      { key: 'b' },
      { key: 'c' },
      { key: 'actions', role: 'actions', hideable: false },
    ];

    const sanitized = sanitizeTableViewPreferences(
      {
        columnOrder: ['c', 'pinned_mid', 'b', 'a'],
      },
      columnsWithMiddleLock,
      'compact'
    );
    // pinned_mid 必须固定在默认槽位 index=2，不会被篡改到其他位置
    expect(sanitized.columnOrder).toEqual(['select', 'c', 'pinned_mid', 'b', 'a', 'actions']);

    // A -> B -> A 切换期间外部清除了账号 A 的 localStorage，切回 A 必须重读最新存储而非复活旧内存态
    let latest!: UseTableViewPreferencesResult;
    function SwitchHarness({ userId }: { userId: number }) {
      latest = useTableViewPreferences({
        tableId: 'switch-test',
        mode: 'admin',
        userId,
        columns: SAMPLE_COLUMNS,
        defaultDensity: 'compact',
      });
      return null;
    }

    act(() => root.render(createElement(SwitchHarness, { userId: 101 })));
    act(() => latest.setDensity('default'));
    const key101 = latest.storageKey;
    expect(latest.density).toBe('default');

    // 切到账号 B（202）
    act(() => root.render(createElement(SwitchHarness, { userId: 202 })));
    expect(latest.density).toBe('compact');

    // 外部清理了账号 A 的存储
    localStorage.removeItem(key101);

    // 切回账号 A（101）：必须读到默认 compact，绝不复活旧内存态 default
    act(() => root.render(createElement(SwitchHarness, { userId: 101 })));
    expect(latest.density).toBe('compact');
    expect(latest.isCustomized).toBe(false);
  });
});
