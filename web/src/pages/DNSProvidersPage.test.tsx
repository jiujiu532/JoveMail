import { QueryClient, QueryClientProvider } from '@tanstack/react-query';
import { act } from 'react';
import { createRoot } from 'react-dom/client';
import { expect, it, vi } from 'vitest';
import { useAppStore } from '../store';
import { DNSProvidersPage } from './DNSProvidersPage';

const success = (data: unknown) => Response.json({ success: true, data });

function input(field: HTMLInputElement, value: string) {
  act(() => {
    Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, 'value')!.set!.call(field, value);
    field.dispatchEvent(new Event('input', { bubbles: true }));
  });
}

async function settle() {
  await act(async () => { await new Promise((resolve) => setTimeout(resolve, 0)); });
}

it('previews explicit and automatic TTL, preserves omission and rejects unsupported automatic TTL', async () => {
  const current = { type: 'MX', name: '@', content: 'mx.example.test', priority: 10, ttl: 300 };
  const previews: Array<{ ttl?: number }> = [];
  const request = vi.fn(async (path: string, init: RequestInit) => {
    if (path === '/api/dns-providers') return success([
      { id: 4, provider: 'cloudflare', display_name: 'Local A', enabled: true },
      { id: 5, provider: 'spaceship', display_name: 'Local B', enabled: true }
    ]);
    if (path === '/api/dns-change-sets' || path.endsWith('/zones')) return success([]);
    if (path.includes('/records?')) return success([current]);
    if (path === '/api/dns-providers/4/change-sets' && init.method === 'POST') {
      const { desired } = JSON.parse(String(init.body));
      previews.push(desired[0]);
      return success({ summary: 'Preview', changes: [{ operation: 'update', before: current, after: desired[0] }] });
    }
    throw new Error('Unexpected request');
  });
  vi.stubGlobal('IS_REACT_ACT_ENVIRONMENT', true);
  vi.stubGlobal('fetch', request);
  useAppStore.setState({ language: 'zh-CN' });
  const client = new QueryClient({ defaultOptions: { queries: { retry: false } } });
  const container = document.createElement('div');
  document.body.appendChild(container);
  const root = createRoot(container);
  const pick = async (index: number) => {
    await act(async () => container.querySelectorAll<HTMLButtonElement>('.dns-account-card')[index].click());
    await settle();
    input(container.querySelector<HTMLInputElement>('.dns-zone-bar input.input')!, 'example.test');
    await settle();
  };
  const ttl = () => container.querySelector<HTMLInputElement>('input[aria-label="TTL 1"]')!;
  const preview = () => container.querySelector<HTMLButtonElement>('.dns-preview-bar button')!;
  try {
    await act(async () => root.render(<QueryClientProvider client={client}><DNSProvidersPage /></QueryClientProvider>));
    await settle();
    await pick(0);
    input(container.querySelector<HTMLInputElement>('.is-editable td:nth-child(3) input')!, current.content);
    for (const [value, expected] of [['600', '600 s'], ['1', '自动'], ['', '']] as const) {
      input(ttl(), value);
      await act(async () => preview().click());
      await settle();
      if (value) {
        expect(container.querySelector('.dns-diff-list')?.textContent).toContain(`TTL 300 s → ${expected}`);
      }
    }
    expect(previews.map((row) => row.ttl)).toEqual([600, 1, undefined]);
    await pick(1);
    input(ttl(), '1');
    expect(preview().disabled).toBe(true);
    expect(container.querySelector('[role="alert"]')?.textContent).toContain('不支持自动 TTL');
    input(ttl(), '600');
    expect(preview().disabled).toBe(false);
    expect(request.mock.calls.some(([path]) => path.endsWith('/apply'))).toBe(false);
  } finally {
    act(() => root.unmount());
    client.clear();
    container.remove();
    vi.unstubAllGlobals();
  }
});
