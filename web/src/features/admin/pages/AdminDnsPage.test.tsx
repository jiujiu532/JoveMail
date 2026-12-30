import { QueryClient, QueryClientProvider } from '@tanstack/react-query';
import { act } from 'react';
import { createRoot, type Root } from 'react-dom/client';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { toast } from 'sonner';
import { useAppStore } from '../../../store';
import zh from '../../../locales/zh-CN';
import { AdminDnsPage } from './AdminDnsPage';

vi.mock('sonner', () => ({
  toast: { success: vi.fn(), error: vi.fn(), info: vi.fn(), warning: vi.fn() },
}));

const run = {
  id: 32,
  trigger: 'schedule',
  status: 'failed',
  checked: 2,
  total: 3,
  passed: 1,
  failed: 1,
  started_at: '2026-12-15T00:00:00Z',
  finished_at: '2026-12-15T00:01:00Z',
  error_message: 'domain check interrupted by service restart',
};
const failed = {
  id: 100,
  run_id: run.id,
  domain: 'wrong.example.test',
  status: 'unhealthy',
  expected_mx: 'mail.example.test',
  mx_records_json: '["old.example.test"]',
  wildcard_ok: false,
  duration_ms: 15,
  error_message: 'Wildcard MX is missing or misconfigured',
};
const healthy = {
  ...failed,
  id: 101,
  domain: 'good.example.test',
  status: 'healthy',
  wildcard_ok: true,
  error_message: '',
};
const success = (data: unknown) => Response.json({ success: true, data });

describe('AdminDnsPage (A07 inspection runs workbench)', () => {
  let root: Root;
  let container: HTMLDivElement;
  let client: QueryClient;
  type MockRun = Omit<typeof run, 'finished_at'> & { finished_at?: string };
  let currentRuns: MockRun[] = [run];
  let currentSettingsLastRun: MockRun = run;
  const details = vi.fn<() => Response>();
  const request = vi.fn(async (path: string, init?: RequestInit) => {
    const method = init?.method ?? 'GET';
    if (path === '/api/admin/domain-check-runs' && method === 'POST') {
      return success({ run: { ...run, id: 33, trigger: 'manual', status: 'running' }, reused: true });
    }
    if (method !== 'GET') throw new Error(`Unexpected mutation: ${method} ${path}`);
    if (path === '/api/admin/domain-check-settings') {
      return success({
        id: 1,
        version: 1,
        enabled: true,
        interval_minutes: 30,
        timeout_ms: 3500,
        max_concurrency: 5,
        resolvers: [],
        check_inactive: false,
        failure_threshold: 2,
        recovery_threshold: 2,
        last_run: currentSettingsLastRun,
      });
    }
    if (path.startsWith('/api/admin/domain-check-runs?')) {
      const parsed = new URL(path, 'http://localhost');
      const perPage = Number(parsed.searchParams.get('per_page') || 50);
      return success({
        runs: currentRuns,
        items: currentRuns,
        page: Number(parsed.searchParams.get('page') || 1),
        per_page: perPage,
        total: currentRuns.length,
        total_pages: 1,
        summary: {
          total: currentRuns.length,
          running: currentRuns.filter((item) => item.status === 'running').length,
          success: currentRuns.filter((item) => item.status === 'success').length,
          failed: currentRuns.filter((item) => item.status === 'failed').length,
          canceled: currentRuns.filter((item) => item.status === 'canceled').length,
          manual: currentRuns.filter((item) => item.trigger === 'manual').length,
          schedule: currentRuns.filter((item) => item.trigger === 'schedule').length,
        },
      });
    }
    if (path === `/api/admin/domain-check-runs/${run.id}`) return details();
    throw new Error(`Unexpected request: ${path}`);
  });
  const dialog = () => document.querySelector<HTMLElement>('[role="dialog"]')!;
  const open = () => container.querySelector<HTMLButtonElement>('button[aria-label="查看巡检详情 #32"]')!;

  beforeEach(async () => {
    currentRuns = [run];
    currentSettingsLastRun = run;
    details.mockReset();
    vi.mocked(toast.success).mockReset();
    vi.mocked(toast.error).mockReset();
    vi.stubGlobal('IS_REACT_ACT_ENVIRONMENT', true);
    vi.stubGlobal('fetch', request.mockClear());
    window.history.replaceState(null, '', '/admin/domains/inspections');
    useAppStore.setState({ language: 'zh-CN' });
    container = document.createElement('div');
    document.body.appendChild(container);
    root = createRoot(container);
    client = new QueryClient({ defaultOptions: { queries: { retry: false } } });
    await act(async () =>
      root.render(
        <QueryClientProvider client={client}>
          <AdminDnsPage />
        </QueryClientProvider>
      )
    );
    await settle();
  });

  afterEach(() => {
    act(() => root.unmount());
    client.clear();
    container.remove();
    window.history.replaceState(null, '', '/');
    vi.unstubAllGlobals();
  });

  it('fetches details only on demand, renders interruption notice, and does not embed settings form', async () => {
    details.mockImplementation(() => success({ run, records: [healthy, failed] }));
    expect(details).not.toHaveBeenCalled();
    // A07 不再内嵌 A08 巡检配置表单或保存栏（仅只读展示下次定时巡检提示）
    expect(container.querySelector('[data-settings-save-bar="true"]')).toBeNull();
    expect(container.querySelector('[data-settings-field="interval_minutes"]')).toBeNull();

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
    act(() => {
      document.dispatchEvent(new KeyboardEvent('keydown', { key: 'Escape' }));
    });
    expect(dialog()).toBeNull();
    expect(details).toHaveBeenCalledTimes(1);
  });

  it('rejects mismatched records and retries only the selected GET', async () => {
    details
      .mockImplementationOnce(() => success({ run, records: [{ ...failed, run_id: 99 }] }))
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
    expect(request.mock.calls.every(([, init]) => (init?.method ?? 'GET') === 'GET')).toBe(true);
  });

  it('triggers manual inspection run from toolbar, reports reused notice, and disables run button while running', async () => {
    const runBtn = container.querySelector<HTMLButtonElement>(
      `button[aria-label="${zh.admin.dnsCheck.run}"]`
    )!;
    expect(runBtn).toBeTruthy();
    expect(runBtn.disabled).toBe(false);
    await act(async () => {
      runBtn.click();
    });
    await settle();
    expect(
      request.mock.calls.some(
        ([path, init]) => path === '/api/admin/domain-check-runs' && init?.method === 'POST'
      )
    ).toBe(true);
    // 复用运行中巡检记录时必须提示已复用文案
    expect(toast.success).toHaveBeenCalledWith(zh.admin.dnsCheck.alreadyRunning);

    // 列表或 settings 存在运行中记录时按钮自动禁用并展示「巡检运行中」
    currentRuns = [{ ...run, id: 33, trigger: 'manual', status: 'running', finished_at: undefined, error_message: '' }];
    currentSettingsLastRun = currentRuns[0];
    await act(async () => {
      await client.invalidateQueries();
    });
    await settle();
    const disabledRunBtn = container.querySelector<HTMLButtonElement>(
      `button[aria-label="${zh.admin.dnsCheck.run}"]`
    )!;
    expect(disabledRunBtn.disabled).toBe(true);
    expect(disabledRunBtn.textContent).toContain('巡检运行中');
  });

  it('passes started_at time range and supports 50/200/500 per_page options', async () => {
    const from = '2026-12-01T00:00:00Z';
    const before = '2026-12-16T00:00:00Z';
    act(() => root.unmount());
    client.clear();
    request.mockClear();
    window.history.replaceState(
      null,
      '',
      `/admin/domains/inspections?created_from=${encodeURIComponent(from)}&created_before=${encodeURIComponent(before)}&dnsPageSize=200`
    );
    root = createRoot(container);
    await act(async () =>
      root.render(
        <QueryClientProvider client={client}>
          <AdminDnsPage />
        </QueryClientProvider>
      )
    );
    await settle();

    const getUrls = () =>
      request.mock.calls
        .map(([p]) => String(p))
        .filter((p) => p.startsWith('/api/admin/domain-check-runs?'));

    const initialCall = getUrls().at(-1)!;
    const initialParams = new URL(initialCall, 'http://localhost').searchParams;
    expect(initialParams.get('created_from')).toBe(from);
    expect(initialParams.get('created_before')).toBe(before);
    expect(initialParams.get('per_page')).toBe('200');

    // 验证分页器提供 50 / 200 / 500 三个标准页容量并支持切换至 500
    const perPageTrigger = container.querySelector<HTMLButtonElement>(
      '.console-list-pager-bar [role="combobox"], .console-list-pager-bar button[aria-haspopup="listbox"]'
    );
    expect(perPageTrigger).toBeTruthy();
    await act(async () => perPageTrigger!.click());
    await settle();
    const optionLabels = Array.from(document.querySelectorAll('[role="option"]')).map((el) =>
      el.textContent?.trim()
    );
    expect(optionLabels.some((t) => t?.includes('50'))).toBe(true);
    expect(optionLabels.some((t) => t?.includes('200'))).toBe(true);
    expect(optionLabels.some((t) => t?.includes('500'))).toBe(true);
    const opt500 = Array.from(document.querySelectorAll<HTMLElement>('[role="option"]')).find((el) =>
      el.textContent?.includes('500')
    )!;
    await act(async () => opt500.click());
    await settle();
    const after500 = new URL(getUrls().at(-1)!, 'http://localhost').searchParams;
    expect(after500.get('per_page')).toBe('500');
  });
});

async function settle() {
  await act(async () => {
    await new Promise((resolve) => setTimeout(resolve, 0));
  });
}
