import { QueryClient, QueryClientProvider } from '@tanstack/react-query';
import { act } from 'react';
import { createRoot, type Root } from 'react-dom/client';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { NotificationBell } from '../components/layout/NotificationBell';
import { useDirtyNavigationGuard } from '../hooks/useDirtyNavigationGuard';
import { useAppStore } from '../store';
import zhCN from '../locales/zh-CN';
import { FeedbackPage, feedbackErrorMessage } from './FeedbackPage';

describe('feedbackErrorMessage', () => {
  it('maps English API contract errors to Chinese copy', () => {
    expect(feedbackErrorMessage(new Error('subject is required'), zhCN)).toBe(zhCN.feedback.subjectRequired);
    expect(feedbackErrorMessage(new Error('body is required'), zhCN)).toBe(zhCN.feedback.bodyRequired);
    expect(feedbackErrorMessage(new Error('subject too long'), zhCN)).toBe(zhCN.feedback.subjectTooLong);
    expect(feedbackErrorMessage(new Error('body too long'), zhCN)).toBe(zhCN.feedback.bodyTooLong);
  });

  it('falls back to submitFailed when the error has no message', () => {
    expect(feedbackErrorMessage(new Error(''), zhCN)).toBe(zhCN.feedback.submitFailed);
    expect(feedbackErrorMessage({}, zhCN)).toBe(zhCN.feedback.submitFailed);
  });

  it('keeps unknown messages intact', () => {
    expect(feedbackErrorMessage(new Error('rate limited'), zhCN)).toBe('rate limited');
  });
});

vi.mock('../lib/sse', () => ({ sseStream: () => [] }));

function GuardedBell() {
  useDirtyNavigationGuard(true, '放弃草稿？');
  return <NotificationBell />;
}

describe('feedback navigation', () => {
  let client: QueryClient;
  let root: Root;
  let container: HTMLElement;
  const requests: string[] = [];
  const tickets = Array.from({ length: 51 }, (_, index) => ({
    id: 51 - index, subject: '相同标题', status: index === 50 ? 'closed' : 'open',
    last_author_role: 'admin', created_at: '2026-01-01T00:00:00Z'
  }));

  beforeEach(() => {
    requests.length = 0;
    vi.stubGlobal('IS_REACT_ACT_ENVIRONMENT', true);
    vi.stubGlobal('fetch', async (url: string) => {
      requests.push(String(url));
      const { pathname, searchParams } = new URL(url, window.location.origin);
      if (pathname === '/api/notifications') return Response.json({ success: true, data: [] });
      const status = searchParams.get('status');
      const page = Number(searchParams.get('page') || 1);
      const size = Number(searchParams.get('per_page') || 50);
      const list = tickets.filter(ticket => !status || ticket.status === status);
      const data = pathname === '/api/feedback/tickets'
        ? { items: list.slice((page - 1) * size, page * size), page, per_page: size, total: list.length, total_pages: Math.ceil(list.length / size) }
        : tickets.find(ticket => pathname === '/api/feedback/tickets/' + ticket.id) ?? {};
      return Response.json({ success: true, data });
    });
    window.history.replaceState(null, '', '/#/feedback');
    useAppStore.setState({ ...useAppStore.getInitialState(), page: 'feedback', language: 'zh-CN' });
    container = document.createElement('div');
    document.body.appendChild(container);
    root = createRoot(container);
    client = new QueryClient({ defaultOptions: { queries: { staleTime: Infinity, retry: false } } });
  });

  afterEach(() => {
    act(() => root.unmount());
    container.remove();
    client.clear();
    window.history.replaceState(null, '', '/');
    vi.restoreAllMocks();
    vi.unstubAllGlobals();
  });

  async function waitForText(selector: string, expected: string) {
    const deadline = Date.now() + 2000;
    while (Date.now() < deadline) {
      await act(async () => { await new Promise(resolve => setTimeout(resolve, 5)); });
      if (container.querySelector(selector)?.textContent?.includes(expected)) return;
    }
    expect(container.querySelector(selector)?.textContent).toContain(expected);
  }

  async function render(element: React.ReactNode) {
    await act(async () => root.render(<QueryClientProvider client={client}>{element}</QueryClientProvider>));
  }

  async function click(selector: string) {
    const button = container.querySelector<HTMLButtonElement>(selector);
    expect(button, selector).not.toBeNull();
    await act(async () => button!.click());
  }

  it('opens the 51st ticket by id and filters the full result on the server', async () => {
    await render(<FeedbackPage />);
    await waitForText('.pagination-total-value', '51');
    await click('button.pagination-btn:last-child');
    await waitForText('.feedback-ticket-btn small', '工单 #1 ');
    await click('.feedback-ticket-btn');
    expect(requests).toContain('/api/feedback/tickets/1');
    await click('.feedback-mobile-back');
    await click('.console-toolbar-select button[role="combobox"]');
    const closedOption = document.querySelector<HTMLButtonElement>('[role="listbox"] [role="option"]:last-of-type');
    expect(closedOption).not.toBeNull();
    await act(async () => closedOption!.click());
    await waitForText('.pagination-total-value', '1');
    expect(container.querySelector('.pagination-total-value')?.textContent).toBe('1');
    expect(requests.some(path => path.includes('page=1&') && path.includes('status=closed'))).toBe(true);
    expect(container.querySelector('.feedback-ticket-btn small')?.textContent).toContain('工单 #1 ');
  });

  it.each([
    ['FEEDBACK_REPLY', 7, 'feedback', '/app/feedback'],
    ['FEEDBACK_CLOSED', 7, 'feedback', '/app/feedback'],
    ['FEEDBACK_NEW', undefined, 'admin-feedback', '/admin/feedback'],
    ['FEEDBACK_REPLY', undefined, 'admin-feedback', '/admin/feedback'],
  ] as const)('takes %s for recipient %s to the list without guessing by subject', async (type, userId, target, expectedPath) => {
    window.history.replaceState(null, '', '/#/admin-dns');
    useAppStore.setState({ page: 'admin-dns' });
    const confirm = vi.spyOn(window, 'confirm').mockReturnValueOnce(false).mockReturnValueOnce(true);
    client.setQueryData(['notifications'], [{ id: 17, type, user_id: userId, message: '相同标题', read: false, created_at: tickets[0].created_at }]);
    client.setQueryData(['announcements'], []);
    client.setQueryData(['announcements-unread-count'], { unread: 0 });
    client.setQueryData(['notifications-unread-count'], { unread: 1 });
    await render(<GuardedBell />);
    await click('.notification-trigger');
    await click('button.notification-item');
    expect(useAppStore.getState().page).toBe('admin-dns');
    expect(requests).toHaveLength(0);
    await click('button.notification-item');
    expect(confirm).toHaveBeenCalledTimes(2);
    expect(useAppStore.getState().page).toBe(target);
    expect(window.location.pathname).toBe(expectedPath);
    expect(window.location.hash).toBe('');
    expect(requests).toContain('/api/notifications/17/read');
    expect(requests.some(url => url.includes('/tickets/'))).toBe(false);
  });
});
