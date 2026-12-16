import { QueryClient, QueryClientProvider } from '@tanstack/react-query';
import { act } from 'react';
import { createRoot, type Root } from 'react-dom/client';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { useAppStore } from '../../../store';
import type { APIKey } from '../types';
import { ApiKeysTable } from './ApiKeysTable';

const SAMPLE_KEY: APIKey = {
  id: 42,
  name: 'ci-runner',
  key_prefix: 'key-jovemail-ab123456',
  enabled: true,
  daily_limit: 100,
  total_limit: 1000,
  used_today: 5,
  total_used: 20,
  created_at: '2026-01-01T00:00:00Z'
};

describe('ApiKeysTable', () => {
  let client: QueryClient;
  let container: HTMLDivElement;
  let root: Root;

  beforeEach(() => {
    vi.stubGlobal('IS_REACT_ACT_ENVIRONMENT', true);
    useAppStore.setState({ ...useAppStore.getInitialState(), language: 'zh-CN' });
    client = new QueryClient({ defaultOptions: { queries: { retry: false } } });
    container = document.createElement('div');
    document.body.appendChild(container);
    root = createRoot(container);
  });

  afterEach(() => {
    act(() => root.unmount());
    container.remove();
    client.clear();
    vi.restoreAllMocks();
    vi.unstubAllGlobals();
  });

  it('renders masked key as non-interactive code without calling /reveal', async () => {
    const fetchSpy = vi.fn();
    vi.stubGlobal('fetch', fetchSpy);

    await act(async () => {
      root.render(
        <QueryClientProvider client={client}>
          <ApiKeysTable
            keys={[SAMPLE_KEY]}
            isLoading={false}
            selectedKeyIds={[]}
            onSelectedKeyIdsChange={vi.fn()}
            deletePending={false}
            onRequestDelete={vi.fn()}
            onRequestBulkDelete={vi.fn()}
          />
        </QueryClientProvider>
      );
    });

    const maskCode = container.querySelector('code.key-copy-mask');
    expect(maskCode).not.toBeNull();
    expect(maskCode?.textContent).toContain('key-jovemail-');
    expect(container.querySelector('button.key-copy')).toBeNull();
    expect(fetchSpy).not.toHaveBeenCalled();
  });
});
