import { QueryClient, QueryClientProvider } from '@tanstack/react-query';
import { act, useEffect } from 'react';
import { createRoot, type Root } from 'react-dom/client';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type { User } from '../../api';
import { queryKeys } from '../../lib/queryKeys';
import { useAppStore, type Page } from '../../store';
import { Console } from './Console';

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
vi.mock('../../pages/UsersPage', () => ({ UsersPage: () => <button id="users" /> }));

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
      root.render(<QueryClientProvider client={client}><Console user={{ ...user, role }} /></QueryClientProvider>);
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

  it.each(['user', 'admin'] as const)('uses the permitted page on direct entry with reduced motion (%s)', async (role) => {
    reduced = true;
    release();
    await render('users', role);
    expect(pages()).toHaveLength(1);
    expect(workspace().querySelector('button')?.id).toBe(role === 'admin' ? 'users' : 'inbox');
    expect(workspace().querySelector<HTMLElement>('.page-transition-wrapper')?.style.opacity).not.toBe('0');
  });
});
