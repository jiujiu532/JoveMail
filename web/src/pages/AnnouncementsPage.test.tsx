import { QueryClient, QueryClientProvider } from '@tanstack/react-query';
import { act } from 'react';
import { createRoot, type Root } from 'react-dom/client';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import zhCN from '../locales/zh-CN';
import enUS from '../locales/en-US';
import { useAppStore } from '../store';
import { AnnouncementsPage, announcementErrorMessage } from './AnnouncementsPage';

const mockFeedback = vi.hoisted(() => ({
  notifySuccess: vi.fn(),
  runDeleteRowsEffect: vi.fn<(rowKeys: ReadonlyArray<string | number>, options?: Record<string, unknown>) => Promise<void>>()
}));

vi.mock('../lib/feedback', () => mockFeedback);
vi.mock('sonner', () => ({ toast: { success: vi.fn(), error: vi.fn(), warning: vi.fn() } }));

describe('announcementErrorMessage', () => {
  it('maps English API contract errors to Chinese copy', () => {
    expect(announcementErrorMessage('title is required', zhCN)).toBe(zhCN.announcements.titleRequired);
    expect(announcementErrorMessage('Title is required', zhCN)).toBe(zhCN.announcements.titleRequired);
    expect(announcementErrorMessage('content is required', zhCN)).toBe(zhCN.announcements.contentRequired);
  });

  it('maps the same English contract to English copy', () => {
    expect(announcementErrorMessage('title is required', enUS)).toBe(enUS.announcements.titleRequired);
    expect(announcementErrorMessage('content is required', enUS)).toBe(enUS.announcements.contentRequired);
  });

  it('falls back to createError when the message is empty', () => {
    expect(announcementErrorMessage('', zhCN)).toBe(zhCN.announcements.createError);
  });

  it('keeps unknown messages intact', () => {
    expect(announcementErrorMessage('rate limited', zhCN)).toBe('rate limited');
  });
});

async function settle() {
  await act(async () => { await new Promise((resolve) => setTimeout(resolve, 0)); });
}

describe('AnnouncementsPage delete animation timing', () => {
  let client: QueryClient;
  let root: Root;
  let container: HTMLDivElement;

  beforeEach(() => {
    vi.stubGlobal('IS_REACT_ACT_ENVIRONMENT', true);
    useAppStore.setState({ language: 'zh-CN' });
    mockFeedback.notifySuccess.mockReset();
    mockFeedback.runDeleteRowsEffect.mockReset().mockResolvedValue(undefined);
    client = new QueryClient({ defaultOptions: { queries: { retry: false }, mutations: { retry: false } } });
    container = document.createElement('div');
    document.body.appendChild(container);
    root = createRoot(container);
  });

  afterEach(() => {
    act(() => root.unmount());
    container.remove();
    client.clear();
    vi.unstubAllGlobals();
  });

  it('dissolves only after server deletion succeeds and closes ConfirmModal before removing the row', async () => {
    const events: string[] = [];
    let releaseDissolve!: () => void;
    let items = [{ id: 11, title: '停机维护', content: '凌晨升级', created_at: '2026-12-24T00:00:00Z', reader_count: 3 }];

    mockFeedback.runDeleteRowsEffect.mockImplementation(async (rowKeys) => {
      events.push(`dissolve:${rowKeys.join(',')}`);
      // 消散期间行必须仍在 DOM 中，等待动效完成后才移除缓存与刷新列表
      expect(container.querySelector('tr[data-row-key="11"]')).not.toBeNull();
      await new Promise<void>((resolve) => { releaseDissolve = resolve; });
    });
    mockFeedback.notifySuccess.mockImplementation(() => {
      events.push('toast');
    });

    vi.stubGlobal('fetch', vi.fn(async (path: string, init?: RequestInit) => {
      if (path.startsWith('/api/admin/announcements?') && (!init?.method || init.method === 'GET')) {
        events.push('fetch-list');
        return Response.json({
          success: true,
          data: {
            items,
            page: 1,
            per_page: 50,
            total: items.length,
            total_pages: 1,
            summary: { total: items.length, read_records: items.reduce((s, a) => s + a.reader_count, 0) },
          },
        });
      }
      if (path === '/api/admin/announcements/11' && init?.method === 'DELETE') {
        events.push('delete-api');
        items = [];
        return Response.json({ success: true, data: {} });
      }
      throw new Error(`Unexpected request: ${path}`);
    }));

    await act(async () => root.render(
      <QueryClientProvider client={client}><AnnouncementsPage /></QueryClientProvider>
    ));
    await settle();

    const rowDeleteBtn = container.querySelector<HTMLButtonElement>('[data-announcement-id="11"] button')!;
    await act(async () => rowDeleteBtn.click());
    await settle();

    const confirmBtn = document.querySelector<HTMLButtonElement>('[role="alertdialog"] .btn-danger')!;
    expect(confirmBtn).not.toBeNull();

    // 确认删除：先调 API，再触发 runDeleteRowsEffect，此时行仍存在且尚未弹 toast
    await act(async () => confirmBtn.click());
    await settle();
    expect(events).toEqual(['fetch-list', 'delete-api', 'dissolve:11']);
    expect(mockFeedback.notifySuccess).not.toHaveBeenCalled();

    // 动效完成后才移除行、刷新列表并弹成功提示
    await act(async () => {
      releaseDissolve();
      await new Promise((resolve) => setTimeout(resolve, 0));
    });
    await settle();
    expect(container.querySelector('tr[data-row-key="11"]')).toBeNull();
    expect(events).toContain('toast');
    expect(events.indexOf('delete-api')).toBeLessThan(events.indexOf('dissolve:11'));
    expect(events.indexOf('dissolve:11')).toBeLessThan(events.indexOf('toast'));
  });

  it('does not dissolve when server deletion fails', async () => {
    vi.stubGlobal('fetch', vi.fn(async (path: string, init?: RequestInit) => {
      if (path.startsWith('/api/admin/announcements?') && (!init?.method || init.method === 'GET')) {
        return Response.json({
          success: true,
          data: {
            items: [{ id: 12, title: '失败用例', content: '不应消散', created_at: '2026-12-24T00:00:00Z', reader_count: 0 }],
            page: 1,
            per_page: 50,
            total: 1,
            total_pages: 1,
            summary: { total: 1, read_records: 0 },
          }
        });
      }
      if (path === '/api/admin/announcements/12' && init?.method === 'DELETE') {
        return Response.json({ success: false, error: 'server error' }, { status: 500 });
      }
      throw new Error(`Unexpected request: ${path}`);
    }));

    await act(async () => root.render(
      <QueryClientProvider client={client}><AnnouncementsPage /></QueryClientProvider>
    ));
    await settle();

    await act(async () => container.querySelector<HTMLButtonElement>('[data-announcement-id="12"] button')!.click());
    await settle();
    await act(async () => document.querySelector<HTMLButtonElement>('[role="alertdialog"] .btn-danger')!.click());
    await settle();

    expect(mockFeedback.runDeleteRowsEffect).not.toHaveBeenCalled();
    expect(container.querySelector('tr[data-row-key="12"]')).not.toBeNull();
  });
});
