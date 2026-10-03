import { QueryClient, QueryClientProvider } from '@tanstack/react-query';
import { act } from 'react';
import { createRoot, type Root } from 'react-dom/client';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type { MailPlanes } from '../api';
import type { PublicSourcesResponse } from '../features/public-mailbox/types';
import { queryKeys } from '../lib/queryKeys';
import { PublicMailboxesPage, publicSourceErrorMessage } from './PublicMailboxesPage';
import zhCN from '../locales/zh-CN';
import enUS from '../locales/en-US';

const listPublicSources = vi.fn();
const listPublicMailboxes = vi.fn();
const listPublicMail = vi.fn();
const getPublicMailMessage = vi.fn();
const useMailPlanes = vi.fn();

vi.mock('../hooks/useMailPlanes', () => ({
  useMailPlanes: () => useMailPlanes()
}));

vi.mock('../features/public-mailbox/publicMailboxApi', () => ({
  listPublicSources: (...args: unknown[]) => listPublicSources(...args),
  listPublicMailboxes: (...args: unknown[]) => listPublicMailboxes(...args),
  listPublicMail: (...args: unknown[]) => listPublicMail(...args),
  getPublicMailMessage: (...args: unknown[]) => getPublicMailMessage(...args),
  putPublicSourceCredential: vi.fn(),
  purchasePublicCatalog: vi.fn(),
  deletePublicMailbox: vi.fn(),
  patchAdminPublicSource: vi.fn()
}));

vi.mock('sonner', () => ({
  toast: { success: vi.fn(), error: vi.fn() }
}));

const OPEN_PLANES: MailPlanes = {
  domain_enabled: true,
  advanced_enabled: true,
  public_enabled: true,
  families: []
};

const CLOSED_PLANES: MailPlanes = {
  ...OPEN_PLANES,
  public_enabled: false
};

const SOURCE_CATALOG: PublicSourcesResponse = {
  buy_min: 1,
  buy_max: 20,
  ttl_min_hours: 0,
  ttl_max_hours: 72,
  items: [
    { source_id: 'guerrilla', enabled: true, credential_mode: 'none', user_configured: false, site_configured: false },
    { source_id: 'gptmail', enabled: true, credential_mode: 'user_only', user_configured: false, site_configured: false },
    { source_id: 'yyds', enabled: true, credential_mode: 'site_or_user', user_configured: true, site_configured: false }
  ]
};

function mailPlanesResult(data: MailPlanes) {
  return {
    data,
    isLoading: false,
    isFetching: false,
    error: null,
    refetch: vi.fn()
  };
}

describe('PublicMailboxesPage', () => {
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
    listPublicMailboxes.mockReset();
    listPublicMail.mockReset();
    getPublicMailMessage.mockReset();
    listPublicSources.mockResolvedValue(SOURCE_CATALOG);
    listPublicMailboxes.mockResolvedValue([]);
    listPublicMail.mockResolvedValue([]);
    useMailPlanes.mockReturnValue(mailPlanesResult(OPEN_PLANES));
    client.setQueryData(queryKeys.publicSources, SOURCE_CATALOG);
    client.setQueryData(queryKeys.publicMailboxes, []);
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

  async function renderPage() {
    await act(async () => {
      root.render(
        <QueryClientProvider client={client}>
          <PublicMailboxesPage />
        </QueryClientProvider>
      );
    });
    await flush();
    await flush();
  }

  it('shows PlaneClosedNotice when the public plane is closed', async () => {
    useMailPlanes.mockReturnValue(mailPlanesResult(CLOSED_PLANES));
    await renderPage();
    expect(container.textContent).toContain('管理员未开放');
    expect(container.textContent).not.toContain('Guerrilla');
    expect(listPublicSources).not.toHaveBeenCalled();
  });

  it('does not render a secret input for guerrilla none-mode', async () => {
    await renderPage();
    const guerrilla = Array.from(container.querySelectorAll('button')).find((button) =>
      button.textContent?.includes('Guerrilla')
    );
    expect(guerrilla).toBeTruthy();
    await act(async () => {
      guerrilla?.click();
    });
    expect(container.querySelector('input[type="password"]')).toBeNull();
    expect(container.querySelector('input[type="text"][name="secret"]')).toBeNull();
    expect(container.textContent).not.toContain('保存密钥');
    expect(container.textContent).not.toContain('先保存我的密钥再买');
    expect(container.textContent).toContain('抽取 1 只');
  });

  it('keeps buy disabled and explains the missing key for gptmail', async () => {
    await renderPage();
    const gptmail = Array.from(container.querySelectorAll('button')).find((button) =>
      button.textContent?.includes('GPTMail')
    );
    expect(gptmail).toBeTruthy();
    await act(async () => {
      gptmail?.click();
    });
    await flush();
    expect(container.textContent).toContain('先保存我的密钥再买');
    const buy = Array.from(container.querySelectorAll('button')).find((button) =>
      button.textContent?.includes('抽取')
    );
    expect(buy).toBeTruthy();
    expect(buy?.hasAttribute('disabled') || (buy as HTMLButtonElement | undefined)?.disabled).toBe(true);
  });

  it('keeps site-key draw disabled when the site credential is missing', async () => {
    await renderPage();
    const yyds = Array.from(container.querySelectorAll('button')).find((button) =>
      button.textContent?.includes('YYDS')
    );
    expect(yyds).toBeTruthy();
    await act(async () => {
      yyds?.click();
    });
    await flush();
    expect(container.textContent).toContain('本站密钥未配置');
    const buy = Array.from(container.querySelectorAll('button')).find((button) =>
      button.textContent?.includes('抽取')
    );
    expect(buy).toBeTruthy();
    expect(buy?.hasAttribute('disabled') || (buy as HTMLButtonElement | undefined)?.disabled).toBe(true);
  });

  it('maps public source contract errors to the current locale', () => {
    expect(publicSourceErrorMessage('source credential rejected', zhCN)).toBe(zhCN.placeholders.publicErrCredentialRejected);
    expect(publicSourceErrorMessage('source credential rejected', enUS)).toBe(enUS.placeholders.publicErrCredentialRejected);
    expect(publicSourceErrorMessage('site credential is not configured', zhCN)).toBe(zhCN.placeholders.publicNeedSiteCredential);
  });
});
