import { QueryClient, QueryClientProvider } from '@tanstack/react-query';
import { act } from 'react';
import { createRoot, type Root } from 'react-dom/client';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type { User, UserOnboardingStatus } from '../../api';
import { OnboardingGuide } from './OnboardingGuide';
import { useAppStore } from '../../store';

const api = vi.fn();

vi.mock('../../api', async (importOriginal) => {
  const actual = await importOriginal<typeof import('../../api')>();
  return {
    ...actual,
    api: (...args: unknown[]) => api(...args)
  };
});

const ADMIN: User = {
  id: 9,
  email: 'admin@example.test',
  nickname: 'admin',
  role: 'admin',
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

describe('OnboardingGuide admin overlay', () => {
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
    api.mockReset();
    api.mockResolvedValue(DONE);
    client.setQueryData(['user-onboarding', ADMIN.id], DONE);
  });

  afterEach(() => {
    act(() => {
      root.unmount();
    });
    container.remove();
    client.clear();
  });

  async function flush() {
    await act(async () => {
      await Promise.resolve();
      await Promise.resolve();
    });
  }

  async function renderGuide() {
    await act(async () => {
      root.render(
        <QueryClientProvider client={client}>
          <OnboardingGuide user={ADMIN} />
        </QueryClientProvider>
      );
    });
    await flush();
    await flush();
  }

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
