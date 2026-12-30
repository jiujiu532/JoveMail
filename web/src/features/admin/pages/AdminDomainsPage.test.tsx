import { QueryClient, QueryClientProvider } from '@tanstack/react-query';
import { act } from 'react';
import { createRoot, type Root } from 'react-dom/client';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type { User } from '../../../api';
import { queryKeys } from '../../../lib/queryKeys';
import { useAppStore } from '../../../store';
import type { AdminDomainHealth } from '../../../types';
import { AdminDomainsPage } from './AdminDomainsPage';

const ok = (data: unknown) => Response.json({ success: true, data });

function makeAdmin(overrides: Partial<User> = {}): User {
  return {
    id: 1,
    email: 'root@example.test',
    nickname: 'root',
    role: 'admin',
    is_root: true,
    enabled: true,
    daily_limit: 0,
    total_limit: 0,
    used_today: 0,
    total_used: 0,
    public_mailbox_created: 0,
    public_mailbox_today: 0,
    private_mailbox_created: 0,
    created_at: '2026-01-01T00:00:00Z',
    ...overrides,
  };
}

function makeDomain(id: number, domain: string): AdminDomainHealth {
  return {
    id,
    domain,
    mode: 'public',
    active: true,
    mx_verified: true,
    wildcard_enabled: true,
    severity: 'ok',
    issue: 'healthy',
    mailbox_count: 2,
    message_count: 5,
    owner_email: 'owner@example.test',
    created_at: '2026-01-01T00:00:00Z',
    updated_at: '2026-01-01T00:00:00Z',
  };
}

async function flush() {
  await act(async () => {
    await new Promise((resolve) => setTimeout(resolve, 25));
  });
}

async function waitFor<T>(fn: () => T | null | undefined, timeoutMs = 2000): Promise<T> {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    await flush();
    const value = fn();
    if (value) return value;
  }
  throw new Error('Timed out waiting for condition in AdminDomainsPage.test');
}

describe('AdminDomainsPage (A06)', () => {
  let client: QueryClient;
  let container: HTMLDivElement;
  let root: Root;

  beforeEach(() => {
    vi.stubGlobal('IS_REACT_ACT_ENVIRONMENT', true);
    window.history.replaceState(null, '', '/admin/domains/health');
    useAppStore.setState({ language: 'zh-CN' });
    client = new QueryClient({
      defaultOptions: { queries: { retry: false }, mutations: { retry: false } },
    });
    container = document.createElement('div');
    document.body.appendChild(container);
    root = createRoot(container);
  });

  afterEach(() => {
    act(() => root.unmount());
    container.remove();
    client.clear();
    window.history.replaceState(null, '', '/');
    vi.restoreAllMocks();
    vi.unstubAllGlobals();
  });

  it('T12.1: keeps unique onboarding CTA across 3 states, omits time-range picker, and hides delete for non-root admins', async () => {
    let rows: AdminDomainHealth[] = [makeDomain(11, 'alpha.example.test')];
    vi.stubGlobal(
      'fetch',
      vi.fn(async (input: string | URL | Request) => {
        const url = typeof input === 'string' ? input : input instanceof URL ? input.href : input.url;
        if (url.includes('/api/admin/domain-health')) {
          return ok({
            items: rows,
            page: 1,
            per_page: 50,
            total: rows.length,
            total_pages: 1,
            summary: {
              total: rows.length,
              critical: 0,
              warning: 0,
              ok: rows.length,
              active: rows.length,
              inactive: 0,
              mx_verified: rows.filter((item) => item.mx_verified).length,
            },
          });
        }
        return ok({});
      })
    );

    // 1. 普通域名管理员（非 Root）：有数据态可见 1 个接入入口、无时间选择器、不可见删除按钮
    const delegatedAdmin = makeAdmin({ id: 2, is_root: false, admin_permissions: ['domains'] });
    client.setQueryData(queryKeys.me, { user: delegatedAdmin });
    await act(async () => {
      root.render(
        <QueryClientProvider client={client}>
          <AdminDomainsPage />
        </QueryClientProvider>
      );
    });
    await flush();

    expect(container.querySelectorAll('[data-domain-onboard-cta="true"]')).toHaveLength(1);
    expect(container.querySelector('[data-date-range-picker="true"]')).toBeNull();
    expect(container.textContent).toContain('alpha.example.test');
    const mxStat = container.querySelector('[data-stat-key="mx_verified"] .dwb-stat-value');
    expect(mxStat?.textContent?.trim()).toBe('1');
    const delBtnForNonRoot = Array.from(container.querySelectorAll('button')).find((b) =>
      b.textContent?.trim() === '删除'
    );
    expect(delBtnForNonRoot).toBeUndefined();

    // 2. 切为 Root 管理员：accountScope 变化触发重拉后可见删除按钮
    await act(async () => {
      client.setQueryData(queryKeys.me, { user: makeAdmin({ id: 1, is_root: true }) });
    });
    const delBtnForRoot = await waitFor(() =>
      Array.from(container.querySelectorAll('button')).find((b) => b.textContent?.trim() === '删除')
    );
    expect(delBtnForRoot).toBeTruthy();

    // 3. 空态：仍只有 1 个固定接入入口
    rows = [];
    await act(async () => {
      await client.invalidateQueries({ queryKey: queryKeys.admin.domainHealthRoot });
    });
    await flush();
    expect(container.querySelectorAll('[data-domain-onboard-cta="true"]')).toHaveLength(1);

    // 4. 搜索无匹配态：仍只有 1 个固定接入入口
    const searchInput = container.querySelector<HTMLInputElement>('input[type="search"]')!;
    await act(async () => {
      Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, 'value')!.set!.call(searchInput, 'none');
      searchInput.dispatchEvent(new Event('input', { bubbles: true }));
    });
    await act(async () => {
      searchInput.dispatchEvent(new KeyboardEvent('keydown', { key: 'Enter', bubbles: true, cancelable: true }));
    });
    await flush();
    expect(container.querySelectorAll('[data-domain-onboard-cta="true"]')).toHaveLength(1);
  });

  it('Q22: clears current page selection automatically when refreshed rows change members', async () => {
    let batch = [makeDomain(101, 'first.example.test'), makeDomain(102, 'second.example.test')];
    vi.stubGlobal(
      'fetch',
      vi.fn(async (input: string | URL | Request) => {
        const url = typeof input === 'string' ? input : input instanceof URL ? input.href : input.url;
        if (url.includes('/api/admin/domain-health')) {
          return ok({
            items: batch,
            page: 1,
            per_page: 50,
            total: batch.length,
            total_pages: 1,
            summary: {
              total: batch.length,
              critical: 0,
              warning: 0,
              ok: batch.length,
              active: batch.length,
              inactive: 0,
              mx_verified: batch.length,
            },
          });
        }
        return ok({});
      })
    );

    client.setQueryData(queryKeys.me, { user: makeAdmin() });
    await act(async () => {
      root.render(
        <QueryClientProvider client={client}>
          <AdminDomainsPage />
        </QueryClientProvider>
      );
    });
    await flush();

    const selectAll = await waitFor(() =>
      container.querySelector<HTMLInputElement>('input[aria-label="全选本页域名"]')
    );
    await act(async () => {
      selectAll.click();
    });
    expect(selectAll.checked).toBe(true);

    // 刷新后本页成员变化（102 -> 103）-> 必须自动清空全选
    batch = [makeDomain(101, 'first.example.test'), makeDomain(103, 'third.example.test')];
    await act(async () => {
      await client.invalidateQueries({ queryKey: queryKeys.admin.domainHealthRoot });
    });
    await waitFor(() =>
      container.textContent?.includes('third.example.test') &&
      !container.querySelector<HTMLInputElement>('input[aria-label="全选本页域名"]')?.checked
        ? true
        : null
    );

    expect(container.querySelector<HTMLInputElement>('input[aria-label="全选本页域名"]')!.checked).toBe(false);
  });

  it('Q7: pauses selection actions when opened with ?has_q=1 and missing private search keyword', async () => {
    window.history.replaceState(null, '', '/admin/domains/health?has_q=1');
    const rows = [makeDomain(201, 'q7.example.test')];
    vi.stubGlobal(
      'fetch',
      vi.fn(async (input: string | URL | Request) => {
        const url = typeof input === 'string' ? input : input instanceof URL ? input.href : input.url;
        if (url.includes('/api/admin/domain-health')) {
          return ok({
            items: rows,
            page: 1,
            per_page: 50,
            total: 1,
            total_pages: 1,
            summary: { total: 1, critical: 0, warning: 0, ok: 1, active: 1, inactive: 0, mx_verified: 1 },
          });
        }
        return ok({});
      })
    );

    client.setQueryData(queryKeys.me, { user: makeAdmin() });
    await act(async () => {
      root.render(
        <QueryClientProvider client={client}>
          <AdminDomainsPage />
        </QueryClientProvider>
      );
    });
    await flush();

    expect(container.querySelector('[data-search-scope-notice="true"]')).toBeTruthy();
    const selectAll = container.querySelector<HTMLInputElement>('input[aria-label="全选本页域名"]')!;
    const rowCheckbox = container.querySelector<HTMLInputElement>('input[aria-label="选择域名 q7.example.test"]')!;
    expect(selectAll.disabled).toBe(true);
    expect(rowCheckbox.disabled).toBe(true);

    // 显式确认放宽范围后恢复可勾选状态
    const confirmBroaden = container.querySelector<HTMLButtonElement>('[data-confirm-broadened-scope="true"]')!;
    await act(async () => {
      confirmBroaden.click();
    });
    await flush();
    expect(container.querySelector('[data-search-scope-notice="true"]')).toBeNull();
    expect(container.querySelector<HTMLInputElement>('input[aria-label="全选本页域名"]')!.disabled).toBe(false);
  });
});
