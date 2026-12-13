import { QueryClient, QueryClientProvider } from '@tanstack/react-query';
import { act } from 'react';
import { createRoot, type Root } from 'react-dom/client';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { remoteMailboxKeys } from '../features/remote-mailbox/remoteMailboxApi';
import { useAppStore } from '../store';
import { ExternalAccountsPage } from './ExternalAccountsPage';

vi.mock('sonner', () => ({ toast: { success: vi.fn(), error: vi.fn() } }));

describe('ExternalAccountsPage', () => {
  let client: QueryClient;
  let container: HTMLDivElement;
  let root: Root;

  beforeEach(() => {
    vi.stubGlobal('IS_REACT_ACT_ENVIRONMENT', true);
    useAppStore.setState({ language: 'zh-CN' });
    client = new QueryClient({ defaultOptions: { queries: { retry: false, staleTime: Infinity } } });
    client.setQueryData(remoteMailboxKeys.connections('gmail'), [
      {
        id: 1,
        access_mode: 'self_bound',
        provider_kind: 'gmail_imap',
        address: 'alpha@gmail.com',
        display_name: 'Alpha Gmail',
        status: 'healthy',
        note: 'primary'
      }
    ]);
    client.setQueryData(remoteMailboxKeys.connections('outlook'), [
      {
        id: 2,
        access_mode: 'self_bound',
        provider_kind: 'microsoft_graph',
        address: 'beta@outlook.com',
        status: 'reauthorization_required',
        last_error: 'Token expired'
      },
      {
        id: 3,
        access_mode: 'pool',
        provider_kind: 'microsoft_graph',
        address: 'rented-pool@outlook.com',
        status: 'healthy'
      }
    ]);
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

  it('lists only self-bound accounts, supports search filtering and multi-select bulk bar', async () => {
    await act(async () => {
      root.render(
        <QueryClientProvider client={client}>
          <ExternalAccountsPage />
        </QueryClientProvider>
      );
    });

    expect(container.textContent).toContain('alpha@gmail.com');
    expect(container.textContent).toContain('beta@outlook.com');
    expect(container.textContent).not.toContain('rented-pool@outlook.com');
    expect(container.textContent).toContain('Token expired');

    const checkbox = container.querySelector<HTMLInputElement>('input[type="checkbox"]')!;
    act(() => {
      checkbox.click();
    });
    expect(container.textContent).toContain('已选 1 项');
    expect(container.textContent).toContain('导出凭据');

    const searchInput = container.querySelector<HTMLInputElement>('input[placeholder*="搜索"]')!;
    act(() => {
      Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, 'value')!.set!.call(searchInput, 'beta');
      searchInput.dispatchEvent(new Event('input', { bubbles: true }));
    });
    expect(container.textContent).toContain('beta@outlook.com');
    expect(container.textContent).not.toContain('alpha@gmail.com');
  });
});
