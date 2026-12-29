import { QueryClient, QueryClientProvider } from '@tanstack/react-query';
import { act } from 'react';
import { createRoot, type Root } from 'react-dom/client';
import { renderToStaticMarkup } from 'react-dom/server';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type { User } from '../../../api';
import { formatSiteMidnightInViewerTimezone } from '../../../lib/businessTimezone';
import { SiteCalendarConfirmBanner } from './SiteCalendarConfirmBanner';
import { SiteTimezoneReadonlyCard } from './SiteTimezoneReadonlyCard';

describe('SiteTimezoneReadonlyCard', () => {
  it('renders immutable site timezone with zero editable inputs, Tokyo 01:00 and UTC previous-day 16:00', () => {
    const fixedDate = new Date(Date.UTC(2026, 2, 31, 12, 0, 0));
    const container = document.createElement('div');
    container.innerHTML = renderToStaticMarkup(
      <SiteTimezoneReadonlyCard
        businessTimezone="Asia/Shanghai"
        calendarSource="install"
        confirmedAt="2026-03-31T15:00:00Z"
        viewerTimezone="Asia/Tokyo"
        referenceDate={fixedDate}
      />
    );

    const card = container.querySelector('[data-testid="site-timezone-readonly-card"]');
    expect(card).toBeTruthy();
    expect(card?.textContent).toContain('Asia/Shanghai');

    const conversion = container.querySelector('[data-testid="site-timezone-viewer-conversion"]');
    expect(conversion?.textContent).toContain('01:00');
    expect(conversion?.textContent).toContain('Asia/Tokyo');

    // 严禁包含任何表单输入或选择控件，确保绝不会随全局配额设置表单提交。
    expect(container.querySelectorAll('input, select, textarea')).toHaveLength(0);

    // 验证跨日偏移展示（Asia/Shanghai -> UTC 应显式注明前一日 16:00）。
    const utcContainer = document.createElement('div');
    utcContainer.innerHTML = renderToStaticMarkup(
      <SiteTimezoneReadonlyCard
        businessTimezone="Asia/Shanghai"
        viewerTimezone="UTC"
        referenceDate={fixedDate}
      />
    );
    expect(utcContainer.querySelector('[data-testid="site-timezone-viewer-conversion"]')?.textContent).toContain('前一日 16:00');
  });

  it('converts Asia/Shanghai midnight to 01:00 in Asia/Tokyo and 16:00 in UTC', () => {
    const fixedDate = new Date(Date.UTC(2026, 2, 31, 12, 0, 0));
    expect(formatSiteMidnightInViewerTimezone('Asia/Shanghai', 'Asia/Tokyo', fixedDate)).toBe('01:00');
    expect(formatSiteMidnightInViewerTimezone('Asia/Shanghai', 'UTC', fixedDate)).toBe('16:00');
  });
});

describe('SiteCalendarConfirmBanner', () => {
  let container: HTMLDivElement;
  let root: Root;
  let queryClient: QueryClient;

  const baseUser: User = {
    id: 1,
    email: 'root@example.test',
    nickname: 'Root',
    role: 'admin',
    is_root: true,
    enabled: true,
    email_verified: true,
    daily_limit: 0,
    total_limit: 0,
    used_today: 0,
    total_used: 0,
    public_mailbox_today: 0,
    public_mailbox_created: 0,
    private_mailbox_created: 0,
    created_at: '2026-01-01T00:00:00Z',
  };

  beforeEach(() => {
    vi.stubGlobal('IS_REACT_ACT_ENVIRONMENT', true);
    container = document.createElement('div');
    document.body.appendChild(container);
    root = createRoot(container);
    queryClient = new QueryClient({
      defaultOptions: { queries: { retry: false }, mutations: { retry: false } },
    });
  });

  afterEach(() => {
    act(() => {
      root.unmount();
    });
    container.remove();
    queryClient.clear();
    vi.unstubAllGlobals();
    vi.restoreAllMocks();
  });

  it('hides confirmation submit controls for non-root users and shows owner-only guidance', async () => {
    await act(async () => {
      root.render(
        <QueryClientProvider client={queryClient}>
          <SiteCalendarConfirmBanner
            user={{ ...baseUser, is_root: false, role: 'user' }}
            suggestedTimezone="Asia/Shanghai"
            onConfirmed={() => {}}
          />
        </QueryClientProvider>
      );
    });
    const banner = container.querySelector('[data-site-calendar-unconfirmed="true"]');
    expect(banner).toBeTruthy();
    expect(container.querySelector('select')).toBeNull();
    expect(container.querySelector('button[type="submit"]')).toBeNull();
  });

  it('never pre-selects browser timezone when host suggestedTimezone is empty and disables submit until explicit choice', async () => {
    await act(async () => {
      root.render(
        <QueryClientProvider client={queryClient}>
          <SiteCalendarConfirmBanner
            user={baseUser}
            suggestedTimezone=""
            onConfirmed={() => {}}
          />
        </QueryClientProvider>
      );
    });

    const select = container.querySelector('#site-calendar-confirm-select') as HTMLSelectElement | null;
    const submitBtn = container.querySelector('button[type="submit"]') as HTMLButtonElement | null;
    expect(select?.value).toBe('');
    expect(submitBtn?.disabled).toBe(true);
  });

  it('renders read-only protection banner with zero form controls when calendarStatus is invalid', async () => {
    await act(async () => {
      root.render(
        <QueryClientProvider client={queryClient}>
          <SiteCalendarConfirmBanner
            user={baseUser}
            calendarStatus="invalid"
            suggestedTimezone="Asia/Shanghai"
            onConfirmed={() => {}}
          />
        </QueryClientProvider>
      );
    });

    expect(container.querySelector('[data-site-calendar-invalid="true"]')).toBeTruthy();
    expect(container.querySelector('form')).toBeNull();
    expect(container.querySelector('select')).toBeNull();
    expect(container.querySelector('button[type="submit"]')).toBeNull();
  });

  it('lets site root submit POST /api/admin/site-calendar/confirm and invalidates all cached queries to recover 503 state', async () => {
    const calls: Array<{ url: string; body: Record<string, unknown> }> = [];
    vi.stubGlobal(
      'fetch',
      vi.fn(async (input: RequestInfo | URL, init?: RequestInit) => {
        const body = init?.body ? (JSON.parse(String(init.body)) as Record<string, unknown>) : {};
        calls.push({ url: String(input), body });
        return new Response(
          JSON.stringify({
            success: true,
            data: {
              calendar_status: 'confirmed',
              business_timezone: body.business_timezone,
              source: 'upgrade_confirm',
              confirmed_at: '2026-04-01T00:00:00Z',
            },
            error: null,
          }),
          { status: 200, headers: { 'Content-Type': 'application/json' } }
        );
      })
    );
    const invalidateSpy = vi.spyOn(queryClient, 'invalidateQueries');
    const onConfirmed = vi.fn();

    await act(async () => {
      root.render(
        <QueryClientProvider client={queryClient}>
          <SiteCalendarConfirmBanner
            user={baseUser}
            suggestedTimezone="Asia/Shanghai"
            onConfirmed={onConfirmed}
          />
        </QueryClientProvider>
      );
    });

    const form = container.querySelector('form') as HTMLFormElement | null;
    expect(form).toBeTruthy();
    await act(async () => {
      form!.dispatchEvent(new Event('submit', { bubbles: true, cancelable: true }));
      await Promise.resolve();
      await Promise.resolve();
      await new Promise((resolve) => setTimeout(resolve, 0));
    });

    expect(calls).toHaveLength(1);
    expect(calls[0].url).toContain('/api/admin/site-calendar/confirm');
    expect(calls[0].body.business_timezone).toBe('Asia/Shanghai');
    expect(onConfirmed).toHaveBeenCalledTimes(1);
    // 确认成功后必须全量 invalidateQueries() 恢复之前因 503 处于报错态的所有业务查询。
    expect(invalidateSpy).toHaveBeenCalledWith();
  });
});
