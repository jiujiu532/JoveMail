import { QueryClient, QueryClientProvider } from '@tanstack/react-query';
import { act } from 'react';
import { createRoot, type Root } from 'react-dom/client';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { useAppStore } from '../../../store';
import zh from '../../../locales/zh-CN';
import { AdminDnsPage } from './AdminDnsPage';

const run = {
  id: 32, trigger: 'schedule', status: 'failed', checked: 2, total: 3, passed: 1, failed: 1,
  started_at: '2026-12-15T00:00:00Z', finished_at: '2026-12-15T00:01:00Z',
  error_message: 'domain check interrupted by service restart'
};
const failed = {
  id: 100, run_id: run.id, domain: 'wrong.example.test', status: 'unhealthy', expected_mx: 'mail.example.test',
  mx_records_json: '["old.example.test"]', wildcard_ok: false, duration_ms: 15, error_message: 'Wildcard MX is missing or misconfigured'
};
const healthy = { ...failed, id: 101, domain: 'good.example.test', status: 'healthy', wildcard_ok: true, error_message: '' };
const success = (data: unknown) => Response.json({ success: true, data });

describe('AdminDnsPage inspection results', () => {
  let root: Root;
  let container: HTMLDivElement;
  let client: QueryClient;
  const details = vi.fn<() => Response>();
  const request = vi.fn(async (path: string, init: RequestInit) => {
    if (init.method && init.method !== 'GET') throw new Error('Unexpected mutation');
    if (path === '/api/admin/domain-check-settings') return success({
      enabled: true, interval_minutes: 30, timeout_ms: 3500, max_concurrency: 5, resolvers: [],
      check_inactive: false, failure_threshold: 2, recovery_threshold: 2, last_run: run
    });
    if (path.startsWith('/api/admin/domain-check-runs?')) return success({ runs: [run], page: 1, total: 1, total_pages: 1 });
    if (path === `/api/admin/domain-check-runs/${run.id}`) return details();
    throw new Error('Unexpected request');
  });
  const dialog = () => document.querySelector<HTMLElement>('[role="dialog"]')!;
  const open = () => container.querySelector<HTMLButtonElement>('button[aria-label="查看巡检详情 #32"]')!;

  beforeEach(async () => {
    details.mockReset();
    vi.stubGlobal('IS_REACT_ACT_ENVIRONMENT', true);
    vi.stubGlobal('fetch', request.mockClear());
    useAppStore.setState({ language: 'zh-CN' });
    container = document.createElement('div');
    document.body.appendChild(container);
    root = createRoot(container);
    client = new QueryClient({ defaultOptions: { queries: { retry: false } } });
    await act(async () => root.render(<QueryClientProvider client={client}><AdminDnsPage /></QueryClientProvider>));
    await settle();
  });
  afterEach(() => {
    act(() => root.unmount());
    client.clear();
    container.remove();
    vi.unstubAllGlobals();
  });

  it('fetches only on demand and shows saved domain results with the interruption notice', async () => {
    details.mockImplementation(() => success({ run, records: [healthy, failed] }));
    expect(details).not.toHaveBeenCalled();
    await act(async () => open().click());
    await settle();
    expect(dialog().textContent).toContain('服务重启中断了巡检');
    expect(dialog().textContent).toContain('2/3');
    expect(dialog().textContent).toContain(healthy.domain);
    expect(dialog().textContent).toContain('old.example.test');
    expect(dialog().textContent).toContain('mail.example.test');
    expect(dialog().textContent).toContain('泛域名 MX 未通过');
    act(() => dialog().querySelector<HTMLInputElement>('input[type="checkbox"]')!.click());
    expect(dialog().textContent).toContain(failed.domain);
    expect(dialog().textContent).not.toContain(healthy.domain);
    act(() => { document.dispatchEvent(new KeyboardEvent('keydown', { key: 'Escape' })); });
    expect(dialog()).toBeNull();
    expect(details).toHaveBeenCalledTimes(1);
  });

  it('rejects mismatched records and retries only the selected GET', async () => {
    details.mockImplementationOnce(() => success({ run, records: [{ ...failed, run_id: 99 }] }))
      .mockImplementationOnce(() => success({ run, records: [failed] }));
    await act(async () => open().click());
    await settle();
    expect(dialog().textContent).not.toContain(failed.domain);
    const retry = dialog().querySelector<HTMLButtonElement>('[role="alert"] button')!;
    expect(retry.textContent).toContain(zh.common.retry);
    await act(async () => retry.click());
    await settle();
    expect(dialog().textContent).toContain(failed.domain);
    expect(details).toHaveBeenCalledTimes(2);
    expect(request.mock.calls.every(([, init]) => (init.method ?? 'GET') === 'GET')).toBe(true);
  });

  it('increments expected_version across consecutive domain check settings saves via cache sync', async () => {
    let liveSettings = {
      id: 1,
      version: 1,
      enabled: true,
      interval_minutes: 30,
      timeout_ms: 3500,
      max_concurrency: 5,
      resolver_list_json: '["1.1.1.1:53"]',
      resolvers: ['1.1.1.1:53'],
      check_inactive: false,
      failure_threshold: 2,
      recovery_threshold: 2,
      last_run: run
    };
    const patchBodies: Array<Record<string, unknown>> = [];
    vi.stubGlobal('fetch', vi.fn(async (path: string, init: RequestInit) => {
      if (path === '/api/admin/domain-check-settings' && init.method === 'PATCH') {
        const body = JSON.parse(String(init.body)) as Record<string, unknown>;
        patchBodies.push(body);
        liveSettings = {
          ...liveSettings,
          interval_minutes: Number(body.interval_minutes),
          version: liveSettings.version + 1
        };
        return success(liveSettings);
      }
      if (path === '/api/admin/domain-check-settings') return success(liveSettings);
      if (path.startsWith('/api/admin/domain-check-runs?')) {
        return success({ runs: [run], page: 1, total: 1, total_pages: 1 });
      }
      throw new Error(`Unexpected request: ${path}`);
    }));

    client.clear();
    await act(async () => root.render(<QueryClientProvider client={client}><AdminDnsPage /></QueryClientProvider>));
    await settle();

    const intervalInput = container.querySelector<HTMLInputElement>('input[type="number"]')!;
    const setVal = (v: string) => {
      act(() => {
        Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, 'value')!.set!.call(intervalInput, v);
        intervalInput.dispatchEvent(new Event('input', { bubbles: true }));
      });
    };
    const saveButton = () =>
      container.querySelector<HTMLButtonElement>(`button[aria-label="${zh.admin.dnsCheck.save}"]`)!;

    // 第 1 次保存携带 expected_version=1 -> 返回 version=2
    setVal('20');
    await act(async () => saveButton().click());
    await settle();

    // 第 2 次连续保存立即使用缓存中同步回写的 version=2
    setVal('15');
    await act(async () => saveButton().click());
    await settle();

    expect(patchBodies.map((b) => b.expected_version)).toEqual([1, 2]);
  });
});

async function settle() {
  await act(async () => { await new Promise((resolve) => setTimeout(resolve, 0)); });
}
