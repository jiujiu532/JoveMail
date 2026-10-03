import { QueryClient, QueryClientProvider } from '@tanstack/react-query';
import { act } from 'react';
import { createRoot, type Root } from 'react-dom/client';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { queryKeys } from '../../../lib/queryKeys';
import { AdminTempMailSourcesPage } from './AdminTempMailSourcesPage';
import type { PublicSourcesResponse } from '../../public-mailbox/types';

const listPublicSources = vi.fn();
const patchAdminPublicSource = vi.fn();

vi.mock('../../public-mailbox/publicMailboxApi', () => ({
  listPublicSources: (...args: unknown[]) => listPublicSources(...args),
  patchAdminPublicSource: (...args: unknown[]) => patchAdminPublicSource(...args)
}));

vi.mock('sonner', () => ({
  toast: { success: vi.fn(), error: vi.fn() }
}));

const SOURCE_CATALOG: PublicSourcesResponse = {
  buy_min: 1,
  buy_max: 20,
  ttl_min_hours: 0,
  ttl_max_hours: 72,
  items: [
    { source_id: 'guerrilla', enabled: true, credential_mode: 'none', user_configured: false, site_configured: false },
    { source_id: 'gptmail', enabled: true, credential_mode: 'user_only', user_configured: false, site_configured: false },
    { source_id: 'yyds', enabled: false, credential_mode: 'site_or_user', user_configured: false, site_configured: false },
    { source_id: 'mailtm', enabled: true, credential_mode: 'none', user_configured: false, site_configured: false },
    { source_id: 'tempmaillol', enabled: true, credential_mode: 'user_only', user_configured: false, site_configured: false }
  ]
};

describe('AdminTempMailSourcesPage', () => {
  let client: QueryClient;
  let container: HTMLDivElement;
  let root: Root;

  beforeEach(() => {
    (globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;
    client = new QueryClient({
      defaultOptions: { queries: { retry: false }, mutations: { retry: false } }
    });
    container = document.createElement('div');
    document.body.appendChild(container);
    root = createRoot(container);
    listPublicSources.mockReset();
    patchAdminPublicSource.mockReset();
    listPublicSources.mockResolvedValue(SOURCE_CATALOG);
    client.setQueryData(queryKeys.publicSources, SOURCE_CATALOG);
  });

  afterEach(() => {
    act(() => {
      root.unmount();
    });
    container.remove();
    client.clear();
  });

  it('renders five sources without comingSoon and uses write-only site secret fields', async () => {
    await act(async () => {
      root.render(
        <QueryClientProvider client={client}>
          <AdminTempMailSourcesPage />
        </QueryClientProvider>
      );
    });
    await act(async () => {
      await Promise.resolve();
      await Promise.resolve();
    });
    await act(async () => {
      await Promise.resolve();
      await Promise.resolve();
    });
    expect(container.textContent).toContain('GPTMail');
    expect(container.textContent).toContain('YYDS');
    expect(container.textContent).toContain('mail.tm');
    expect(container.textContent).toContain('Guerrilla');
    expect(container.textContent).toContain('TempMail.lol');
    expect(container.textContent).not.toContain('本轮只占入口');
    const secrets = container.querySelectorAll('input[type="password"]');
    expect(secrets.length).toBe(5);
    secrets.forEach((input) => {
      expect((input as HTMLInputElement).placeholder).toContain('已配置则留空不改');
      expect((input as HTMLInputElement).value).toBe('');
    });
  });
});
