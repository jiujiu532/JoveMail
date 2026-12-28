import { QueryClientProvider } from '@tanstack/react-query';
import { act } from 'react';
import { createRoot, type Root } from 'react-dom/client';
import { toast } from 'sonner';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { CONSOLE_CONTRACT_VERSION, resetConsoleContractMismatch } from './api';
import App from './App';
import { navigatePublic } from './lib/publicNav';
import { createAppQueryClient } from './lib/queryClient';
import { useAppStore } from './store';

vi.mock('./pages/LoginPage', () => ({
  LoginPage: ({ onDone }: { onDone: () => void }) => <button id="finish-login" onClick={onDone} />
}));
vi.mock('./components/layout/Console', () => ({
  Console: () => <span id="console">{useAppStore(state => state.page)}</span>
}));

function success(data: unknown) {
  return Response.json({ success: true, data });
}

describe('App navigation', () => {
  let root: Root;
  let container: HTMLElement;
  let client: ReturnType<typeof createAppQueryClient>;

  beforeEach(() => {
    resetConsoleContractMismatch();
    vi.stubGlobal('IS_REACT_ACT_ENVIRONMENT', true);
    vi.spyOn(window, 'scrollTo').mockImplementation(() => {});
    client = createAppQueryClient();
    container = document.createElement('div');
    document.body.appendChild(container);
    root = createRoot(container);
    useAppStore.setState({ ...useAppStore.getInitialState(), language: 'zh-CN' });
  });

  afterEach(() => {
    act(() => root.unmount());
    container.remove();
    client.clear();
    resetConsoleContractMismatch();
    window.history.replaceState(null, '', '/');
    vi.restoreAllMocks();
    vi.unstubAllGlobals();
  });

  async function renderAt(path: string) {
    navigatePublic(path);
    await act(async () => root.render(<QueryClientProvider client={client}><App /></QueryClientProvider>));
  }

  async function waitForElement(selector: string) {
    const deadline = Date.now() + 2500;
    while (Date.now() < deadline) {
      await act(async () => { await new Promise(resolve => setTimeout(resolve, 5)); });
      const element = container.querySelector<HTMLElement>(selector);
      if (element) return element;
    }
    throw new Error(`Missing ${selector}`);
  }

  it.each(['billing', 'pricing'])('opens the requested %s page after login', async (page) => {
    let signedIn = false;
    vi.stubGlobal('fetch', async (input: string | URL | Request) => {
      const url = typeof input === 'string' ? input : input instanceof URL ? input.href : input.url;
      if (url.includes('/api/version')) {
        return success({ version: '1.1.0', console_contract: CONSOLE_CONTRACT_VERSION });
      }
      return success({ installed: true, user: signedIn ? { id: 1, role: 'user' } : null });
    });
    await renderAt(`/login#/${page}`);
    expect(window.location.pathname + window.location.search + window.location.hash).toBe(`/login?redirect=%2Fapp%2F${page}`);
    const finish = await waitForElement('#finish-login');
    signedIn = true;
    await act(async () => finish.click());
    const consoleEl = await waitForElement('#console');
    expect(window.location.pathname + window.location.search + window.location.hash).toBe(`/app/${page}`);
    expect(consoleEl.textContent).toBe(page);
  });

  it.each(['resource', 'list', 'detail'])('allows a new attempt after a shared %s 401', async (stage) => {
    const rejected = vi.spyOn(toast, 'error').mockImplementation(() => 'error');
    client.setQueryData(['me'], { installed: true, user: { id: 1, role: 'user' } });
    let rejectedOnce = false;
    let attempts = 0;
    vi.stubGlobal('fetch', async (path: string) => {
      const url = new URL(path, window.location.origin);
      const kind = url.pathname.endsWith('/messages') ? 'list' : url.pathname.endsWith('/messages/1') ? 'detail' : 'resource';
      if (!url.searchParams.has('key')) return success({ resource_type: 'remote_connection', locked: true });
      if (kind === 'resource') attempts++;
      if (!rejectedOnce && kind === stage) {
        rejectedOnce = true;
        return Response.json({ success: false }, { status: 401 });
      }
      if (kind === 'resource') return success({ resource_type: 'remote_connection', connection: { address: 'box@example.test' } });
      return success({ items: [{ id: '1', subject: 'Example', from_address: 'test@example.test', created_at: '2026-01-01T00:00:00Z' }], page: 1, total: 1, total_pages: 1 });
    });
    await renderAt('/#/share/sample');
    const submit = async () => {
      const field = await waitForElement('#shared-key');
      const value = crypto.randomUUID();
      act(() => {
        Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, 'value')?.set?.call(field, value);
        field.dispatchEvent(new Event('input', { bubbles: true }));
      });
      await act(async () => container.querySelector<HTMLButtonElement>('.shared-password-form button')!.click());
      const recorded = client.getQueryCache().getAll().some(query => query.queryKey.includes(value));
      expect(recorded).toBe(false);
    };
    await submit();
    if (stage === 'detail') {
      const message = await waitForElement('.mail-row-select');
      await act(async () => message.click());
    }
    await waitForElement('#shared-key');
    expect(rejectedOnce).toBe(true);
    expect(rejected).toHaveBeenCalledOnce();
    expect(client.getQueryData(['me'])).toMatchObject({ user: { id: 1 } });
    expect(window.location.pathname).toBe('/share/sample');
    expect(window.location.hash).toBe('');
    await submit();
    await waitForElement('.mail-row-select');
    expect(attempts).toBe(2);
  });
});
