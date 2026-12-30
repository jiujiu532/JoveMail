import { QueryClient, QueryClientProvider } from '@tanstack/react-query';
import { act, type ReactNode } from 'react';
import { createRoot, type Root } from 'react-dom/client';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { runDeleteRowsEffect } from '../lib/feedback';
import enUS from '../locales/en-US';
import zhCN from '../locales/zh-CN';
import { useAppStore } from '../store';
import {
  buildHighlightGroups,
  normalizeTargetFields,
  toggleFlag
} from '../features/extractor-rules/utils';
import { ExtractorRulesPage, MessageExtractions } from './ExtractorRulesPage';
import { extractorErrorMessage } from './extractorRuleErrors';

vi.mock('../lib/feedback', () => ({
  notifySuccess: vi.fn(),
  runDeleteEffect: vi.fn().mockResolvedValue(undefined),
  runDeleteRowsEffect: vi.fn().mockResolvedValue(undefined)
}));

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

describe('extractor-rules utils', () => {
  it('normalizes legacy JSON-fragment target_fields and never falls back to empty', () => {
    expect(normalizeTargetFields(['["subject"', '"text"', '"html"]'])).toEqual(['subject', 'text', 'html']);
    expect(normalizeTargetFields('["from", "subject"]')).toEqual(['from', 'subject']);
    expect(normalizeTargetFields(['invalid', '""'])).toEqual(['subject', 'text', 'html']);
    expect(normalizeTargetFields([])).toEqual(['subject', 'text', 'html']);
    expect(normalizeTargetFields(['text', 'subject', 'text'])).toEqual(['text', 'subject']);
  });

  it('toggles flags in canonical ims order', () => {
    let flags = '';
    flags = toggleFlag(flags, 's');
    expect(flags).toBe('s');
    flags = toggleFlag(flags, 'i');
    expect(flags).toBe('is');
    flags = toggleFlag(flags, 'm');
    expect(flags).toBe('ims');
    flags = toggleFlag(flags, 'i');
    expect(flags).toBe('ms');
  });

  it('builds safe highlight segments without empty loops', () => {
    const groups = buildHighlightGroups(
      [{ source_field: 'text', value: '482910' }],
      { from: '', subject: '', text: 'Code 482910 ready', html: '' }
    );
    expect(groups).toHaveLength(1);
    expect(groups[0].segments).toEqual([
      { text: 'Code ', matched: false, isFirst: false },
      { text: '482910', matched: true, isFirst: true },
      { text: ' ready', matched: false, isFirst: false }
    ]);
  });
});

const rulesPath = '/api/extractor-rules';
const success = (data: unknown) => Response.json({ success: true, data });
const failure = (error: string) => Response.json({ success: false, error }, { status: 400 });
const order = {
  id: 7,
  owner_id: 9,
  name: 'Dispatch',
  label: 'Order IDs',
  pattern: 'Order ([A-Z]-[0-9]+)',
  enabled: true,
  flags: 'i',
  result_mode: 'capture_group',
  capture_group_index: 1,
  target_fields: ['text'],
  sender_contains: 'shop',
  subject_contains: 'dispatch'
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
    vi.mocked(runDeleteRowsEffect).mockReset().mockResolvedValue(undefined);
    window.history.replaceState(null, '', '/app/extractor-rules');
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
    await act(async () => {
      await new Promise((resolve) => setTimeout(resolve, 0));
    });
  }

  async function render(children: ReactNode) {
    await act(async () => root.render(<QueryClientProvider client={client}>{children}</QueryClientProvider>));
    await settle();
  }

  async function click(selector: string, rootNode: ParentNode = document) {
    const button = rootNode.querySelector<HTMLElement>(selector);
    expect(button, `Expected element for selector: ${selector}`).toBeTruthy();
    await act(async () => button!.click());
    await settle();
  }

  function change(selector: string, value: string, rootNode: ParentNode = document) {
    const input = rootNode.querySelector<HTMLInputElement | HTMLTextAreaElement>(selector);
    expect(input, `Expected input for selector: ${selector}`).toBeTruthy();
    const setter = Object.getOwnPropertyDescriptor(Object.getPrototypeOf(input), 'value')!.set!;
    act(() => {
      setter.call(input, value);
      input!.dispatchEvent(new Event('input', { bubbles: true }));
    });
  }

  it.each(['zh-CN', 'en-US'] as const)('uses the server result for S2 and rejects invalid drafts in %s', async (language) => {
    useAppStore.setState({ language });
    fetchMock
      .mockResolvedValueOnce(success([]))
      .mockResolvedValueOnce(success({ matches: [{ source_field: 'text', value: 'RED' }] }))
      .mockResolvedValueOnce(failure('extractor: invalid pattern'));
    await render(<ExtractorRulesPage />);

    // Open create modal via toolbar primary CTA (which keeps onboarding target)
    await click('[data-onboarding-target="extractor-create"]');
    expect(document.querySelector('.extractor-rule-dialog')).toBeTruthy();

    change('.extractor-rule-dialog .mono-input', 'RED|BLUE');
    change('.extractor-rule-dialog textarea', 'RED BLUE');
    // No preview or recent-emails call before user triggers them
    expect(fetchMock).toHaveBeenCalledTimes(1);

    const previewBtn = '.extractor-rule-dialog .extractor-sandbox .extractor-form-footer button';
    await click(previewBtn);
    const [url, init] = fetchMock.mock.calls[1];
    expect(url).toBe(`${rulesPath}/preview`);
    expect(init.method).toBe('POST');
    expect(JSON.parse(String(init.body))).toMatchObject({
      pattern: 'RED|BLUE',
      result_mode: 'first_match',
      sample: { text: 'RED BLUE' }
    });
    expect(document.querySelectorAll('.extractor-match-chip')).toHaveLength(1);
    expect(document.querySelector('.extractor-match-value')?.textContent).toBe('RED');
    expect(document.querySelector('mark.extractor-highlight')?.textContent).toBe('RED');

    change('.extractor-rule-dialog .mono-input', 'RED(?= )');
    expect(document.querySelector('.extractor-match-value')).toBeNull();

    await click(previewBtn);
    expect(document.querySelector('.extractor-rule-dialog [role="alert"]')?.textContent).toContain(
      language === 'zh-CN' ? '前瞻' : 'Lookaround'
    );
    expect(document.querySelector<HTMLButtonElement>('.extractor-rule-dialog button[type="submit"]')?.disabled).toBe(true);
    expect(fetchMock).toHaveBeenCalledTimes(3);
  });

  it('edits the selected rule without changing custom metadata and sends only enabled when toggling', async () => {
    const globalRule = { ...order, id: 8, owner_id: undefined, name: 'Global' };
    const updated = { ...order, name: 'Shipment' };
    fetchMock
      .mockResolvedValueOnce(success([order, globalRule]))
      .mockResolvedValueOnce(success(updated))
      .mockResolvedValueOnce(success([updated, globalRule]))
      .mockResolvedValueOnce(success({ ...updated, enabled: false }))
      .mockResolvedValueOnce(success([{ ...updated, enabled: false }, globalRule]));
    await render(<ExtractorRulesPage />);

    const tbody = container.querySelector('table tbody')!;
    expect(tbody.querySelectorAll('[role="switch"]')).toHaveLength(1);
    expect(tbody.querySelectorAll('.status-pill')).toHaveLength(1);
    expect(tbody.querySelectorAll('[title="Edit rule"]')).toHaveLength(1);

    await click('table tbody [title="Edit rule"]', container);
    change('.extractor-rule-dialog .extractor-composer input', 'Shipment');
    await click('.extractor-rule-dialog button[type="submit"]');
    await settle();

    const [path, init] = fetchMock.mock.calls[1];
    expect([path, init.method]).toEqual([`${rulesPath}/7`, 'PATCH']);
    const body = JSON.parse(String(init.body));
    expect(body).toMatchObject({
      name: 'Shipment',
      flags: 'i',
      result_mode: 'capture_group',
      capture_group_index: 1,
      target_fields: ['text'],
      sender_contains: 'shop',
      subject_contains: 'dispatch'
    });
    for (const field of ['sample', 'enabled', 'label', 'owner_id', 'id']) {
      expect(body).not.toHaveProperty(field);
    }
    expect(document.querySelector('.extractor-rule-dialog')).toBeNull();

    await click('table tbody [role="switch"]', container);
    await settle();
    expect(fetchMock.mock.calls[3][0]).toBe(`${rulesPath}/7`);
    expect(JSON.parse(String(fetchMock.mock.calls[3][1].body))).toEqual({ enabled: false });
    expect(container.querySelector('table tbody [role="switch"]')?.getAttribute('aria-checked')).toBe('false');
  });

  it('previews a disabled edited rule in disabled state by default, supports simulate enabled, and reflects live enabled state', async () => {
    fetchMock
      .mockResolvedValueOnce(success([{ ...order, enabled: false }]))
      .mockResolvedValueOnce(success({ matches: [] }))
      .mockResolvedValueOnce(success({ matches: [{ source_field: 'text', value: 'A-17' }] }))
      .mockResolvedValueOnce(success(order))
      .mockResolvedValueOnce(success([order]))
      .mockResolvedValueOnce(success({ matches: [{ source_field: 'text', value: 'A-17' }] }));
    await render(<ExtractorRulesPage />);

    await click('table tbody [title="Edit rule"]', container);
    change('.extractor-rule-dialog .extractor-sandbox textarea', 'Order A-17');

    const previewBtn = '.extractor-rule-dialog .extractor-sandbox .extractor-form-footer button';
    await click(previewBtn);

    const before = JSON.parse(String(fetchMock.mock.calls[1][1].body));
    expect(before).toMatchObject({
      enabled: false,
      result_mode: 'capture_group',
      capture_group_index: 1,
      flags: 'i',
      sender_contains: 'shop',
      subject_contains: 'dispatch',
      target_fields: ['text']
    });
    expect(before.sample).toEqual({
      from: 'shop@example.test',
      subject: 'Dispatch notice',
      text: 'Order A-17'
    });
    expect(document.querySelector('.extractor-sandbox-result')?.textContent).toContain('disabled');

    // Toggle "Simulate enabled" inside sandbox to preview as enabled without mutating rule
    await click('.extractor-sim-toggle input[type="checkbox"]');
    expect(document.querySelector('.extractor-sandbox-result')?.textContent).not.toContain('disabled');
    await click(previewBtn);
    const simulated = JSON.parse(String(fetchMock.mock.calls[2][1].body));
    expect(simulated).toEqual({ ...before, enabled: true });
    expect(document.querySelector('.extractor-match-value')?.textContent).toBe('A-17');

    // Close dialog, enable rule via table switch, reopen edit dialog and verify live enabled preview
    await click('.extractor-rule-dialog .modal-close-btn');
    await click('table tbody [role="switch"]', container);
    await click('table tbody [title="Edit rule"]', container);
    expect(document.querySelector('.extractor-sim-toggle')).toBeNull();
    change('.extractor-rule-dialog .extractor-sandbox textarea', 'Order A-17');
    await click(previewBtn);
    const after = JSON.parse(String(fetchMock.mock.calls[5][1].body));
    expect(after).toEqual({ ...before, enabled: true });
    expect(document.querySelector('.extractor-match-value')?.textContent).toBe('A-17');
  });

  it('drops an old preview, keeps an invalid draft and never saves sample text', async () => {
    let finish!: (response: Response) => void;
    fetchMock
      .mockResolvedValueOnce(success([]))
      .mockImplementationOnce(() => new Promise((resolve) => { finish = resolve; }))
      .mockResolvedValueOnce(failure('extractor: invalid flags'));
    await render(<ExtractorRulesPage />);

    await click('[data-onboarding-target="extractor-create"]');
    await click('.extractor-rule-dialog .extractor-sandbox .extractor-form-footer button');
    change('.extractor-rule-dialog .mono-input', 'NEXT');
    await act(async () => finish(success({ matches: [{ source_field: 'text', value: 'OLD' }] })));
    expect(document.querySelector('.extractor-match-value')).toBeNull();

    await click('.extractor-rule-dialog button[type="submit"]');
    expect(document.querySelector<HTMLInputElement>('.extractor-rule-dialog .mono-input')?.value).toBe('NEXT');
    expect(document.querySelector('.extractor-rule-dialog [role="alert"]')?.textContent).toContain('i, m and s');

    const [path, init] = fetchMock.mock.calls[2];
    expect([path, init.method]).toEqual([rulesPath, 'POST']);
    expect(JSON.parse(String(init.body))).not.toHaveProperty('sample');
  });

  it('renders unified 2-row toolbar, stat pills, search/status filtering, and clean empty state with NO duplicate create button', async () => {
    fetchMock.mockResolvedValueOnce(success([]));
    await render(<ExtractorRulesPage />);

    // 2-row quadrant toolbar & stat pills
    expect(container.querySelector('.console-list-toolbar.is-quadrant')).toBeTruthy();
    const statValues = Array.from(container.querySelectorAll('.external-stat-value')).map((el) => el.textContent);
    expect(statValues).toEqual(['0', '0', '0']);

    // Empty state has NO duplicate create button (toolbar has the single primary create button)
    const emptyStage = container.querySelector('.data-table-empty-stage');
    expect(emptyStage).toBeTruthy();
    expect(emptyStage?.querySelectorAll('button')).toHaveLength(0);
    expect(container.querySelectorAll('[data-onboarding-target="extractor-create"]')).toHaveLength(1);

    // Re-render with populated rules to test search, status filter, and filtered empty state reset
    client.clear();
    const disabledRule = {
      ...order,
      id: 11,
      name: 'Invoice Link',
      pattern: 'https://inv\\.example/\\d+',
      enabled: false,
      sender_contains: 'billing@acme.test',
      subject_contains: 'Invoice'
    };
    fetchMock.mockResolvedValueOnce(success([order, disabledRule]));
    await render(<ExtractorRulesPage />);

    expect(Array.from(container.querySelectorAll('.external-stat-value')).map((el) => el.textContent)).toEqual([
      '2',
      '1',
      '1'
    ]);
    expect(container.querySelectorAll('table tbody tr')).toHaveLength(2);

    // Search by sender_contains (Q7 manual submit)
    change('.console-list-toolbar-search input', 'billing@acme.test', container);
    await act(async () => {
      container.querySelector<HTMLFormElement>('.console-list-toolbar-search')?.dispatchEvent(
        new Event('submit', { bubbles: true, cancelable: true })
      );
    });
    await settle();
    expect(container.querySelectorAll('table tbody tr')).toHaveLength(1);
    expect(container.querySelector('.external-toolbar-match-meta')?.textContent).toContain('1 / 2');
    expect(container.querySelector('.console-toolbar-reset')).toBeTruthy();

    // Non-matching search shows Reset button inside filtered empty state (still NO create button)
    change('.console-list-toolbar-search input', 'no-such-rule-xyz', container);
    await act(async () => {
      container.querySelector<HTMLFormElement>('.console-list-toolbar-search')?.dispatchEvent(
        new Event('submit', { bubbles: true, cancelable: true })
      );
    });
    await settle();
    const filteredEmpty = container.querySelector('.data-table-empty-stage');
    expect(filteredEmpty?.querySelectorAll('button')).toHaveLength(1);
    expect(filteredEmpty?.querySelector('button')?.textContent).toBe(enUS.common.reset);

    // Reset restores both rows
    await click('.data-table-empty-stage button', container);
    expect(container.querySelectorAll('table tbody tr')).toHaveLength(2);

    // Status dropdown filter
    await click('.console-toolbar-select button', container);
    const disabledOption = Array.from(document.querySelectorAll<HTMLButtonElement>('[role="option"]')).find((el) =>
      el.textContent?.includes('Disabled')
    );
    expect(disabledOption).toBeTruthy();
    await act(async () => disabledOption!.click());
    await settle();
    expect(container.querySelectorAll('table tbody tr')).toHaveLength(1);
    expect(container.querySelector('table tbody')?.textContent).toContain('Invoice Link');
  });

  it('normalizes legacy JSON-fragment target_fields in table rendering and never renders broken separators', async () => {
    useAppStore.setState({ language: 'zh-CN' });
    const legacyRule = {
      ...order,
      id: 21,
      name: '旧规则',
      result_mode: 'first_match',
      capture_group_index: 0,
      target_fields: ['["subject"', '"text"', '"html"]']
    };
    fetchMock.mockResolvedValueOnce(success([legacyRule]));
    await render(<ExtractorRulesPage />);

    const scopeCell = container.querySelector('table tbody .extractor-scope-cell');
    expect(scopeCell?.textContent).toContain('首条命中');
    expect(scopeCell?.textContent).toContain('主题 · 纯文本 · HTML');
    expect(scopeCell?.textContent).not.toContain('··');
  });

  it('toggles i/m/s flag pills cleanly in canonical order', async () => {
    fetchMock
      .mockResolvedValueOnce(success([]))
      .mockResolvedValueOnce(success({ matches: [] }))
      .mockResolvedValueOnce(success({ matches: [] }));
    await render(<ExtractorRulesPage />);

    await click('[data-onboarding-target="extractor-create"]');
    const btnI = () => document.querySelector<HTMLButtonElement>('.extractor-flag-btn[data-flag="i"]')!;
    const btnM = () => document.querySelector<HTMLButtonElement>('.extractor-flag-btn[data-flag="m"]')!;
    const btnS = () => document.querySelector<HTMLButtonElement>('.extractor-flag-btn[data-flag="s"]')!;

    expect(btnI().getAttribute('aria-pressed')).toBe('false');
    await click('.extractor-flag-btn[data-flag="s"]');
    await click('.extractor-flag-btn[data-flag="i"]');
    await click('.extractor-flag-btn[data-flag="m"]');
    expect(btnI().getAttribute('aria-pressed')).toBe('true');
    expect(btnM().getAttribute('aria-pressed')).toBe('true');
    expect(btnS().getAttribute('aria-pressed')).toBe('true');

    const previewBtn = '.extractor-rule-dialog .extractor-sandbox .extractor-form-footer button';
    await click(previewBtn);
    expect(JSON.parse(String(fetchMock.mock.calls[1][1].body)).flags).toBe('ims');

    await click('.extractor-flag-btn[data-flag="m"]');
    expect(btnM().getAttribute('aria-pressed')).toBe('false');
    await click(previewBtn);
    expect(JSON.parse(String(fetchMock.mock.calls[2][1].body)).flags).toBe('is');
  });

  it('supports bulk enable/disable/delete via BulkActionDock while excluding read-only site rules', async () => {
    const ownedEnabled = { ...order, id: 1, owner_id: 9, name: 'Owned On', enabled: true };
    const ownedDisabled = { ...order, id: 2, owner_id: 9, name: 'Owned Off', enabled: false };
    const siteRule = { ...order, id: 3, owner_id: undefined, name: 'Site Global', enabled: true };

    fetchMock
      // Initial list
      .mockResolvedValueOnce(success([ownedEnabled, ownedDisabled, siteRule]))
      // Bulk enable: only id=2 is disabled
      .mockResolvedValueOnce(success({ ...ownedDisabled, enabled: true }))
      .mockResolvedValueOnce(success([ownedEnabled, { ...ownedDisabled, enabled: true }, siteRule]))
      // Bulk disable: both id=1 and id=2 are enabled
      .mockResolvedValueOnce(success({ ...ownedEnabled, enabled: false }))
      .mockResolvedValueOnce(success({ ...ownedDisabled, enabled: false }))
      .mockResolvedValueOnce(
        success([
          { ...ownedEnabled, enabled: false },
          { ...ownedDisabled, enabled: false },
          siteRule
        ])
      )
      // Bulk delete: only owned id=1 and id=2 deleted
      .mockResolvedValueOnce(success({}))
      .mockResolvedValueOnce(success({}))
      .mockResolvedValueOnce(success([siteRule]));

    await render(<ExtractorRulesPage />);

    const rowCheckboxes = container.querySelectorAll<HTMLInputElement>('table tbody input[type="checkbox"]');
    expect(rowCheckboxes).toHaveLength(3);
    expect(rowCheckboxes[0].disabled).toBe(false);
    expect(rowCheckboxes[1].disabled).toBe(false);
    expect(rowCheckboxes[2].disabled).toBe(true); // Site-wide read-only rule cannot be selected

    // Header select-all selects only the 2 owned rules
    await click('table thead input[type="checkbox"]', container);
    expect(container.querySelector('.bulk-dock-count-num')?.textContent).toBe('2');

    // Bulk Enable -> PATCH only disabled owned rule (id=2), then clears selection
    const dockButtons = () => Array.from(container.querySelectorAll<HTMLButtonElement>('.bulk-dock-btn'));
    const enableBtn = dockButtons().find((btn) => btn.textContent?.includes('Enable'))!;
    expect(enableBtn.disabled).toBe(false);
    await act(async () => enableBtn.click());
    await settle();
    expect(fetchMock.mock.calls[1][0]).toBe(`${rulesPath}/2`);
    expect(JSON.parse(String(fetchMock.mock.calls[1][1].body))).toEqual({ enabled: true });
    expect(container.querySelector('.bulk-dock')).toBeNull();

    // Re-select owned rules before Bulk Disable -> PATCH owned id=1 and id=2, then clears selection
    await click('table thead input[type="checkbox"]', container);
    expect(container.querySelector('.bulk-dock-count-num')?.textContent).toBe('2');
    const disableBtn = dockButtons().find((btn) => btn.textContent?.includes('Disable'))!;
    await act(async () => disableBtn.click());
    await settle();
    expect(fetchMock.mock.calls[3][0]).toBe(`${rulesPath}/1`);
    expect(JSON.parse(String(fetchMock.mock.calls[3][1].body))).toEqual({ enabled: false });
    expect(fetchMock.mock.calls[4][0]).toBe(`${rulesPath}/2`);
    expect(JSON.parse(String(fetchMock.mock.calls[4][1].body))).toEqual({ enabled: false });
    expect(container.querySelector('.bulk-dock')).toBeNull();

    // Re-select owned rules before Bulk Delete -> confirms, deletes ONLY owned rules (never siteRule id=3)
    await click('table thead input[type="checkbox"]', container);
    const deleteBtn = dockButtons().find((btn) => btn.classList.contains('is-danger'))!;
    expect(deleteBtn.textContent).toContain('(2)');
    await act(async () => deleteBtn.click());
    await settle();

    const confirmDialog = document.querySelector('[role="alertdialog"]');
    expect(confirmDialog).toBeTruthy();
    const confirmBtn = Array.from(confirmDialog!.querySelectorAll<HTMLButtonElement>('button')).find(
      (btn) => btn.textContent === enUS.common.delete
    )!;
    await act(async () => confirmBtn.click());
    await settle();

    const deleteCalls = fetchMock.mock.calls.filter(([, init]) => init?.method === 'DELETE');
    expect(deleteCalls.map(([url]) => url)).toEqual([`${rulesPath}/1`, `${rulesPath}/2`]);
    expect(runDeleteRowsEffect).toHaveBeenCalledTimes(1);
    expect(runDeleteRowsEffect).toHaveBeenCalledWith([1, 2], {
      scope: container.querySelector('.console-list-table-box')
    });
    expect(container.querySelector('.bulk-dock')).toBeNull();
  });

  it('clears selection on sort change and after bulk toggle, and restricts selection to visible owned rules', async () => {
    const ruleA = { ...order, id: 101, owner_id: 9, name: 'Alpha', enabled: false };
    const ruleB = { ...order, id: 102, owner_id: 9, name: 'Beta', enabled: true };
    fetchMock
      .mockResolvedValueOnce(success([ruleA, ruleB]))
      .mockResolvedValueOnce(success({ ...ruleA, enabled: true }))
      .mockResolvedValueOnce(success([{ ...ruleA, enabled: true }, ruleB]));

    await render(<ExtractorRulesPage />);

    // 勾选全部当前页规则后点击排序 -> 勾选态清空
    await click('table thead input[type="checkbox"]', container);
    expect(container.querySelector('.bulk-dock-count-num')?.textContent).toBe('2');

    await click('table thead th[data-column-key="name"] button.data-table-sort', container);
    expect(container.querySelector('.bulk-dock')).toBeNull();
    const checkedAfterSort = Array.from(
      container.querySelectorAll<HTMLInputElement>('table tbody input[type="checkbox"]')
    ).filter((input) => input.checked);
    expect(checkedAfterSort).toHaveLength(0);

    // 重新勾选后执行批量启用 -> 成功后清空勾选态
    await click('table thead input[type="checkbox"]', container);
    expect(container.querySelector('.bulk-dock-count-num')?.textContent).toBe('2');
    const enableBtn = Array.from(container.querySelectorAll<HTMLButtonElement>('.bulk-dock-btn')).find((btn) =>
      btn.textContent?.includes('Enable')
    )!;
    await act(async () => enableBtn.click());
    await settle();
    expect(container.querySelector('.bulk-dock')).toBeNull();
  });

  it.each(['zh-CN', 'en-US'] as const)(
    'removes redundant toolbar/row test triggers and distinguishes edit vs site-rule test dialog in %s',
    async (language) => {
      useAppStore.setState({ language });
      const siteRule = { ...order, id: 8, owner_id: undefined, name: 'Global' };
      fetchMock.mockResolvedValueOnce(success([order, siteRule]));
      await render(<ExtractorRulesPage />);

      // 工具栏右侧仅有唯一的「+ 新增规则」主按钮，不再出现重复的「规则试测」按钮
      const toolbarButtons = Array.from(
        container.querySelectorAll<HTMLButtonElement>('.external-toolbar-ops button')
      );
      expect(toolbarButtons).toHaveLength(1);
      expect(toolbarButtons[0].getAttribute('data-onboarding-target')).toBe('extractor-create');
      expect(toolbarButtons[0].textContent).toContain(language === 'zh-CN' ? '新增规则' : 'Add rule');
      expect(toolbarButtons[0].textContent).not.toContain(language === 'zh-CN' ? '规则试测' : 'Test rules');

      // 个人规则行仅渲染「编辑规则 + 删除」，不渲染重复的「试测」按钮
      const ownedRow = container.querySelector<HTMLTableRowElement>('table tbody tr[data-row-key="7"]')!;
      expect(ownedRow).toBeTruthy();
      const ownedActions = Array.from(ownedRow.querySelectorAll<HTMLButtonElement>('.table-actions button'));
      expect(ownedActions.map((btn) => btn.title)).toEqual(
        language === 'zh-CN' ? ['编辑规则', '删除'] : ['Edit rule', 'Delete']
      );

      // 打开个人规则编辑弹窗：清晰说明右侧实时试匹配且不改启停，且无全站只读徽章
      await click('table tbody tr[data-row-key="7"] .table-actions button[title]', container);
      expect(document.querySelector('#extractor-rule-dialog-title')?.textContent).toBe(
        language === 'zh-CN' ? '编辑规则 · Dispatch' : 'Edit rule · Dispatch'
      );
      expect(document.querySelector('#extractor-rule-dialog-desc')?.textContent).toBe(
        language === 'zh-CN'
          ? '修改规则并在右侧实时试匹配；保存前不会影响已生效规则，且不改变启停状态。'
          : 'Edit the rule and test it live on the right; changes do not apply until saved and keep the current enabled state.'
      );
      expect(document.querySelector('.extractor-composer .extractor-card-head .ui-badge-muted')).toBeNull();
      await click('.extractor-rule-dialog .modal-close-btn');

      // 全站只读规则行仅渲染单枚「试测」按钮，无编辑与删除
      const siteRow = container.querySelector<HTMLTableRowElement>('table tbody tr[data-row-key="8"]')!;
      expect(siteRow).toBeTruthy();
      const siteActions = Array.from(siteRow.querySelectorAll<HTMLButtonElement>('.table-actions button'));
      expect(siteActions.map((btn) => btn.title)).toEqual([language === 'zh-CN' ? '试测' : 'Test rule']);

      // 点击全站规则「试测」：打开独立标题、说明与全站只读徽章的弹窗
      await act(async () => siteActions[0].click());
      await settle();
      expect(document.querySelector('#extractor-rule-dialog-title')?.textContent).toBe(
        language === 'zh-CN' ? '全站规则试测 · Global' : 'Test site rule · Global'
      );
      expect(document.querySelector('#extractor-rule-dialog-desc')?.textContent).toBe(
        language === 'zh-CN'
          ? '此为全站只读规则，不可直接修改；可在右侧直接试匹配，或调整参数后另存为个人规则。'
          : 'Read-only site rule. Test it live on the right, or tweak and save as your own rule.'
      );
      expect(document.querySelector('.extractor-composer .extractor-card-head .ui-badge-muted')?.textContent).toBe(
        language === 'zh-CN' ? '全站只读' : 'Site rule'
      );
    }
  );

  it('dissolves the deleted row only after single DELETE succeeds and before refreshing rules', async () => {
    const events: string[] = [];
    let dissolveTargetRow: HTMLElement | null | undefined;
    let dissolveScope: ParentNode | null | undefined;
    let resolveDissolve!: () => void;

    fetchMock
      .mockResolvedValueOnce(success([order]))
      // 首次删除失败：绝不触发消散
      .mockImplementationOnce(async () => {
        events.push('delete-fail');
        return failure('server error');
      })
      // 二次删除成功
      .mockImplementationOnce(async () => {
        events.push('delete-ok');
        return success({});
      })
      // 消散完成后刷新列表
      .mockImplementationOnce(async () => {
        events.push('refresh');
        return success([]);
      });

    vi.mocked(runDeleteRowsEffect).mockImplementationOnce(async (ids, options) => {
      events.push(`dissolve:${ids.join(',')}`);
      dissolveTargetRow = options?.singleTarget;
      dissolveScope = options?.scope;
      await new Promise<void>((resolve) => {
        resolveDissolve = resolve;
      });
    });

    await render(<ExtractorRulesPage />);

    const rowEl = container.querySelector<HTMLTableRowElement>('table tbody tr[data-row-key="7"]')!;
    expect(rowEl).toBeTruthy();

    // 1. 删除失败路径：不触发 runDeleteRowsEffect
    await click('table tbody tr[data-row-key="7"] [title="Delete"]', container);
    const confirmButton = () =>
      Array.from(document.querySelectorAll<HTMLButtonElement>('[role="alertdialog"] button')).find(
        (btn) => btn.textContent === enUS.common.delete
      )!;
    await act(async () => confirmButton().click());
    await settle();
    expect(events).toEqual(['delete-fail']);
    expect(runDeleteRowsEffect).not.toHaveBeenCalled();

    // 2. 删除成功路径：DELETE -> 关闭 ConfirmModal -> runDeleteRowsEffect(row) -> refreshRules
    await act(async () => confirmButton().click());
    await settle();
    expect(events).toEqual(['delete-fail', 'delete-ok', 'dissolve:7']);
    expect(dissolveTargetRow).toBe(rowEl);
    expect(dissolveScope).toBe(container.querySelector('.console-list-table-box'));
    // 刷新必须等待消散完成后才触发
    expect(fetchMock).toHaveBeenCalledTimes(3);

    await act(async () => resolveDissolve());
    await settle();
    expect(events).toEqual(['delete-fail', 'delete-ok', 'dissolve:7', 'refresh']);
    expect(container.querySelector('table tbody tr[data-row-key="7"]')).toBeNull();
  });

  it('passes only succeeded IDs to runDeleteRowsEffect during partial bulk delete failure', async () => {
    const ruleA = { ...order, id: 1, owner_id: 9, name: 'Rule A' };
    const ruleB = { ...order, id: 2, owner_id: 9, name: 'Rule B' };
    fetchMock
      .mockResolvedValueOnce(success([ruleA, ruleB]))
      .mockResolvedValueOnce(success({}))
      .mockResolvedValueOnce(failure('cannot delete'))
      .mockResolvedValueOnce(success([ruleB]));

    await render(<ExtractorRulesPage />);

    await click('table thead input[type="checkbox"]', container);
    const deleteBtn = Array.from(container.querySelectorAll<HTMLButtonElement>('.bulk-dock-btn')).find((btn) =>
      btn.classList.contains('is-danger')
    )!;
    await act(async () => deleteBtn.click());
    await settle();

    const confirmBtn = Array.from(document.querySelectorAll<HTMLButtonElement>('[role="alertdialog"] button')).find(
      (btn) => btn.textContent === enUS.common.delete
    )!;
    await act(async () => confirmBtn.click());
    await settle();

    expect(runDeleteRowsEffect).toHaveBeenCalledTimes(1);
    expect(runDeleteRowsEffect).toHaveBeenCalledWith([1], {
      scope: container.querySelector('.console-list-table-box')
    });
    expect(container.querySelectorAll('table tbody tr')).toHaveLength(1);
  });

  it('lazily loads recent emails on demand and populates sample fields including collapsed HTML badge', async () => {
    useAppStore.setState({ language: 'zh-CN' });
    fetchMock
      .mockResolvedValueOnce(success([]))
      .mockResolvedValueOnce(
        success({
          items: [
            {
              id: 'msg-42',
              recipient: 'box@example.test',
              from_address: 'auth@github.com',
              subject: 'GitHub 登录验证码',
              seen: false,
              preview: '您的验证码是 904812',
              created_at: new Date().toISOString(),
              expires_at: new Date(Date.now() + 3600_000).toISOString()
            }
          ],
          page: 1,
          per_page: 15,
          total: 1,
          total_pages: 1
        })
      )
      .mockResolvedValueOnce(
        success({
          id: 'msg-42',
          recipient: 'box@example.test',
          from_address: 'auth@github.com',
          subject: 'GitHub 登录验证码',
          seen: false,
          text_content: '您的验证码是 904812，5 分钟内有效。',
          html_content: '<p>您的验证码是 <strong>904812</strong></p>',
          created_at: new Date().toISOString(),
          expires_at: new Date(Date.now() + 3600_000).toISOString()
        })
      );

    await render(<ExtractorRulesPage />);

    // 通过工具栏唯一的「+ 新增规则」入口打开含右侧实时试匹配的弹窗
    await click('[data-onboarding-target="extractor-create"]', container);

    // Must NOT fetch /api/emails/recent before user clicks the picker trigger
    expect(fetchMock).toHaveBeenCalledTimes(1);

    const loadRecentBtn = Array.from(
      document.querySelectorAll<HTMLButtonElement>('.extractor-sandbox-tools button')
    ).find((btn) => btn.textContent?.includes('从最近邮件载入'))!;
    await act(async () => loadRecentBtn.click());
    await settle();

    expect(fetchMock.mock.calls[1][0]).toBe('/api/emails/recent?limit=15');
    expect(document.querySelector('.extractor-recent-picker-item')?.textContent).toContain('GitHub 登录验证码');

    // Pick the email -> fetches GET /api/email/msg-42 and populates sample fields
    await click('.extractor-recent-picker-item');
    expect(fetchMock.mock.calls[2][0]).toBe('/api/email/msg-42');
    expect(document.querySelector('.extractor-recent-picker')).toBeNull();

    const sandboxInputs = document.querySelectorAll<HTMLInputElement>('.extractor-sandbox input');
    expect(sandboxInputs[0].value).toBe('auth@github.com');
    expect(sandboxInputs[1].value).toBe('GitHub 登录验证码');
    expect(document.querySelector<HTMLTextAreaElement>('.extractor-sandbox textarea')?.value).toBe(
      '您的验证码是 904812，5 分钟内有效。'
    );

    // HTML section stays collapsed by default, but badge shows loaded content; expanding reveals HTML body
    const htmlBadge = document.querySelector('.extractor-html-badge');
    expect(htmlBadge?.classList.contains('has-content')).toBe(true);
    expect(document.querySelector('.extractor-html-textarea')).toBeNull();

    await click('.extractor-html-toggle');
    expect(document.querySelector<HTMLTextAreaElement>('.extractor-html-textarea')?.value).toBe(
      '<p>您的验证码是 <strong>904812</strong></p>'
    );
  });

  it.each(['zh-CN', 'en-US'] as const)('reads saved matches for the current message in %s and isolates late reads', async (language) => {
    useAppStore.setState({ language });
    let finish!: (response: Response) => void;
    fetchMock
      .mockImplementationOnce(() => new Promise((resolve) => { finish = resolve; }))
      .mockResolvedValueOnce(
        success([{ id: 1, message_id: 'b', rule_name: 'Dispatch', source_field: 'text', value: '<b>A-17</b>' }])
      )
      .mockResolvedValueOnce(failure('private error'))
      .mockResolvedValueOnce(success([]));
    await render(<MessageExtractions messageId="a" />);
    await render(<MessageExtractions messageId="b" />);
    expect(fetchMock.mock.calls[1][0]).toBe('/api/messages/b/extractions');
    await act(async () =>
      finish(success([{ id: 2, message_id: 'a', rule_name: 'Old', source_field: 'html', value: 'OLD' }]))
    );
    expect(container.textContent).toContain(language === 'zh-CN' ? 'Dispatch · 纯文本' : 'Dispatch · Plain text');
    expect(container.textContent).toContain('<b>A-17</b>');
    expect(container.querySelector('b')).toBeNull();
    expect(container.textContent).not.toContain('OLD');
    await render(<MessageExtractions messageId="c" />);
    expect(container.textContent).not.toContain('private error');
    expect(container.textContent).not.toContain('A-17');
    await click('[role="alert"] button', container);
    expect(container.textContent).toContain(language === 'zh-CN' ? '没有已保存' : 'No saved extractions');
  });

  it('disables bulk enable/disable/delete buttons and blocks writes when scopeActionsPaused while keeping clear selection clickable', async () => {
    const ownedEnabled = { ...order, id: 1, owner_id: 9, name: 'Owned On', enabled: true };
    const ownedDisabled = { ...order, id: 2, owner_id: 9, name: 'Owned Off', enabled: false };
    fetchMock.mockResolvedValueOnce(success([ownedEnabled, ownedDisabled]));

    await render(<ExtractorRulesPage />);

    // 先勾选两条个人规则
    await click('table thead input[type="checkbox"]', container);
    expect(container.querySelector('.bulk-dock-count-num')?.textContent).toBe('2');

    // 切入 Q7 缺词降级暂停态（scopeActionsPaused=true）
    await act(async () => {
      window.history.replaceState(null, '', '/app/extractor-rules?has_q=1');
      window.dispatchEvent(new PopStateEvent('popstate'));
    });
    await settle();

    expect(container.querySelector('[data-search-scope-notice="true"]')).toBeTruthy();

    const dock = container.querySelector('.bulk-dock')!;
    expect(dock).toBeTruthy();
    const dockButtons = Array.from(dock.querySelectorAll<HTMLButtonElement>('.bulk-dock-btn'));
    const enableBtn = dockButtons.find((btn) => btn.textContent?.includes('Enable'))!;
    const disableBtn = dockButtons.find((btn) => btn.textContent?.includes('Disable'))!;
    const deleteBtn = dockButtons.find((btn) => btn.classList.contains('is-danger'))!;
    const clearBtn = dock.querySelector<HTMLButtonElement>('.bulk-dock-close')!;

    // 批量启用/停用/删除按钮均禁用，点击不发起任何写请求
    expect(enableBtn.disabled).toBe(true);
    expect(disableBtn.disabled).toBe(true);
    expect(deleteBtn.disabled).toBe(true);
    await act(async () => {
      enableBtn.click();
      disableBtn.click();
      deleteBtn.click();
    });
    await settle();
    expect(fetchMock).toHaveBeenCalledTimes(1);
    expect(document.querySelector('[role="alertdialog"]')).toBeNull();

    // 清空选择按钮仍保持可点击，点击后立即清空勾选
    expect(clearBtn.disabled).toBe(false);
    await act(async () => {
      clearBtn.click();
    });
    await settle();
    expect(container.querySelector('.bulk-dock')).toBeNull();
    expect(fetchMock).toHaveBeenCalledTimes(1);
  });
});
