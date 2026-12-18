import { QueryClient, QueryClientProvider } from '@tanstack/react-query';
import { act } from 'react';
import { createRoot, type Root } from 'react-dom/client';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { toast } from 'sonner';
import type { User, UserOnboardingStatus } from '../../api';
import { queryKeys } from '../../lib/queryKeys';
import zhCN from '../../locales/zh-CN';
import { OnboardingGuide } from './OnboardingGuide';
import { useAppStore } from '../../store';

const api = vi.fn();
const patch = vi.fn();

vi.mock('sonner', () => ({ toast: { error: vi.fn() } }));

vi.mock('../../api', async (importOriginal) => {
  const actual = await importOriginal<typeof import('../../api')>();
  return {
    ...actual,
    api: (...args: unknown[]) => api(...args),
    patchJSON: (...args: unknown[]) => patch(...args)
  };
});

const ADMIN: User = {
  id: 9,
  email: 'admin@example.test',
  nickname: 'admin',
  role: 'admin', is_root: true,
  enabled: true,
  daily_limit: 0,
  total_limit: 0,
  used_today: 0,
  total_used: 0,
  public_mailbox_created: 0,
  public_mailbox_today: 0,
  private_mailbox_created: 0,
  created_at: '2026-01-01T00:00:00Z'
};

const DONE: UserOnboardingStatus = {
  enabled: true,
  required: false,
  require_public_domain_for_quota: false,
  has_ready_public_domain: true,
  has_mailbox: true,
  has_api_key: true,
  can_complete: true,
  completed: true,
  skipped: false
};

const USER: User = { ...ADMIN, id: 12, role: 'user', email: 'reader@example.test' };
const READY: UserOnboardingStatus = {
  ...DONE, required: true, completed: false, has_api_key: false, next_step: 'advanced'
};
const NEW: UserOnboardingStatus = {
  ...READY, has_mailbox: false, can_complete: false, next_step: 'mailbox'
};

describe('OnboardingGuide', () => {
  let client: QueryClient;
  let container: HTMLDivElement;
  let root: Root;

  beforeEach(() => {
    (globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;
    localStorage.clear();
    client = new QueryClient({
      defaultOptions: { queries: { retry: false }, mutations: { retry: false } }
    });
    container = document.createElement('div');
    document.body.appendChild(container);
    root = createRoot(container);
    api.mockReset().mockResolvedValue(DONE);
    patch.mockReset().mockResolvedValue(DONE);
    vi.mocked(toast.error).mockClear();
    useAppStore.setState({ page: 'inbox', language: 'zh-CN' });
    client.setQueryData(queryKeys.mailPlanes, { domain_enabled: true, advanced_enabled: true });
    client.setQueryData([...queryKeys.userOnboarding, ADMIN.id], DONE);
    client.setQueryData([...queryKeys.userOnboarding, USER.id], DONE);
  });

  afterEach(() => {
    act(() => {
      root.unmount();
    });
    container.remove();
    client.clear();
  });

  async function flush() {
    await act(async () => { await new Promise((resolve) => setTimeout(resolve, 0)); });
  }

  async function renderGuide(user = ADMIN, replayKey = 0) {
    await act(async () => {
      root.render(
        <QueryClientProvider client={client}>
          <OnboardingGuide user={user} replayKey={replayKey} />
        </QueryClientProvider>
      );
    });
    await flush();
    await flush();
  }

  const progress = (status: UserOnboardingStatus) => client.setQueryData([...queryKeys.userOnboarding, USER.id], status);
  const primary = () => container.querySelector<HTMLButtonElement>('.btn-primary')!;
  const advanced = () => Array.from(container.querySelectorAll('button')).find((button) => button.textContent === zhCN.onboarding.nextAdvanced);
  async function click(button: HTMLButtonElement) {
    await act(async () => button.click());
    await flush();
  }

  it.each(['late', 'covered', 'visible', 'left', 'interacted'] as const)('locates a ready creation target once (%s)', async (scenario) => {
    progress(NEW);
    await renderGuide(USER);
    const inset = document.createElement('main');
    inset.className = 'app-inset-content';
    inset.getBoundingClientRect = () => new DOMRect(0, 64, 390, 700);
    container.append(inset);
    const target = document.createElement('button');
    target.dataset.onboardingTarget = 'create-mailbox';
    target.scrollIntoView = vi.fn();
    const top = scenario === 'visible' ? 200 : scenario === 'covered' ? 620 : 900;
    target.getBoundingClientRect = () => new DOMRect(20, top, 320, 40);
    container.querySelector<HTMLElement>('.onboarding-guide-panel')!.getBoundingClientRect = () => new DOMRect(12, 580, 366, 240);
    vi.useFakeTimers();
    try {
      await act(async () => primary().click());
      await act(async () => { await vi.advanceTimersByTimeAsync(350); });
      if (scenario === 'left') await act(async () => useAppStore.setState({ page: 'dashboard' }));
      if (scenario === 'interacted') inset.dispatchEvent(new Event('pointerdown', { bubbles: true }));
      target.disabled = true;
      inset.append(target);
      await Promise.resolve();
      expect(target.scrollIntoView).not.toHaveBeenCalled();
      target.disabled = false;
      await Promise.resolve();
      inset.append(document.createElement('div'));
      await Promise.resolve();
      expect(target.scrollIntoView).toHaveBeenCalledTimes(scenario === 'late' || scenario === 'covered' ? 1 : 0);
      expect(document.activeElement).not.toBe(target);
    } finally {
      vi.useRealTimers();
    }
  });

  it('keeps the domain prerequisite and only goes to the inbox when asked', async () => {
    progress({ ...NEW, require_public_domain_for_quota: true, has_ready_public_domain: false, next_step: 'domain' });
    await renderGuide(USER);
    await click(primary());
    expect(useAppStore.getState().page).toBe('domain-management');
    expect(document.documentElement.dataset.onboardingActive).toBe('add-domain');
    expect(advanced()).toBeUndefined();
    api.mockResolvedValueOnce({ ...NEW, require_public_domain_for_quota: true });
    await click(primary());
    expect(useAppStore.getState().page).toBe('domain-management');
    expect(primary().textContent).toBe(zhCN.onboarding.nextMailbox);
    await click(primary());
    expect(useAppStore.getState().page).toBe('inbox');
    expect(document.documentElement.dataset.onboardingActive).toBe('create-mailbox');
    expect(patch).not.toHaveBeenCalled();
  });

  it.each([false, undefined])('does not suggest Advanced Mail without an explicit open flag (%s)', async (enabled) => {
    client.setQueryData(queryKeys.mailPlanes, { domain_enabled: true, advanced_enabled: enabled });
    progress(READY);
    await renderGuide(USER);
    expect(primary().textContent).toBe(zhCN.onboarding.finish);
    expect(advanced()).toBeUndefined();
    act(() => useAppStore.setState({ language: 'en-US' }));
    expect(container.textContent).not.toContain('Advanced Mail');
    await click(primary());
    expect(patch).toHaveBeenCalledExactlyOnceWith('/api/user/onboarding', { completed: true });
    expect(useAppStore.getState().page).toBe('inbox');
  });

  it('only opens Advanced Mail after an explicit choice and successful save', async () => {
    progress(READY);
    patch.mockRejectedValueOnce(new Error('save failed'));
    await renderGuide(USER);
    await click(advanced()!);
    expect(toast.error).toHaveBeenCalledWith('save failed');
    expect(useAppStore.getState().page).toBe('inbox');
    expect(primary().disabled).toBe(false);
    let save!: (status: UserOnboardingStatus) => void;
    patch.mockReturnValueOnce(new Promise((resolve) => { save = resolve; }));
    await click(advanced()!);
    expect(useAppStore.getState().page).toBe('inbox');
    expect(primary().disabled).toBe(true);
    await act(async () => save(DONE));
    await flush();
    expect(patch).toHaveBeenLastCalledWith('/api/user/onboarding', { completed: true });
    expect(useAppStore.getState().page).toBe('advanced-mailboxes');
    expect(container.querySelector('[role="dialog"]')).toBeNull();
  });

  it.each(['unmount', 'leave', 'closed', 'replay'])('ignores an obsolete Advanced Mail request after %s', async (exit) => {
    progress(READY);
    let save!: (status: UserOnboardingStatus) => void;
    patch.mockReturnValueOnce(new Promise((resolve) => { save = resolve; }));
    await renderGuide(USER);
    await click(advanced()!);
    if (exit === 'unmount') act(() => root.render(null));
    if (exit === 'leave') act(() => useAppStore.getState().setPage('dashboard'));
    if (exit === 'closed') act(() => client.setQueryData(queryKeys.mailPlanes, { domain_enabled: true, advanced_enabled: false }));
    if (exit === 'replay') await renderGuide(USER, 1);
    await act(async () => save(DONE));
    await flush();
    expect(useAppStore.getState().page).toBe(exit === 'leave' ? 'dashboard' : 'inbox');
  });

  it('offers skip but no creation target when the domain plane is closed', async () => {
    progress(NEW);
    client.setQueryData(queryKeys.mailPlanes, { domain_enabled: false, advanced_enabled: true });
    useAppStore.setState({ page: 'dashboard' });
    await renderGuide(USER);
    expect(container.textContent).toContain(zhCN.placeholders.planeClosed);
    expect(container.textContent).not.toContain(zhCN.onboarding.mailboxTitle);
    expect(document.documentElement.dataset.onboardingActive).toBeUndefined();
    await click(container.querySelector<HTMLButtonElement>('.btn-ghost')!);
    expect(patch).toHaveBeenCalledExactlyOnceWith('/api/user/onboarding', { skipped: true });
    expect(useAppStore.getState().page).toBe('dashboard');
  });

  it('does not jump to creation while availability is unknown and can retry', async () => {
    progress(NEW);
    client.removeQueries({ queryKey: queryKeys.mailPlanes });
    api.mockRejectedValueOnce(new Error('unavailable')).mockResolvedValueOnce({ domain_enabled: true });
    useAppStore.setState({ page: 'dashboard' });
    await renderGuide(USER);
    expect(primary().textContent).toBe(zhCN.common.retry);
    await click(primary());
    expect(primary().textContent).toBe(zhCN.onboarding.start);
    expect(useAppStore.getState().page).toBe('dashboard');
    expect(patch).not.toHaveBeenCalled();
  });

  it('stays hidden on a completed visit and replays without changing saved progress', async () => {
    await renderGuide(USER);
    expect(container.querySelector('[role="dialog"]')).toBeNull();
    await renderGuide(USER, 1);
    await click(primary());
    await click(primary());
    expect(useAppStore.getState().page).toBe('inbox');
    expect(primary().textContent).toBe(zhCN.onboarding.finish);
    await click(primary());
    expect(container.querySelector('[role="dialog"]')).toBeNull();
    expect(patch).not.toHaveBeenCalled();
  });

  it('keeps the current admin step when a draft blocks the next page', async () => {
    useAppStore.setState({ page: 'admin-dns' });
    await renderGuide();
    const previous = primary().textContent;
    window.addEventListener('jovemail:before-page-change', (event) => event.preventDefault(), { once: true });
    await click(primary());
    expect(useAppStore.getState().page).toBe('admin-dns');
    expect(primary().textContent).toBe(previous);
    await click(primary());
    expect(useAppStore.getState().page).toBe('admin-remote-pools');
  });

  it('keeps the admin walkthrough local to the admin user', async () => {
    useAppStore.setState({ page: 'admin-mail-planes' });
    await renderGuide();
    await click(primary());
    expect(useAppStore.getState().page).toBe('admin-remote-pools');
    await click(primary());
    expect(localStorage.getItem(`jovemail.admin-mail-guide.${ADMIN.id}`)).toBe('done');
    expect(patch).not.toHaveBeenCalled();
  });

  it('does not cover user pages with the admin mail-plane overlay', async () => {
    useAppStore.setState({ page: 'domain-management' });
    await renderGuide();
    expect(container.querySelector('[role="dialog"]')).toBeNull();
  });

  it('opens on admin pages and closes when leaving them', async () => {
    useAppStore.setState({ page: 'admin-mail-planes' });
    await renderGuide();
    expect(container.querySelector('[role="dialog"]')).not.toBeNull();
    expect(container.textContent).toContain('第 1 / 2 步');

    act(() => {
      useAppStore.getState().setPage('domain-management');
    });
    await flush();
    expect(container.querySelector('[role="dialog"]')).toBeNull();
  });

  it('does not yank other admin pages back to feature access', async () => {
    useAppStore.setState({ page: 'admin-mail-planes' });
    await renderGuide();
    expect(container.querySelector('[role="dialog"]')).not.toBeNull();

    act(() => {
      useAppStore.getState().setPage('dns-providers');
    });
    await flush();

    expect(container.querySelector('[role="dialog"]')).not.toBeNull();
    expect(useAppStore.getState().page).toBe('dns-providers');
    expect(container.textContent).toContain('打开功能开放');
  });
});
