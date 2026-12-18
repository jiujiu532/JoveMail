import { QueryClient, QueryClientProvider } from '@tanstack/react-query';
import { act, type ReactNode } from 'react';
import { createRoot, type Root } from 'react-dom/client';
import { toast } from 'sonner';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { useAppStore } from '../../store';
import { ConnectionLabelsDialog } from './ConnectionLabelsDialog';
import { ConnectionMetaPanel } from './ConnectionMetaPanel';
import { outlookFamilyConfig } from './familyConfig';
import { remoteMailboxKeys } from './remoteMailboxApi';

vi.mock('sonner', () => ({ toast: { success: vi.fn(), error: vi.fn() } }));

const account = { id: 1, access_mode: 'self_bound', address: 'box@example.test', provider_kind: 'microsoft_graph', status: 'healthy' };
const ok = (data: unknown) => Response.json({ success: true, data });
const save = () => Array.from(document.querySelectorAll('button')).find((element) => element.textContent === '保存')!;

async function settle() {
  await act(async () => { await new Promise((resolve) => setTimeout(resolve, 0)); });
}

describe('Personal connection labels', () => {
  let client: QueryClient;
  let root: Root;
  let container: HTMLDivElement;
  const close = vi.fn();
  const request = vi.fn<() => Promise<Response>>();
  beforeEach(() => {
    vi.stubGlobal('IS_REACT_ACT_ENVIRONMENT', true);
    vi.stubGlobal('fetch', request);
    useAppStore.setState({ language: 'zh-CN' });
    client = new QueryClient({ defaultOptions: { queries: { retry: false, staleTime: Infinity } } });
    client.setQueryData(remoteMailboxKeys.groups('outlook'), []);
    client.setQueryData(remoteMailboxKeys.tags(), []);
    container = document.createElement('div');
    document.body.appendChild(container);
    root = createRoot(container);
  });
  afterEach(() => {
    act(() => root.unmount());
    container.remove();
    client.clear();
    vi.unstubAllGlobals();
    vi.clearAllMocks();
  });
  async function render(content: ReactNode) {
    await act(async () => root.render(<QueryClientProvider client={client}>{content}</QueryClientProvider>));
    await settle();
  }

  it.each([{ access_mode: 'pool' }, { access_mode: 'unknown' }, { provider_kind: 'gmail_imap' }])(
    'does not allow metadata editing for %j', async (changes) => {
      client.clear();
      await render(<ConnectionMetaPanel connection={{ ...account, ...changes }} config={outlookFamilyConfig} onClose={close} />);
      expect(container.querySelector('button')).toBeNull();
      expect(request).not.toHaveBeenCalled();
    }
  );

  it('blocks empty writes when the tag list is malformed and recovers on a read-only retry', async () => {
    client.setQueryData(remoteMailboxKeys.tags(), { items: [] });
    await render(<ConnectionMetaPanel connection={account} config={outlookFamilyConfig} onClose={close} />);
    expect(save().disabled).toBe(true);
    act(() => save().click());
    expect(request).not.toHaveBeenCalled();
    request.mockResolvedValueOnce(ok([]));
    await act(async () => Array.from(container.querySelectorAll('button')).find((button) => button.textContent === '重试')!.click());
    await settle();
    expect(request).toHaveBeenCalledOnce();
    expect(save().disabled).toBe(false);
  });

  it('keeps the draft and reports an unconfirmed change when the response belongs to another connection', async () => {
    request.mockResolvedValueOnce(ok({ ...account, id: 2 }));
    await render(<ConnectionMetaPanel connection={account} config={outlookFamilyConfig} onClose={close} />);
    await act(async () => save().click());
    await settle();
    expect(container.textContent).toContain('更新结果未确认');
    expect(toast.success).not.toHaveBeenCalled();
    expect(close).not.toHaveBeenCalled();
    expect(request).toHaveBeenCalledOnce();
  });

  it('preserves a rejected name, then clears the draft when switching providers', async () => {
    client.setQueryData(remoteMailboxKeys.groups('gmail'), []);
    await render(<ConnectionLabelsDialog family="outlook" onClose={close} />);
    const input = () => document.querySelector<HTMLInputElement>('[aria-label="新建分组"]')!;
    const add = () => Array.from(document.querySelectorAll('button')).find((button) => button.textContent === '添加分组')!;
    act(() => {
      Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, 'value')!.set!.call(input(), 'Support');
      input().dispatchEvent(new Event('input', { bubbles: true }));
    });
    request.mockResolvedValueOnce(ok({ id: 2, family: 'gmail', name: 'Support' })).mockResolvedValueOnce(ok([]));
    await act(async () => add().click());
    await settle();
    expect(input().value).toBe('Support');
    expect(document.body.textContent).toContain('更改未确认');
    expect(toast.success).not.toHaveBeenCalled();
    await render(<ConnectionLabelsDialog family="gmail" onClose={close} />);
    expect(input().value).toBe('');
    expect(add().disabled).toBe(true);
  });
});
