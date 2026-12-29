import { QueryClient, QueryClientProvider } from '@tanstack/react-query';
import { act, useEffect } from 'react';
import { createRoot, type Root } from 'react-dom/client';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type { User } from '../../api';
import { queryKeys } from '../../lib/queryKeys';
import { useAppStore, type Page } from '../../store';
import { Console } from './Console';
import { readFileSync } from 'node:fs';

const cleanup = vi.fn();
let pending: Promise<void> | undefined;
let reduced = false;
vi.mock('framer-motion', async (importOriginal) => ({
  ...await importOriginal<typeof import('framer-motion')>(), useReducedMotion: () => reduced
}));
vi.mock('./Sidebar', () => ({ Sidebar: () => null }));
vi.mock('./Topbar', () => ({ Topbar: () => null }));
vi.mock('./AutomationGuide', () => ({ AutomationGuide: () => null }));
vi.mock('../../pages/Dashboard', () => ({
  Dashboard() {
    useEffect(() => () => { cleanup(); }, []);
    return <button id="dashboard">Dashboard</button>;
  }
}));
vi.mock('../../pages/InboxPage', () => ({
  InboxPage() {
    if (pending) throw pending;
    return <button id="inbox" data-onboarding-target="create-mailbox">Create</button>;
  }
}));
vi.mock('../../pages/AdvancedMailboxesPage', () => ({ AdvancedMailboxesPage: () => <button id="advanced" /> }));
vi.mock('../../pages/BillingPage', () => ({ BillingPage: () => <button id="billing" /> }));
vi.mock('../../pages/UsersPage', () => ({ UsersPage: () => <div className="admin-table-page"><button id="users" /></div> }));

const user: User = {
  id: 12, role: 'user', nickname: 'reader', email: 'reader@example.test', enabled: true,
  daily_limit: 0, total_limit: 0, used_today: 0, total_used: 0, public_mailbox_created: 0,
  public_mailbox_today: 0, private_mailbox_created: 0, created_at: '2026-01-01T00:00:00Z'
};

describe('Console page lifetime', () => {
  let root: Root;
  let container: HTMLElement;
  let client: QueryClient;
  let release: () => void;
  const workspace = () => container.querySelector<HTMLElement>('.app-inset-content')!;
  const pages = () => workspace().querySelectorAll('.page-transition-wrapper');

  beforeEach(() => {
    (globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;
    container = document.createElement('div');
    document.body.append(container);
    root = createRoot(container);
    client = new QueryClient();
    client.setQueryData(queryKeys.mailPlanes, { domain_enabled: true });
    client.setQueryData([...queryKeys.userOnboarding, user.id], { enabled: true, required: true });
    cleanup.mockClear();
    reduced = false;
    pending = new Promise<void>((resolve) => { release = () => { pending = undefined; resolve(); }; });
  });

  afterEach(() => {
    act(() => root.unmount());
    release();
    client.clear();
    container.remove();
  });

  async function render(page: Page, role = user.role) {
    useAppStore.setState({ page, language: 'zh-CN' });
    await act(async () => {
      root.render(<QueryClientProvider client={client}><Console user={{ ...user, role, is_root: role === 'admin' }} /></QueryClientProvider>);
    });
    await act(() => vi.dynamicImportSettled());
  }

  it('unmounts the previous page and subscription while the first guided inbox is suspended', async () => {
    await render('dashboard');
    const old = container.querySelector<HTMLElement>('#dashboard')!;
    old.focus();
    workspace().scrollTop = 580;
    await act(async () => container.querySelector<HTMLButtonElement>('.onboarding-guide .btn-primary')!.click());
    expect(useAppStore.getState().page).toBe('inbox');
    expect(old.isConnected).toBe(false);
    expect(cleanup).toHaveBeenCalledTimes(1);
    expect(document.activeElement).not.toBe(old);
    expect(workspace().scrollTop).toBe(0);
    expect(pages()).toHaveLength(1);
    expect(workspace().querySelector('button')).toBeNull();
    await act(async () => release());
    await act(() => vi.dynamicImportSettled());
    expect(pages()).toHaveLength(1);
    expect(workspace().querySelector('button')?.id).toBe('inbox');
  });

  it('ignores a late inbox after navigating away and preserves focus and scroll on same-page changes', async () => {
    await render('advanced-mailboxes');
    const old = workspace().querySelector('#advanced')!;
    await act(async () => useAppStore.setState({ page: 'inbox' }));
    await act(async () => useAppStore.setState({ page: 'advanced-mailboxes' }));
    await act(async () => release());
    expect(old.isConnected).toBe(false);
    expect(pages()).toHaveLength(1);
    const current = workspace().querySelector<HTMLButtonElement>('#advanced')!;
    current.focus();
    workspace().scrollTop = 180;
    await act(async () => useAppStore.setState({ language: 'en-US', email: 'next@example.test' }));
    expect(workspace().scrollTop).toBe(180);
    expect(document.activeElement).toBe(current);
    await act(async () => useAppStore.setState({ page: 'inbox' }));
    expect(workspace().scrollTop).toBe(0);
    expect(pages()).toHaveLength(1);
    expect(workspace().querySelector('button')?.id).toBe('inbox');
  });

  it('renders flat billing without hub header and unmounts admin hub header immediately when leaving to flat pages', async () => {
    await render('billing', 'admin');
    expect(workspace().querySelector('#billing')).not.toBeNull();
    // T04.1：个人工作台 W10/W11/W12 平铺展示，绝不渲染冗余 ConsoleHubHeader
    expect(container.querySelector('.console-hub-header')).toBeNull();
    await render('users', 'admin');
    expect(container.querySelectorAll('.console-hub-header')).toHaveLength(1);
    expect(container.querySelector('.console-hub-header h1')?.textContent).toBe('用户管理');
    await render('billing', 'admin');
    expect(container.querySelector('.console-hub-header')).toBeNull();
    await render('dashboard', 'admin');
    expect(container.querySelector('.console-hub-header')).toBeNull();
    expect(container.querySelectorAll('.app-inset')).toHaveLength(1);
  });

  it('constrains the table grid inside the real transition wrapper and keeps the hub header mounted', async () => {
    const style = document.createElement('style');
    style.textContent = readFileSync('src/styles/console-hub.css', 'utf8');
    document.head.append(style);
    try {
      await render('users', 'admin');
      const table = workspace().querySelector('.admin-table-page')!;
      expect(getComputedStyle(table).gridTemplateColumns).toMatch(/minmax\(0,\s*1fr\)/);
      const header = container.querySelector('.console-hub-header')!;
      await act(async () => container.querySelector<HTMLButtonElement>('#console-hub-tab-admin-quota-alerts')!.click());
      expect(table.isConnected).toBe(false);
      expect(header.isConnected).toBe(true);
      expect(workspace().querySelector('[role="tabpanel"]')?.getAttribute('aria-labelledby')).toBe('console-hub-tab-admin-quota-alerts');
    } finally {
      style.remove();
    }
  });

  it.each(['user', 'admin'] as const)('uses the permitted page on direct entry with reduced motion (%s)', async (role) => {
    reduced = true;
    release();
    await render('users', role);
    expect(pages()).toHaveLength(1);
    expect(workspace().querySelector('button')?.id).toBe(role === 'admin' ? 'users' : 'dashboard');
    expect(container.querySelector('.console-hub-header h1')?.textContent).toBe(
      role === 'admin' ? '用户管理' : undefined
    );
    expect(useAppStore.getState().page).toBe(role === 'admin' ? 'users' : 'dashboard');
    expect(workspace().querySelector<HTMLElement>('.page-transition-wrapper')?.style.opacity).not.toBe('0');
  });

  it('matches tabpanel aria-labelledby to the exact rendered hub tab id on /admin/billing/transactions for both Root and plans+transactions admins', async () => {
    release();
    useAppStore.setState({ page: 'admin-orders', language: 'zh-CN' });

    const rootUser: User = { ...user, role: 'admin', is_root: true };
    await act(async () => {
      root.render(
        <QueryClientProvider client={client}>
          <Console
            user={rootUser}
            activeRoutePath="/admin/billing/transactions"
            activeRoutePage="admin-orders"
            overrideContent={<div id="tx-view">Transactions</div>}
          />
        </QueryClientProvider>
      );
    });

    const rootSelectedTab = container.querySelector<HTMLButtonElement>('[role="tab"][aria-selected="true"]')!;
    const rootPanel = workspace().querySelector<HTMLElement>('[role="tabpanel"]')!;
    expect(rootSelectedTab).not.toBeNull();
    expect(rootSelectedTab.id).toBe('console-hub-tab-admin-billing-transactions');
    expect(rootPanel.getAttribute('aria-labelledby')).toBe(rootSelectedTab.id);

    // 仅持 plans + transactions 权限（无 orders 权限）：orders 页签根本不存在，tabpanel aria-labelledby 仍精确指向 transactions 页签 ID
    const delegatedUser: User = {
      ...user,
      role: 'admin',
      is_root: false,
      admin_permissions: ['plans', 'transactions'],
    };
    await act(async () => {
      root.render(
        <QueryClientProvider client={client}>
          <Console
            user={delegatedUser}
            activeRoutePath="/admin/billing/transactions"
            activeRoutePage="admin-orders"
            overrideContent={<div id="tx-view">Transactions</div>}
          />
        </QueryClientProvider>
      );
    });

    const delegatedSelectedTab = container.querySelector<HTMLButtonElement>('[role="tab"][aria-selected="true"]')!;
    const delegatedPanel = workspace().querySelector<HTMLElement>('[role="tabpanel"]')!;
    expect(container.querySelector('#console-hub-tab-admin-orders')).toBeNull();
    expect(delegatedSelectedTab).not.toBeNull();
    expect(delegatedSelectedTab.id).toBe('console-hub-tab-admin-billing-transactions');
    expect(delegatedPanel.getAttribute('aria-labelledby')).toBe(delegatedSelectedTab.id);
    expect(document.getElementById(delegatedPanel.getAttribute('aria-labelledby')!)).toBe(delegatedSelectedTab);
  });
});
