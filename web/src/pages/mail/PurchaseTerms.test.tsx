import { QueryClient, QueryClientProvider } from '@tanstack/react-query';
import { act } from 'react';
import { createRoot, type Root } from 'react-dom/client';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { useAppStore } from '../../store';
import { AutomationPurchaseConsent } from './PurchaseTerms';

const path = '/api/user/purchase-consents';
const success = (data: unknown) => Response.json({ success: true, data });
const domain = { category: 'domain', version: 'domain-v1', accepted: false };

describe('AutomationPurchaseConsent', () => {
  let container: HTMLDivElement;
  let root: Root;
  let client: QueryClient;
  const request = vi.fn<(url: string, init: RequestInit) => Promise<Response>>();
  const trigger = () => container.querySelector<HTMLButtonElement>('button')!;
  const action = () => document.querySelector<HTMLButtonElement>('[data-consent-action="toggle"]');

  beforeEach(() => {
    vi.stubGlobal('IS_REACT_ACT_ENVIRONMENT', true);
    vi.stubGlobal('fetch', request.mockReset());
    useAppStore.setState({ language: 'zh-CN' });
    client = new QueryClient();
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

  async function settle() {
    await act(async () => { await new Promise((resolve) => setTimeout(resolve, 0)); });
  }

  async function render(userId: number) {
    await act(async () => root.render(
      <QueryClientProvider client={client}><AutomationPurchaseConsent userId={userId} /></QueryClientProvider>
    ));
    if (!document.querySelector('[role="dialog"]')) {
      expect(request).not.toHaveBeenCalled();
      await act(async () => {
        trigger().click();
      });
    }
    await settle();
  }

  it('saves and revokes only the current domain version, then reads the account state again', async () => {
    let accepted = false;
    request.mockImplementation(async (url, init) => {
      if (url === path) return success({ items: [{ ...domain, accepted }] });
      accepted = JSON.parse(String(init.body)).accepted;
      return success({ ...domain, accepted });
    });
    await render(17);
    expect(action()?.textContent).toBe('本人已阅读并同意');
    for (const value of [true, false]) {
      await act(async () => action()!.click());
      await settle();
      const [url, init] = request.mock.calls.at(-2)!;
      expect(url).toBe(`${path}/domain`);
      expect(init.method).toBe('PUT');
      expect(JSON.parse(String(init.body))).toEqual({ version: 'domain-v1', accepted: value });
      expect(request.mock.calls.at(-1)?.[0]).toBe(path);
      expect(action()?.textContent).toBe(value ? '撤销预确认' : '本人已阅读并同意');
    }
    expect(request).toHaveBeenCalledTimes(5);
  });

  it('does not reuse a previous account or a different category or version', async () => {
    request.mockResolvedValueOnce(success({ items: [{ ...domain, accepted: true }] }))
      .mockResolvedValueOnce(success({ items: [
        { ...domain, category: 'inventory', version: 'inventory-v1', accepted: true },
        { ...domain, version: 'domain-v2', accepted: true }
      ] }));
    await render(17);
    expect(action()?.textContent).toBe('撤销预确认');
    await render(18);
    expect(document.querySelector('[role="dialog"] [role="alert"]')).not.toBeNull();
    expect(action()).toBeNull();
    expect(request.mock.calls.map(([url]) => url)).toEqual([path, path]);
  });

  it('does not report acceptance or retry when the write result is unknown', async () => {
    request.mockResolvedValueOnce(success({ items: [domain] })).mockRejectedValueOnce(new Error('offline'));
    await render(17);
    await act(async () => action()!.click());
    await settle();
    expect(document.body.textContent).toContain('保存结果未确认');
    expect(document.body.textContent).not.toContain('已预确认');
    expect(request).toHaveBeenCalledTimes(2);
  });
});
