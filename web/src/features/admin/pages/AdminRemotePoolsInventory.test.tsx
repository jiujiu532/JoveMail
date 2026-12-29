import { QueryClient, QueryClientProvider } from '@tanstack/react-query';
import { act } from 'react';
import { createRoot, type Root } from 'react-dom/client';
import { toast } from 'sonner';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { queryKeys } from '../../../lib/queryKeys';
import { useAppStore } from '../../../store';
import { adminRemoteInventoryT06Key } from '../api/remoteInventoryApi';
import { AdminRemotePoolsPage } from './AdminRemotePoolsPage';

vi.mock('sonner', () => ({ toast: { success: vi.fn(), error: vi.fn(), info: vi.fn() } }));

const pool = { id: 5, family: 'outlook', name: 'East', enabled: true };
const item = {
  id: 41, pool_id: pool.id, access_mode: 'pool', address: 'pool@example.test', status: 'healthy',
  inventory_status: 'available', provider_kind: 'microsoft_graph', family: 'outlook', access_generation: 3, has_secret: true,
  created_at: '2026-10-01T00:00:00Z'
};
const assigned = {
  ...item, inventory_status: 'assigned', assignment_id: 92, assignee_user_id: 15, assignment_status: 'active',
  assigned_at: '2026-10-01T01:00:00Z', expires_at: '2099-10-01T01:00:00Z'
};
const reading = { ...assigned, inventory_status: 'reading', read_revision: crypto.randomUUID() };
const inventory = '/api/admin/remote-inventory';
const pools = '/api/admin/remote-pools';
const defaultT06Query = `${inventory}?page=1&per_page=50&sort=created_at&direction=desc`;
const defaultT06Key = adminRemoteInventoryT06Key('u1', {
  page: 1,
  perPage: 50,
  sort: 'created_at',
  direction: 'desc'
});
const ok = (data: unknown) => Response.json({ success: true, data });
const list = (items: unknown[]) => ({
  items,
  page: 1,
  per_page: 50,
  total: items.length,
  total_pages: 1,
  summary: { total: items.length, available: 0, assigned: 0, quarantined: 0, disabled: 0 }
});

function button(name: string) {
  const target = Array.from(document.querySelectorAll('button')).find((b) => b.textContent?.trim() === name);
  expect(target, name).toBeDefined();
  return target!;
}

async function settle() {
  await act(async () => { await new Promise((resolve) => setTimeout(resolve, 0)); });
}

async function click(name: string) {
  await act(async () => button(name).click());
  await settle();
}

function enter(selector: string, value: string) {
  const target = document.querySelector<HTMLInputElement>(`[role*="dialog"] ${selector}`)!;
  act(() => {
    Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, 'value')!.set!.call(target, value);
    target.dispatchEvent(new Event('input', { bubbles: true }));
  });
  return target;
}

describe('Admin inventory operations', () => {
  let root: Root;
  let container: HTMLDivElement;
  let client: QueryClient;
  const reads = vi.fn<() => Promise<Response> | Response>();
  const writes = vi.fn<(path: string, body: unknown) => Response>();
  beforeEach(() => {
    vi.stubGlobal('IS_REACT_ACT_ENVIRONMENT', true);
    window.history.replaceState({}, '', '/');
    useAppStore.setState({ language: 'zh-CN' });
    client = new QueryClient({ defaultOptions: { queries: { retry: false, staleTime: Infinity } } });
    client.setQueryData(queryKeys.me, { user: { id: 1, role: 'admin', enabled: true, admin_permissions: ['inventory'] } });
    reads.mockReset().mockImplementation(() => ok(list([reading])));
    writes.mockReset();
    vi.stubGlobal('fetch', async (path: string, init?: RequestInit) => {
      if (init?.method === 'POST') return writes(path, JSON.parse(String(init.body)));
      if (path === defaultT06Query) return reads();
      throw new Error(`Unexpected request: ${path}`);
    });
    container = document.createElement('div');
    document.body.appendChild(container);
    root = createRoot(container);
  });
  afterEach(() => {
    act(() => root.unmount());
    container.remove();
    client.clear();
    vi.unstubAllGlobals();
    vi.clearAllMocks();
  });
  async function render(rows: unknown[]) {
    client.setQueryData(defaultT06Key, list(rows));
    await act(async () => root.render(<QueryClientProvider client={client}><AdminRemotePoolsPage /></QueryClientProvider>));
    await settle();
  }

  it.each([
    ['收回租约', 'return', 'handover', '交接中'],
    ['收回租约', 'return', 'quarantine', '隔离中'],
    ['撤销并隔离', 'revoke', 'revoking', '撤销中'],
    ['撤销并隔离', 'revoke', 'quarantine', '隔离中']
  ])('accepts %s with a %s response of %s and refreshes the list', async (name, verb, status, label) => {
    const result = { ...item, inventory_status: status };
    reads.mockImplementationOnce(() => ok(list([reading]))).mockImplementation(() => ok(list([result])));
    writes.mockImplementationOnce(() => ok(result));
    await render([reading]);
    await click(name);
    expect(writes).not.toHaveBeenCalled();
    await click('确认');
    expect(writes).toHaveBeenCalledExactlyOnceWith(`${inventory}/41/${verb}`, { access_generation: reading.access_generation });
    expect(toast.success).toHaveBeenCalledOnce();
    expect(container.textContent).toContain(label);
  });

  it.each([['收回租约', 'return'], ['撤销并隔离', 'revoke']])('refreshes without retrying %s on a newer lease for the same user', async (name, verb) => {
    const replacement = { ...assigned, assignment_id: 93, access_generation: 4 };
    reads.mockImplementationOnce(() => ok(list([assigned]))).mockImplementation(() => ok(list([replacement])));
    writes.mockImplementationOnce(() => Response.json({ success: false, error: 'lease generation changed' }, { status: 409 }));
    await render([assigned]);
    await click(name);
    await click('确认');
    expect(writes).toHaveBeenCalledExactlyOnceWith(`${inventory}/41/${verb}`, { access_generation: assigned.access_generation });
    expect(toast.success).not.toHaveBeenCalled();
    expect(toast.error).toHaveBeenCalledOnce();
    expect(client.getQueryData(defaultT06Key)).toEqual(list([replacement]));
  });

  it('checks the exact read revision, confirms interruption, and requires a second action to release quarantine', async () => {
    const handover = { ...item, inventory_status: 'handover', read_revision: crypto.randomUUID() };
    const quarantine = { ...item, inventory_status: 'quarantine' };
    reads.mockImplementationOnce(() => ok(list([handover]))).mockImplementation(() => ok(list([quarantine])));
    writes.mockImplementationOnce(() => ok(quarantine)).mockImplementationOnce(() => ok(item));
    await render([handover]);
    await click('核实中断');
    expect(document.body.textContent).toContain(handover.read_revision);
    expect(button('已核实进程停止，恢复状态').disabled).toBe(true);
    enter('input', item.address);
    await click('已核实进程停止，恢复状态');
    expect(writes).toHaveBeenCalledExactlyOnceWith(`${inventory}/41/release`, {
      read_revision: handover.read_revision, access_generation: 3, confirmed_stopped: true
    });
    expect(container.textContent).toContain('隔离中');
    await click('解除隔离');
    await click('确认');
    expect(writes).toHaveBeenNthCalledWith(2, `${inventory}/41/release`, { access_generation: quarantine.access_generation });
    expect(toast.success).toHaveBeenCalledTimes(2);
  });

  it('releases a never-assigned mailbox with explicit generation zero', async () => {
    const initial = { ...item, access_generation: 0 };
    const quarantine = { ...initial, inventory_status: 'quarantine' };
    reads.mockImplementationOnce(() => ok(list([quarantine]))).mockImplementation(() => ok(list([initial])));
    writes.mockImplementationOnce(() => ok(initial));
    await render([quarantine]);
    await click('解除隔离');
    await click('确认');
    expect(writes).toHaveBeenCalledExactlyOnceWith(`${inventory}/41/release`, { access_generation: 0 });
    expect(toast.success).toHaveBeenCalledOnce();
  });

  it('only confirms an active read recovery for the original assignee', async () => {
    writes.mockImplementationOnce(() => ok(assigned));
    await render([reading]);
    await click('核实中断');
    enter('input', item.address);
    await click('已核实进程停止，恢复状态');
    expect(writes).toHaveBeenCalledOnce();
    expect(toast.success).toHaveBeenCalledOnce();
  });

  it.each([{ read_revision: crypto.randomUUID() }, { access_generation: 4 }, { assignment_id: 93 }, { access_mode: 'self_bound' }])(
    'cancels interrupted-read recovery after a changed snapshot %j', async (replacement) => {
      reads.mockImplementationOnce(() => ok(list([{ ...reading, ...replacement }])));
      await render([reading]);
      await click('核实中断');
      enter('input', item.address);
      await click('已核实进程停止，恢复状态');
      expect(writes).not.toHaveBeenCalled();
      expect(toast.error).toHaveBeenCalledOnce();
    }
  );

  it('does not submit a pending change after inventory permission is withdrawn', async () => {
    let finish!: (result: Response) => void;
    reads.mockReturnValueOnce(new Promise((resolve) => { finish = resolve; }));
    await render([reading]);
    await click('收回租约');
    await click('确认');
    expect(reads).toHaveBeenCalledOnce();
    act(() => client.setQueryData(queryKeys.me, { user: { id: 1, enabled: true, role: 'admin', admin_permissions: [] } }));
    await settle();
    await act(async () => finish(ok(list([reading]))));
    expect(writes).not.toHaveBeenCalled();
    expect(document.body.textContent).not.toContain(item.address);
  });

  it('hides self-bound rows and withholds release and recovery controls on unusable or unverifiable inventory', async () => {
    await render([
      { ...item, id: 1, access_mode: 'self_bound', address: 'personal@example.test' },
      { ...item, id: 2, status: 'error', inventory_status: 'quarantine' },
      { ...item, id: 3, status: 'error' },
      { ...item, id: 4, inventory_status: 'handover', read_revision: 'invalid' }
    ]);
    expect(container.textContent).toContain('异常停供');
    expect(container.textContent).not.toMatch(/personal@example.test|解除隔离|核实中断/);
  });

  it.each(['ok', 'uncertain'])('creates the first pool and verifies a single inventory addition with %s response', async (result) => {
    const routes: string[] = [];
    let created = false;
    let added = false;
    let validRequest = false;
    const transient = crypto.randomUUID();
    vi.stubGlobal('fetch', async (path: string, init?: RequestInit) => {
      if (path === `${pools}?family=outlook&page=1&per_page=20`) return ok(list(created ? [pool] : []));
      if (path.startsWith(`${inventory}?`)) return ok(list(added ? [item] : []));
      if (init?.method !== 'POST') throw new Error(`Unexpected request: ${path}`);
      routes.push(path);
      const data = JSON.parse(String(init.body));
      if (path === pools) {
        created = data.name === pool.name && data.family === pool.family && data.enabled === true;
        return ok(pool);
      }
      if (path === inventory) {
        validRequest = data.pool_id === pool.id && data.address === item.address && data.provider_kind === item.provider_kind &&
          data.client_id === 'test-app' && data.secret === transient && data.secret_kind === 'oauth_refresh';
        added = true;
        return result === 'ok' ? ok(item) : ok({ ...item, pool_id: 9 });
      }
      throw new Error('Unexpected write');
    });
    await render([]);
    await click('管理号池');
    expect(document.body.textContent).toContain('还没有号池');
    enter('[aria-label="号池名称"]', ' East ');
    await click('创建号池');
    await click('补充库存');
    enter('input[type="email"]', item.address);
    enter('input[autocomplete="off"]:not([type="email"])', 'test-app');
    expect(button('加入号池').disabled).toBe(true);
    const field = enter('input[type="password"]', transient);
    await click('加入号池');
    expect(validRequest).toBe(true);
    expect(field.value === '').toBe(true);
    expect(JSON.stringify(client.getMutationCache().getAll().map((m) => m.state)).includes(transient)).toBe(false);
    if (result === 'uncertain') {
      expect(document.body.textContent).toContain('入库结果未确认');
      await click('查看库存');
    }
    expect(routes).toEqual([pools, inventory]);
    expect(container.textContent).toContain(item.address);
    expect(container.textContent).toContain('#5 · East');
  });
});
