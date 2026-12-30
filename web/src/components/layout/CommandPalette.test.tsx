import { QueryClient, QueryClientProvider } from '@tanstack/react-query';
import { act } from 'react';
import { createRoot, type Root } from 'react-dom/client';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type { User } from '../../api';
import { useDirtyNavigationGuard } from '../../hooks/useDirtyNavigationGuard';
import { queryKeys } from '../../lib/queryKeys';
import { useAppStore } from '../../store';
import { CommandPalette } from './CommandPalette';

vi.mock('framer-motion', async (importOriginal) => ({
  ...(await importOriginal<typeof import('framer-motion')>()),
  useReducedMotion: () => true
}));

const regularUser: User = {
  id: 7,
  role: 'user',
  nickname: 'tester',
  email: 'tester@example.test',
  enabled: true,
  daily_limit: 100,
  total_limit: 1000,
  used_today: 0,
  total_used: 0,
  public_mailbox_created: 0,
  public_mailbox_today: 0,
  private_mailbox_created: 0,
  created_at: '2026-01-01T00:00:00Z'
};

const adminUser: User = {
  ...regularUser,
  id: 1,
  role: 'admin', is_root: true,
  nickname: 'admin'
};

function setInputValue(input: HTMLInputElement, value: string) {
  const descriptor = Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, 'value');
  descriptor?.set?.call(input, value);
  input.dispatchEvent(new Event('input', { bubbles: true }));
}

describe('CommandPalette', () => {
  let root: Root;
  let container: HTMLElement;
  let client: QueryClient;

  beforeEach(() => {
    (globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;
    container = document.createElement('div');
    document.body.append(container);
    root = createRoot(container);
    client = new QueryClient();
    client.setQueryData(queryKeys.mailPlanes, {
      domain_enabled: true,
      advanced_enabled: true
    });
    useAppStore.setState({
      page: 'dashboard',
      language: 'zh-CN',
      theme: 'light',
      sidebarCollapsed: false
    });
  });

  afterEach(() => {
    act(() => root.unmount());
    client.clear();
    container.remove();
  });

  async function renderPalette(props: {
    open: boolean;
    user?: User;
    onClose?: () => void;
    onOpenShortcuts?: () => void;
  }) {
    const onClose = props.onClose ?? vi.fn();
    const onOpenShortcuts = props.onOpenShortcuts ?? vi.fn();
    await act(async () => {
      root.render(
        <QueryClientProvider client={client}>
          <CommandPalette
            open={props.open}
            user={props.user ?? regularUser}
            onClose={onClose}
            onOpenShortcuts={onOpenShortcuts}
          />
        </QueryClientProvider>
      );
    });
    return { onClose, onOpenShortcuts };
  }

  it('renders dialog with role-scoped navigation groups and quick actions when open', async () => {
    await renderPalette({ open: true, user: regularUser });

    const dialog = document.body.querySelector<HTMLElement>('[role="dialog"]');
    expect(dialog).not.toBeNull();
    expect(dialog?.getAttribute('aria-modal')).toBe('true');

    const options = Array.from(document.body.querySelectorAll<HTMLButtonElement>('[role="option"]'));
    expect(options.length).toBeGreaterThan(8);
    expect(options.some((el) => el.id === 'cmdk-item-page:api-keys')).toBe(true);
    expect(options.some((el) => el.id === 'cmdk-item-action:theme-dark')).toBe(true);
    expect(options.some((el) => el.id === 'cmdk-item-page:users')).toBe(false);

    await renderPalette({ open: true, user: adminUser });
    const adminOptions = Array.from(document.body.querySelectorAll<HTMLButtonElement>('[role="option"]'));
    expect(adminOptions.some((el) => el.id === 'cmdk-item-page:users')).toBe(true);
    const pages = (items: HTMLButtonElement[]) => items.filter((el) => el.id.startsWith('cmdk-item-page:'));
    expect(pages(options)).toHaveLength(15);
    expect(options.some((el) => el.id === 'cmdk-item-path:/app/tasks')).toBe(true);
    expect(options.some((el) => el.id === 'cmdk-item-path:/app/donations')).toBe(true);
    expect(options.some((el) => el.id === 'cmdk-item-path:/app/account')).toBe(true);
    expect(options.some((el) => el.id === 'cmdk-item-path:/admin/tasks')).toBe(false);
    expect(pages(adminOptions)).toHaveLength(34);
    expect(adminOptions.some((el) => el.id === 'cmdk-item-path:/app/tasks')).toBe(true);
    expect(adminOptions.some((el) => el.id === 'cmdk-item-path:/admin/tasks')).toBe(true);
    expect(document.getElementById('cmdk-item-page:batch-review')?.textContent).toContain('批量核对');
    expect(pages(options).some((el) => el.id.endsWith(':dns-providers'))).toBe(false);
  });

  it('finds localized hub and old page names across modes, then opens the exact leaf', async () => {
    const { onClose } = await renderPalette({ open: true, user: adminUser });
    const input = document.body.querySelector<HTMLInputElement>('.cmdk-input')!;
    await act(async () => setInputValue(input, 'Domains & DNS'));
    expect(document.body.querySelectorAll('[role="option"]')).toHaveLength(5);
    await act(async () => setInputValue(input, 'DNS 管理'));
    const target = document.getElementById('cmdk-item-page:dns-providers')!;
    expect(target.textContent).toContain('域名与 DNS');
    expect(target.textContent).toContain('DNS 服务商');
    await act(async () => setInputValue(input, 'DNS Providers'));
    await act(async () => {
      input.dispatchEvent(new KeyboardEvent('keydown', { key: 'Enter', bubbles: true }));
    });
    expect(window.location.pathname).toBe('/admin/dns-providers');
    expect(window.location.hash).toBe('');
    expect(useAppStore.getState().lastAdminPage).toBe('dns-providers');
    expect(onClose).toHaveBeenCalledTimes(1);
  });

  it('filters by page id, Chinese label, and English label and shows empty state', async () => {
    await renderPalette({ open: true });
    const input = document.body.querySelector<HTMLInputElement>('.cmdk-input')!;

    await act(async () => setInputValue(input, 'api-keys'));
    let options = Array.from(document.body.querySelectorAll<HTMLButtonElement>('[role="option"]'));
    expect(options.map((el) => el.id)).toEqual(['cmdk-item-page:api-keys']);

    await act(async () => setInputValue(input, '仪表盘'));
    options = Array.from(document.body.querySelectorAll<HTMLButtonElement>('[role="option"]'));
    expect(options.some((el) => el.id === 'cmdk-item-page:dashboard')).toBe(true);

    await act(async () => setInputValue(input, 'nonexistent-xyz-command'));
    expect(document.body.querySelectorAll('[role="option"]')).toHaveLength(0);
    expect(document.body.querySelector('.cmdk-empty')?.textContent).toContain('未找到');
  });

  it('supports arrow navigation and Enter to jump to selected page', async () => {
    const { onClose } = await renderPalette({ open: true });
    const input = document.body.querySelector<HTMLInputElement>('.cmdk-input')!;

    await act(async () => setInputValue(input, 'api'));
    const options = Array.from(document.body.querySelectorAll<HTMLButtonElement>('[role="option"]'));
    expect(options.length).toBeGreaterThanOrEqual(2);
    expect(options[0].getAttribute('aria-selected')).toBe('true');

    await act(async () => {
      input.dispatchEvent(new KeyboardEvent('keydown', { key: 'ArrowDown', bubbles: true }));
    });
    expect(options[0].getAttribute('aria-selected')).toBe('false');
    expect(options[1].getAttribute('aria-selected')).toBe('true');

    await act(async () => {
      input.dispatchEvent(new KeyboardEvent('keydown', { key: 'ArrowUp', bubbles: true }));
    });
    expect(options[0].getAttribute('aria-selected')).toBe('true');

    const expectedPage = options[0].id.replace('cmdk-item-page:', '');
    await act(async () => {
      input.dispatchEvent(new KeyboardEvent('keydown', { key: 'Enter', bubbles: true }));
    });
    expect(useAppStore.getState().page).toBe(expectedPage);
    expect(onClose).toHaveBeenCalledTimes(1);
  });

  it('closes on Escape and backdrop click', async () => {
    const { onClose } = await renderPalette({ open: true });

    await act(async () => {
      window.dispatchEvent(new KeyboardEvent('keydown', { key: 'Escape', bubbles: true }));
    });
    expect(onClose).toHaveBeenCalledTimes(1);

    const backdrop = document.body.querySelector<HTMLElement>('.cmdk-backdrop')!;
    await act(async () => {
      backdrop.dispatchEvent(new MouseEvent('mousedown', { bubbles: true }));
    });
    expect(onClose).toHaveBeenCalledTimes(2);
  });

  it('T02-H3: navigates from D01 detail route back to canonical list on selecting matching page item and stays open when dirty guard blocks', async () => {
    window.history.replaceState(null, '', '/app/batch-review/new');
    useAppStore.setState({ page: 'batch-review', language: 'zh-CN' });
    const confirm = vi.spyOn(window, 'confirm').mockReturnValueOnce(false).mockReturnValueOnce(true);
    const onClose = vi.fn();

    function GuardedPalette() {
      useDirtyNavigationGuard(true, 'Discard draft?');
      return (
        <CommandPalette
          open
          user={regularUser}
          onClose={onClose}
          onOpenShortcuts={vi.fn()}
        />
      );
    }

    await act(async () => {
      root.render(
        <QueryClientProvider client={client}>
          <GuardedPalette />
        </QueryClientProvider>
      );
    });

    const target = document.getElementById('cmdk-item-page:batch-review')!;
    expect(target).not.toBeNull();

    // 首次点击被草稿守卫拦截：URL 保持 /app/batch-review/new，面板不关闭
    await act(async () => {
      target.click();
    });
    expect(confirm).toHaveBeenCalledTimes(1);
    expect(window.location.pathname).toBe('/app/batch-review/new');
    expect(onClose).not.toHaveBeenCalled();

    // 二次点击确认离开：返回主列表 /app/batch-review 并关闭命令面板
    await act(async () => {
      target.click();
    });
    expect(confirm).toHaveBeenCalledTimes(2);
    expect(window.location.pathname).toBe('/app/batch-review');
    expect(onClose).toHaveBeenCalledTimes(1);
  });

  it('T10: exposes delivered /admin/billing/transactions for transactions admin and reflects live permission updates', async () => {
    const txOnly: User = {
      ...regularUser,
      id: 88,
      role: 'admin',
      is_root: false,
      admin_permissions: ['transactions'],
    };
    const { onClose } = await renderPalette({ open: true, user: txOnly });

    const txEntry = document.getElementById('cmdk-item-path:/admin/billing/transactions')!;
    expect(txEntry).not.toBeNull();
    expect(txEntry.textContent).toContain('资金流水');
    expect(txEntry.textContent).toContain('商业与计费');
    expect(document.getElementById('cmdk-item-page:admin-orders')).toBeNull();

    await act(async () => {
      txEntry.click();
    });
    expect(window.location.pathname).toBe('/admin/billing/transactions');
    expect(onClose).toHaveBeenCalledTimes(1);

    // 同会话增授 announcements 后，已交付的资金流水与公告通知同时可检索，且不越权露出订单管理
    await renderPalette({
      open: true,
      user: { ...txOnly, admin_permissions: ['transactions', 'announcements'] },
    });
    expect(document.getElementById('cmdk-item-page:announcements')?.textContent).toContain('用户沟通');
    expect(document.getElementById('cmdk-item-path:/admin/billing/transactions')?.textContent).toContain('资金流水');
    expect(document.getElementById('cmdk-item-page:admin-orders')).toBeNull();

    // 撤回 transactions 仅留 announcements 后，资金流水条目立即移除
    await renderPalette({
      open: true,
      user: { ...txOnly, admin_permissions: ['announcements'] },
    });
    expect(document.getElementById('cmdk-item-page:announcements')?.textContent).toContain('用户沟通');
    expect(document.getElementById('cmdk-item-path:/admin/billing/transactions')).toBeNull();
  });
});
