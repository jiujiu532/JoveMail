import { QueryClient, QueryClientProvider } from '@tanstack/react-query';
import { act, type ReactNode } from 'react';
import { createRoot, type Root } from 'react-dom/client';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { useAppStore } from '../store';
import zhCN from '../locales/zh-CN';
import enUS from '../locales/en-US';
import { ExtractorRulesPage, MessageExtractions } from './ExtractorRulesPage';
import { extractorErrorMessage } from './extractorRuleErrors';

describe('extractorErrorMessage', () => {
  it('maps the English API contract to Chinese copy', () => {
    expect(extractorErrorMessage('name and pattern are required', zhCN)).toBe(
      `${zhCN.extractorRules.nameRequired} / ${zhCN.extractorRules.patternRequired}`
    );
  });

  it('maps the same contract to English copy', () => {
    expect(extractorErrorMessage('name and pattern are required', enUS)).toBe(
      `${enUS.extractorRules.nameRequired} / ${enUS.extractorRules.patternRequired}`
    );
  });

  it('keeps unknown messages intact', () => {
    expect(extractorErrorMessage('rate limited', zhCN)).toBe('rate limited');
  });
});

const rulesPath = '/api/extractor-rules';
const success = (data: unknown) => Response.json({ success: true, data });
const failure = (error: string) => Response.json({ success: false, error }, { status: 400 });
const order = {
  id: 7, owner_id: 9, name: 'Dispatch', label: 'Order IDs', pattern: 'Order ([A-Z]-[0-9]+)',
  enabled: true, flags: 'i', result_mode: 'capture_group', capture_group_index: 1, target_fields: ['text'],
  sender_contains: 'shop', subject_contains: 'dispatch'
};

describe('Extractor rules', () => {
  let client: QueryClient;
  let root: Root;
  let container: HTMLDivElement;
  const fetchMock = vi.fn<(url: string, init: RequestInit) => Promise<Response>>();

  beforeEach(() => {
    vi.stubGlobal('IS_REACT_ACT_ENVIRONMENT', true);
    vi.stubGlobal('fetch', fetchMock);
    fetchMock.mockReset();
    useAppStore.setState({ language: 'en-US' });
    client = new QueryClient({ defaultOptions: { queries: { retry: false }, mutations: { retry: false } } });
    container = document.createElement('div');
    document.body.appendChild(container);
    root = createRoot(container);
  });

  afterEach(() => {
    act(() => root.unmount());
    client.clear();
    container.remove();
    vi.unstubAllGlobals();
  });

  async function settle() {
    await act(async () => { await new Promise((resolve) => setTimeout(resolve, 0)); });
  }

  async function render(children: ReactNode) {
    await act(async () => root.render(<QueryClientProvider client={client}>{children}</QueryClientProvider>));
    await settle();
  }

  async function click(selector: string) {
    const button = container.querySelector<HTMLButtonElement>(selector)!;
    expect(button).toBeTruthy();
    await act(async () => button.click());
    await settle();
  }

  function change(selector: string, value: string) {
    const input = container.querySelector<HTMLInputElement | HTMLTextAreaElement>(selector)!;
    const setter = Object.getOwnPropertyDescriptor(Object.getPrototypeOf(input), 'value')!.set!;
    act(() => {
      setter.call(input, value);
      input.dispatchEvent(new Event('input', { bubbles: true }));
    });
  }

  it.each(['zh-CN', 'en-US'] as const)('uses the server result for S2 and rejects invalid drafts in %s', async (language) => {
    useAppStore.setState({ language });
    fetchMock.mockResolvedValueOnce(success([]))
      .mockResolvedValueOnce(success({ matches: [{ source_field: 'text', value: 'RED' }] }))
      .mockResolvedValueOnce(failure('extractor: invalid pattern'));
    await render(<ExtractorRulesPage />);
    change('.mono-input', 'RED|BLUE');
    change('textarea', 'RED BLUE');
    expect(fetchMock).toHaveBeenCalledTimes(1);
    const preview = '.extractor-sandbox .extractor-form-footer button';
    await click(preview);
    const [url, init] = fetchMock.mock.calls[1];
    expect(url).toBe(`${rulesPath}/preview`);
    expect(init.method).toBe('POST');
    expect(JSON.parse(String(init.body))).toMatchObject({ pattern: 'RED|BLUE', result_mode: 'first_match', sample: { text: 'RED BLUE' } });
    expect(container.querySelectorAll('.extractor-match-chip')).toHaveLength(1);
    expect(container.querySelector('.extractor-match-value')?.textContent).toBe('RED');
    change('.mono-input', 'RED(?= )');
    expect(container.querySelector('.extractor-match-value')).toBeNull();
    await click(preview);
    expect(container.querySelector('[role="alert"]')?.textContent).toContain(language === 'zh-CN' ? '前瞻' : 'Lookaround');
    expect(container.querySelector<HTMLButtonElement>('button[type="submit"]')?.disabled).toBe(true);
    expect(fetchMock).toHaveBeenCalledTimes(3);
  });

  it('edits the selected rule without changing custom metadata and sends only enabled when toggling', async () => {
    const globalRule = { ...order, id: 8, owner_id: undefined, name: 'Global' };
    const updated = { ...order, name: 'Shipment' };
    fetchMock.mockResolvedValueOnce(success([order, globalRule]))
      .mockResolvedValueOnce(success(updated))
      .mockResolvedValueOnce(success([updated, globalRule]))
      .mockResolvedValueOnce(success({ ...updated, enabled: false }))
      .mockResolvedValueOnce(success([{ ...updated, enabled: false }, globalRule]));
    await render(<ExtractorRulesPage />);
    expect(container.querySelectorAll('[role="switch"]')).toHaveLength(1);
    expect(container.querySelectorAll('[title="Edit rule"]')).toHaveLength(1);
    await click('[title="Edit rule"]');
    change('.extractor-composer input', 'Shipment');
    await click('button[type="submit"]');
    await settle();
    const [path, init] = fetchMock.mock.calls[1];
    expect([path, init.method]).toEqual([`${rulesPath}/7`, 'PATCH']);
    const body = JSON.parse(String(init.body));
    expect(body).toMatchObject({ name: 'Shipment', flags: 'i', result_mode: 'capture_group', capture_group_index: 1, target_fields: ['text'], sender_contains: 'shop', subject_contains: 'dispatch' });
    for (const field of ['sample', 'enabled', 'label', 'owner_id', 'id']) expect(body).not.toHaveProperty(field);
    await click('[role="switch"]');
    await settle();
    expect(fetchMock.mock.calls[3][0]).toBe(`${rulesPath}/7`);
    expect(JSON.parse(String(fetchMock.mock.calls[3][1].body))).toEqual({ enabled: false });
    expect(container.querySelector('[role="switch"]')?.getAttribute('aria-checked')).toBe('false');
  });

  it('previews an edited rule in its current state and refreshes that state after enabling', async () => {
    fetchMock.mockResolvedValueOnce(success([{ ...order, enabled: false }]))
      .mockResolvedValueOnce(success({ matches: [] }))
      .mockResolvedValueOnce(success(order))
      .mockResolvedValueOnce(success([order]))
      .mockResolvedValueOnce(success({ matches: [{ source_field: 'text', value: 'A-17' }] }));
    await render(<ExtractorRulesPage />);
    change('.extractor-sandbox textarea:last-of-type', 'Order A-17');
    await click('[title="Edit rule"]');
    const preview = '.extractor-sandbox .extractor-form-footer button';
    await click(preview);
    const before = JSON.parse(String(fetchMock.mock.calls[1][1].body));
    expect(before).toMatchObject({ enabled: false, result_mode: 'capture_group', capture_group_index: 1,
      flags: 'i', sender_contains: 'shop', subject_contains: 'dispatch', target_fields: ['text'] });
    expect(before.sample).toEqual({ from: 'shop@example.test', subject: 'Dispatch notice', text: 'Order A-17' });
    expect(container.querySelector('.extractor-sandbox-result')?.textContent).toContain('disabled');
    await click('[role="switch"]');
    await settle();
    expect(container.querySelector('.extractor-sandbox-result')?.textContent).not.toContain('disabled');
    await click(preview);
    const after = JSON.parse(String(fetchMock.mock.calls[4][1].body));
    expect(after).toEqual({ ...before, enabled: true });
    expect(container.querySelector('.extractor-match-value')?.textContent).toBe('A-17');
  });

  it('drops an old preview, keeps an invalid draft and never saves sample text', async () => {
    let finish!: (response: Response) => void;
    fetchMock.mockResolvedValueOnce(success([]))
      .mockImplementationOnce(() => new Promise((resolve) => { finish = resolve; }))
      .mockResolvedValueOnce(failure('extractor: invalid flags'));
    await render(<ExtractorRulesPage />);
    await click('.extractor-sandbox .extractor-form-footer button');
    change('.mono-input', 'NEXT');
    await act(async () => finish(success({ matches: [{ source_field: 'text', value: 'OLD' }] })));
    expect(container.querySelector('.extractor-match-value')).toBeNull();
    change('input[placeholder="ims"]', 'g');
    await click('button[type="submit"]');
    expect(container.querySelector<HTMLInputElement>('.mono-input')?.value).toBe('NEXT');
    expect(container.querySelector('[role="alert"]')?.textContent).toContain('i, m and s');
    const [path, init] = fetchMock.mock.calls[2];
    expect([path, init.method]).toEqual([rulesPath, 'POST']);
    expect(JSON.parse(String(init.body))).not.toHaveProperty('sample');
  });

  it.each(['zh-CN', 'en-US'] as const)('reads saved matches for the current message in %s and isolates late reads', async (language) => {
    useAppStore.setState({ language });
    let finish!: (response: Response) => void;
    fetchMock.mockImplementationOnce(() => new Promise((resolve) => { finish = resolve; }))
      .mockResolvedValueOnce(success([{ id: 1, message_id: 'b', rule_name: 'Dispatch', source_field: 'text', value: '<b>A-17</b>' }]))
      .mockResolvedValueOnce(failure('private error'))
      .mockResolvedValueOnce(success([]));
    await render(<MessageExtractions messageId="a" />);
    await render(<MessageExtractions messageId="b" />);
    expect(fetchMock.mock.calls[1][0]).toBe('/api/messages/b/extractions');
    await act(async () => finish(success([{ id: 2, message_id: 'a', rule_name: 'Old', source_field: 'html', value: 'OLD' }])));
    expect(container.textContent).toContain(language === 'zh-CN' ? 'Dispatch · 纯文本' : 'Dispatch · Plain text');
    expect(container.textContent).toContain('<b>A-17</b>');
    expect(container.querySelector('b')).toBeNull();
    expect(container.textContent).not.toContain('OLD');
    await render(<MessageExtractions messageId="c" />);
    expect(container.textContent).not.toContain('private error');
    expect(container.textContent).not.toContain('A-17');
    await click('[role="alert"] button');
    expect(container.textContent).toContain(language === 'zh-CN' ? '没有已保存' : 'No saved extractions');
  });
});
