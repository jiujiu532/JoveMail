import { QueryClient, QueryClientProvider } from '@tanstack/react-query';
import { act } from 'react';
import { createRoot, type Root } from 'react-dom/client';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type { ShareLinkDTO, ShareLinksListResponse } from '../api';
import {
  formatRowsAsCSV,
  formatRowsAsTXT,
  formatRowsForClipboard,
  type ShareResultRow
} from '../features/share-links';
import { copy } from '../lib/clipboard';
import { runDeleteRowsEffect } from '../lib/feedback';
import { queryKeys } from '../lib/queryKeys';
import enUS from '../locales/en-US';
import zhCN from '../locales/zh-CN';
import { useAppStore } from '../store';
import { shareErrorMessage, ShareLinksPage } from './ShareLinksPage';
import { SharedMessagePage } from './SharedMessagePage';

vi.mock('sonner', () => ({ toast: { success: vi.fn(), error: vi.fn(), warning: vi.fn() } }));
vi.mock('../lib/clipboard', () => ({ copy: vi.fn().mockResolvedValue(true) }));
vi.mock('../lib/feedback', () => ({
  notifySuccess: vi.fn(),
  runDeleteEffect: vi.fn().mockResolvedValue(undefined),
  runDeleteRowsEffect: vi.fn().mockResolvedValue(undefined)
}));

describe('shareErrorMessage & share export utils', () => {
  it('maps English API contract errors to Chinese copy', () => {
    expect(shareErrorMessage(new Error('mailbox_id is required'), zhCN)).toBe(zhCN.shareLinks.mailboxIdRequired);
    expect(shareErrorMessage(new Error('remote_connection_id is required'), zhCN)).toBe(
      zhCN.shareLinks.remoteConnectionIdRequired
    );
    expect(shareErrorMessage(new Error('remote connection not found'), zhCN)).toBe(
      zhCN.shareLinks.remoteConnectionNotFound
    );
    expect(shareErrorMessage(new Error('pool connections cannot be shared'), zhCN)).toBe(
      zhCN.shareLinks.poolConnectionUnsupported
    );
    expect(shareErrorMessage(new Error('mailbox not found'), zhCN)).toBe(zhCN.shareLinks.mailboxNotFound);
    expect(shareErrorMessage(new Error('mailbox access denied'), zhCN)).toBe(zhCN.shareLinks.mailboxAccessDenied);
    expect(shareErrorMessage(new Error('unsupported resource_type'), zhCN)).toBe(zhCN.shareLinks.unsupportedResource);
    expect(shareErrorMessage(new Error('only mailbox and remote_connection sharing is supported'), zhCN)).toBe(
      zhCN.shareLinks.unsupportedResource
    );
    expect(shareErrorMessage(new Error('message_id is no longer supported for share creation'), zhCN)).toBe(
      zhCN.shareLinks.messageShareUnsupported
    );
    expect(shareErrorMessage(new Error('invalid json'), zhCN)).toBe(zhCN.shareLinks.invalidJSON);
    expect(shareErrorMessage(new Error('expires_at must be an RFC3339 time'), zhCN)).toBe(zhCN.shareLinks.expiresAtInvalid);
    expect(shareErrorMessage(new Error('expires_at must be in the future'), zhCN)).toBe(zhCN.shareLinks.expiresAtPast);
    expect(shareErrorMessage(new Error('access_key must be 4-32 non-whitespace characters'), zhCN)).toBe(
      zhCN.shareLinks.accessKeyInvalid
    );
    expect(shareErrorMessage(new Error('note must be 100 characters or fewer'), zhCN)).toBe(
      zhCN.shareLinks.noteTooLong
    );
    expect(shareErrorMessage(new Error('ids exceed max bulk size of 100'), zhCN)).toBe(zhCN.shareLinks.batchTooMany);
  });

  it('maps the same English contract to English copy', () => {
    expect(shareErrorMessage(new Error('mailbox_id is required'), enUS)).toBe(enUS.shareLinks.mailboxIdRequired);
    expect(shareErrorMessage(new Error('remote_connection_id is required'), enUS)).toBe(
      enUS.shareLinks.remoteConnectionIdRequired
    );
    expect(shareErrorMessage(new Error('invalid json'), enUS)).toBe(enUS.shareLinks.invalidJSON);
  });

  it('falls back to createFailed when the error has no message and keeps unknown messages', () => {
    expect(shareErrorMessage(new Error(''), zhCN)).toBe(zhCN.shareLinks.createFailed);
    expect(shareErrorMessage({}, enUS)).toBe(enUS.shareLinks.createFailed);
    expect(shareErrorMessage(new Error('rate limited'), zhCN)).toBe('rate limited');
  });

  it('formats clipboard, TXT, and safe BOM CSV outputs cleanly', () => {
    const rows: ShareResultRow[] = [
      {
        id: 1,
        resourceType: 'mailbox',
        target: 'a@example.com',
        note: '=SUM(A1), "VIP"',
        directUrl: 'https://mail.test/share/t1#key=ABCD1234',
        pureUrl: 'https://mail.test/share/t1',
        accessKey: 'ABCD1234',
        keySet: true,
        recoverable: true
      },
      {
        id: 2,
        resourceType: 'remote_connection',
        target: 'b@outlook.com',
        note: '',
        directUrl: 'https://mail.test/share/t2',
        pureUrl: 'https://mail.test/share/t2',
        accessKey: '',
        keySet: false,
        recoverable: true
      }
    ];

    expect(formatRowsForClipboard([rows[0]])).toBe('https://mail.test/share/t1#key=ABCD1234');
    expect(formatRowsForClipboard(rows)).toBe(
      'a@example.com  https://mail.test/share/t1#key=ABCD1234\nb@outlook.com  https://mail.test/share/t2'
    );
    expect(formatRowsAsTXT(rows, '免提取码')).toBe(
      'a@example.com\thttps://mail.test/share/t1#key=ABCD1234\tABCD1234\nb@outlook.com\thttps://mail.test/share/t2\t免提取码'
    );

    const csv = formatRowsAsCSV(rows, zhCN, true);
    expect(csv.startsWith('\uFEFF目标邮箱,类型,备注,直达链接,纯网址,提取码,过期时间\r\n')).toBe(true);
    // 防 CSV 公式注入并正确转义引号与逗号
    expect(csv).toContain(`"'=SUM(A1), ""VIP"""`);
  });
});

type RecordedRequest = {
  method: string;
  url: string;
  body?: unknown;
};

const SAMPLE_ITEMS: ShareLinkDTO[] = [
  {
    id: 11,
    resource_type: 'mailbox',
    mailbox_id: 101,
    mailbox_email: 'alice@example.com',
    note: '发给客户 A 查验证码',
    can_copy: true,
    token_prefix: 'share-jovemail-aaaa1111',
    key_set: true,
    expires_at: '2099-05-01T12:00:00Z',
    access_count: 14,
    last_accessed_at: new Date(Date.now() - 3 * 60 * 1000).toISOString(),
    created_at: '2026-12-01T00:00:00Z',
    updated_at: '2026-12-01T00:00:00Z'
  },
  {
    id: 12,
    resource_type: 'remote_connection',
    remote_connection_id: 201,
    remote_connection_address: 'work@outlook.com',
    remote_connection: {
      id: 201,
      address: 'work@outlook.com',
      provider_kind: 'microsoft_graph',
      display_name: 'Work Outlook'
    },
    can_copy: false,
    token_prefix: 'share-jovemail-bbbb2222',
    key_set: false,
    expires_at: '2020-01-01T00:00:00Z',
    access_count: 0,
    created_at: '2026-12-02T00:00:00Z',
    updated_at: '2026-12-02T00:00:00Z'
  }
];

const SAMPLE_SUMMARY = {
  total: 12,
  active: 8,
  inactive: 4,
  total_accesses: 95,
  key_set: 10
};

describe('ShareLinksPage', () => {
  let client: QueryClient;
  let container: HTMLDivElement;
  let root: Root;
  let requests: RecordedRequest[];

  beforeEach(() => {
    vi.stubGlobal('IS_REACT_ACT_ENVIRONMENT', true);
    vi.mocked(copy).mockClear();
    vi.mocked(runDeleteRowsEffect).mockClear().mockResolvedValue(undefined);
    useAppStore.setState({ language: 'zh-CN' });
    window.history.replaceState(null, '', '/#/share-links');
    requests = [];
    client = new QueryClient({ defaultOptions: { queries: { retry: false } } });
    client.setQueryData(queryKeys.mailPlanes, {
      domain_enabled: true,
      advanced_enabled: true,
      families: [
        { family: 'outlook', sell_enabled: true, bind_enabled: true, reclaim_hours: 24 },
        { family: 'gmail', sell_enabled: false, bind_enabled: true, reclaim_hours: 0 }
      ]
    });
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

  function installFetchMock(
    override?: (req: RecordedRequest) => Response | undefined
  ) {
    vi.stubGlobal(
      'fetch',
      vi.fn(async (input: RequestInfo | URL, init?: RequestInit) => {
        const url = typeof input === 'string' ? input : input.toString();
        const method = (init?.method || 'GET').toUpperCase();
        const body = typeof init?.body === 'string' ? JSON.parse(init.body) : undefined;
        const recorded: RecordedRequest = { method, url, body };
        requests.push(recorded);

        const custom = override?.(recorded);
        if (custom) return custom;

        const ok = (data: unknown) => Response.json({ success: true, data });

        if (method === 'GET' && url.startsWith('/api/share-links?')) {
          const parsed = new URL(url, 'http://localhost');
          const page = Number(parsed.searchParams.get('page') || '1');
          const perPage = Number(parsed.searchParams.get('per_page') || '10');
          const q = (parsed.searchParams.get('q') || '').trim().toLowerCase();
          const resourceType = parsed.searchParams.get('resource_type') || 'all';
          const status = parsed.searchParams.get('status') || 'all';

          let items = [...SAMPLE_ITEMS];
          if (resourceType !== 'all') {
            items = items.filter((item) => item.resource_type === resourceType);
          }
          if (status === 'active') {
            items = items.filter((item) => item.id === 11);
          } else if (status === 'inactive') {
            items = items.filter((item) => item.id === 12);
          }
          if (q) {
            items = items.filter((item) =>
              (item.mailbox_email || item.remote_connection?.address || '').toLowerCase().includes(q) ||
              (item.note || '').toLowerCase().includes(q) ||
              item.token_prefix.toLowerCase().includes(q)
            );
          }

          const payload: ShareLinksListResponse = {
            items,
            page,
            per_page: perPage,
            total: q || resourceType !== 'all' || status !== 'all' ? items.length : 12,
            total_pages: q || resourceType !== 'all' || status !== 'all' ? 1 : 2,
            summary: SAMPLE_SUMMARY
          };
          return ok(payload);
        }

        if (method === 'POST' && url === '/api/share-links/reveal') {
          const ids = ((body as { ids?: number[] })?.ids ?? []);
          const items = ids.map((id) => {
            if (id === 11) {
              return {
                id: 11,
                resource_type: 'mailbox',
                mailbox_id: 101,
                mailbox_email: 'alice@example.com',
                note: '发给客户 A 查验证码',
                token_prefix: 'share-jovemail-aaaa1111',
                key_set: true,
                expires_at: '2099-05-01T12:00:00Z',
                share_url: 'http://localhost/share/share-jovemail-full11',
                access_url: 'http://localhost/share/share-jovemail-full11#key=A1B2C3D4',
                access_key: 'A1B2C3D4',
                recoverable: true
              };
            }
            return {
              id,
              resource_type: 'remote_connection',
              remote_connection_id: 201,
              remote_connection_address: 'work@outlook.com',
              token_prefix: 'share-jovemail-bbbb2222',
              key_set: false,
              recoverable: false
            };
          });
          const unrecoverableCount = items.filter((item) => !item.recoverable).length;
          return ok({ items, unrecoverable_count: unrecoverableCount });
        }

        if (method === 'POST' && url === '/api/share-links/bulk-delete') {
          const deleted = (body as { inactive_only?: boolean; ids?: number[] })?.inactive_only
            ? 4
            : ((body as { ids?: number[] })?.ids?.length ?? 0);
          return ok({ deleted });
        }

        if (method === 'PATCH' && url.startsWith('/api/share-links/')) {
          const id = Number(url.split('/').pop());
          const existing = SAMPLE_ITEMS.find((item) => item.id === id) || SAMPLE_ITEMS[0];
          const patch = body as {
            expires_at?: string;
            note?: string;
            access_key_mode?: string;
            access_key?: string;
          };
          const nextKey =
            patch.access_key_mode === 'auto'
              ? 'NEW8CHAR'
              : patch.access_key_mode === 'custom'
                ? patch.access_key
                : undefined;
          return ok({
            ...existing,
            note: patch.note !== undefined ? patch.note : existing.note,
            expires_at: patch.expires_at !== undefined ? patch.expires_at || undefined : existing.expires_at,
            key_set: patch.access_key_mode === 'none' ? false : patch.access_key_mode ? true : existing.key_set,
            access_key: nextKey
          });
        }

        if (method === 'POST' && url.endsWith('/rotate-token')) {
          return ok({
            ...SAMPLE_ITEMS[0],
            can_copy: true,
            token: 'share-jovemail-newtoken123',
            access_key: 'ROT8KEY9',
            share_url: 'http://localhost/share/share-jovemail-newtoken123',
            access_url: 'http://localhost/share/share-jovemail-newtoken123#key=ROT8KEY9'
          });
        }

        if (method === 'GET' && url.startsWith('/api/mailboxes?')) {
          const parsed = new URL(url, 'http://localhost');
          const page = Number(parsed.searchParams.get('page') || '1');
          if (page === 2) {
            return ok({
              items: [
                { id: 103, email: 'carol@example.com', message_count: 5 }
              ],
              page: 2,
              per_page: 20,
              total: 3,
              total_pages: 2
            });
          }
          return ok({
            items: [
              { id: 101, email: 'alice@example.com', message_count: 12 },
              { id: 102, email: 'bob@example.com', message_count: 0 }
            ],
            page: 1,
            per_page: 20,
            total: 3,
            total_pages: 2
          });
        }

        if (method === 'GET' && url.startsWith('/api/remote-connections?family=outlook')) {
          return ok([
            {
              id: 201,
              access_mode: 'self_bound',
              provider_kind: 'microsoft_graph',
              address: 'work@outlook.com',
              display_name: 'Work Outlook',
              status: 'healthy'
            },
            {
              id: 202,
              access_mode: 'pool',
              provider_kind: 'microsoft_graph',
              address: 'rented-pool@outlook.com',
              status: 'healthy'
            }
          ]);
        }

        if (method === 'GET' && url.startsWith('/api/remote-connections?family=gmail')) {
          return ok([
            {
              id: 203,
              access_mode: 'self_bound',
              provider_kind: 'gmail_imap',
              address: 'personal@gmail.com',
              display_name: 'Personal Gmail',
              status: 'healthy'
            }
          ]);
        }

        if (method === 'POST' && url === '/api/share-links') {
          const payload = body as {
            resource_type: string;
            remote_connection_id?: number;
            mailbox_id?: number;
            access_key_mode?: string;
            access_key?: string;
            note?: string;
          };
          const noKey = payload.access_key_mode === 'none';
          const resolvedKey = noKey ? undefined : (payload.access_key || 'ABCD1234');
          return ok({
            id: 99,
            resource_type: payload.resource_type,
            remote_connection_id: payload.remote_connection_id,
            mailbox_id: payload.mailbox_id,
            note: payload.note,
            can_copy: true,
            token_prefix: 'share-jovemail-created99',
            token: 'share-jovemail-created99full',
            access_key: resolvedKey,
            share_url: 'http://localhost/share/share-jovemail-created99full',
            access_url: resolvedKey
              ? `http://localhost/share/share-jovemail-created99full#key=${resolvedKey}`
              : 'http://localhost/share/share-jovemail-created99full',
            key_set: !noKey,
            access_count: 0,
            created_at: '2026-12-22T00:00:00Z',
            updated_at: '2026-12-22T00:00:00Z'
          });
        }

        if (method === 'POST' && url === '/api/share-links/bulk-create') {
          const payload = body as {
            resource_type: 'mailbox' | 'remote_connection';
            mailbox_ids?: number[];
            remote_connection_ids?: number[];
            access_key_mode: string;
            access_key?: string;
            note?: string;
          };
          const ids = payload.resource_type === 'mailbox'
            ? (payload.mailbox_ids ?? [])
            : (payload.remote_connection_ids ?? []);
          const items = ids.map((targetId, index) => {
            const noKey = payload.access_key_mode === 'none';
            const key = noKey ? undefined : (payload.access_key || `KEY0000${index + 1}`);
            return {
              id: 300 + index,
              resource_type: payload.resource_type,
              mailbox_id: payload.resource_type === 'mailbox' ? targetId : undefined,
              mailbox_email: payload.resource_type === 'mailbox' ? `user${targetId}@example.com` : undefined,
              remote_connection_id: payload.resource_type === 'remote_connection' ? targetId : undefined,
              remote_connection_address: payload.resource_type === 'remote_connection' ? `remote${targetId}@outlook.com` : undefined,
              note: payload.note,
              can_copy: true,
              token_prefix: `share-jovemail-batch${index}`,
              share_url: `http://localhost/share/batch-${targetId}`,
              access_url: key
                ? `http://localhost/share/batch-${targetId}#key=${key}`
                : `http://localhost/share/batch-${targetId}`,
              access_key: key,
              key_set: !noKey,
              access_count: 0,
              created_at: '2026-12-22T00:00:00Z',
              updated_at: '2026-12-22T00:00:00Z'
            };
          });
          return ok({
            items,
            failed: [],
            created_count: items.length,
            failed_count: 0
          });
        }

        return ok({});
      })
    );
  }

  async function renderPage() {
    await act(async () => {
      root.render(
        <QueryClientProvider client={client}>
          <ShareLinksPage />
        </QueryClientProvider>
      );
    });
    await flush();
  }

  async function flush() {
    await act(async () => {
      await new Promise((resolve) => setTimeout(resolve, 15));
    });
  }

  async function clickButton(matcher: string | RegExp, scope: ParentNode = document) {
    const candidates = Array.from(scope.querySelectorAll<HTMLElement>('button,[role="option"],[role="tab"],[role="radio"]'));
    const target = candidates.find((el) => {
      const label = el.textContent?.trim() || '';
      const title = el.getAttribute('title') || '';
      const aria = el.getAttribute('aria-label') || '';
      if (typeof matcher === 'string') {
        return label === matcher || title === matcher || aria === matcher;
      }
      return matcher.test(label) || matcher.test(title) || matcher.test(aria);
    });
    expect(target, `button matching ${String(matcher)}`).toBeTruthy();
    await act(async () => {
      target!.click();
    });
    await flush();
  }

  async function setInputValue(input: HTMLInputElement, value: string) {
    await act(async () => {
      Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, 'value')!.set!.call(input, value);
      input.dispatchEvent(new Event('input', { bubbles: true }));
    });
    await flush();
  }

  it('renders 7 clean columns with target note, merged visit stats, 4 row actions, and read-only stat pills', async () => {
    installFetchMock();
    await renderPage();

    expect(container.querySelector('.table-summary-strip')).toBeNull();

    // Row 2 只读统计胶囊
    const row2 = container.querySelector('.external-toolbar-row-secondary')!;
    expect(row2.querySelectorAll('.external-stat-pill button').length).toBe(0);
    const pillTexts = Array.from(row2.querySelectorAll('.external-stat-pill')).map((el) => el.textContent?.trim());
    expect(pillTexts).toEqual(['全部12', '生效中8', '已失效4', '累计访问95']);

    // 7 列精简表头
    const headers = Array.from(container.querySelectorAll('thead th')).map((th) => th.textContent?.trim());
    expect(headers).toEqual(['', '分享目标', '状态', '提取码', '过期时间', '访问统计', '操作']);

    // 备注展示、合并访问统计、提取码标签
    expect(container.querySelector('.share-target-note')?.textContent).toBe('发给客户 A 查验证码');
    const accessCells = Array.from(container.querySelectorAll('.share-access-stats')).map((el) => el.textContent?.trim());
    expect(accessCells[0]).toMatch(/^14 次 · /);
    expect(accessCells[1]).toBe('0 次');
    expect(container.textContent).toContain('已启用');
    expect(container.textContent).toContain('免提取码');

    // 每行固定 4 个操作按钮
    const row1Actions = container.querySelector('[data-share-link-id="11"]')!;
    const row1Buttons = Array.from(row1Actions.querySelectorAll('button'));
    expect(row1Buttons).toHaveLength(4);
    expect(row1Buttons.map((btn) => btn.getAttribute('title'))).toEqual(['复制链接', '编辑', '访问记录', '删除']);
  });

  it('reveals and copies direct link on can_copy=true row and disables legacy can_copy=false row with hint', async () => {
    installFetchMock();
    await renderPage();

    const row1Actions = container.querySelector('[data-share-link-id="11"]')!;
    const row2Actions = container.querySelector('[data-share-link-id="12"]')!;

    // 历史无副本链接禁用复制并带清晰提示
    const legacyCopyBtn = row2Actions.querySelector<HTMLButtonElement>('button')!;
    expect(legacyCopyBtn.disabled).toBe(true);
    expect(legacyCopyBtn.getAttribute('title')).toBe(zhCN.shareLinks.copyDisabledLegacy);

    // 可复制链接点击后调 POST /api/share-links/reveal 并复制直达链接
    await clickButton('复制链接', row1Actions);
    await vi.waitFor(() => {
      const revealReq = requests.find((r) => r.method === 'POST' && r.url === '/api/share-links/reveal');
      expect(revealReq).toBeTruthy();
      expect(revealReq?.body).toEqual({ ids: [11] });
    });
    expect(copy).toHaveBeenCalledWith(
      'http://localhost/share/share-jovemail-full11#key=A1B2C3D4',
      expect.objectContaining({ toastMessage: zhCN.shareLinks.linkCopiedToast })
    );
  });

  it('supports domain mailbox multi-select across pages, access key modes, note, single POST and bulk POST with result dialog', async () => {
    installFetchMock();
    await renderPage();

    // 打开创建弹窗
    await clickButton('创建分享');
    const dialog = document.querySelector('.share-link-create-dialog')!;
    expect(dialog).toBeTruthy();

    // 不再使用 .inbox-scroll-list，也不再出现手动 mailbox ID 输入
    expect(dialog.querySelector('.inbox-scroll-list')).toBeNull();
    expect(dialog.querySelector('.share-picker-list')).toBeTruthy();
    expect(dialog.textContent).not.toContain('手动填写 mailbox ID');

    // 默认选中随机 8 位短码
    const autoTab = dialog.querySelector('[role="tab"][data-segmented-tab-value="auto"]');
    expect(autoTab?.getAttribute('aria-selected')).toBe('true');

    // 第 1 页渲染域名邮箱并勾选 alice
    await vi.waitFor(() => {
      expect(dialog.textContent).toContain('alice@example.com');
    });
    const aliceCheckbox = Array.from(dialog.querySelectorAll<HTMLInputElement>('.share-picker-item input[type="checkbox"]'))[0];
    await act(async () => {
      aliceCheckbox.click();
    });
    await flush();

    // 切换到「自定义提取码」并输入有效提取码 + 备注，单选提交走 POST /api/share-links
    await clickButton('自定义提取码', dialog);
    const customKeyInput = dialog.querySelector<HTMLInputElement>('input[aria-label="自定义提取码"]')!;
    await setInputValue(customKeyInput, 'MyKey888');
    const noteInput = dialog.querySelector<HTMLInputElement>('#share-create-note')!;
    await setInputValue(noteInput, '交付给客户 B');
    await clickButton('创建', dialog);

    await vi.waitFor(() => {
      const call = requests.find((r) => r.method === 'POST' && r.url === '/api/share-links');
      expect(call).toBeTruthy();
      expect(call?.body).toEqual({
        resource_type: 'mailbox',
        mailbox_id: 101,
        access_key_mode: 'custom',
        access_key: 'MyKey888',
        note: '交付给客户 B'
      });
    });

    // 一次性回执卡展示直达链接和自定义提取码
    const card = container.querySelector('.one-time-secret-card')!;
    expect(card).toBeTruthy();
    const codes = Array.from(card.querySelectorAll('code')).map((el) => el.textContent);
    expect(codes[0]).toContain('#key=MyKey888');
    expect(codes[1]).toBe('MyKey888');

    // 再次打开创建弹窗：测试跨页多选 + 无需提取码 + 批量创建弹出结果弹窗
    requests.length = 0;
    await clickButton('创建分享');
    const batchDialog = document.querySelector('.share-link-create-dialog')!;
    await vi.waitFor(() => {
      expect(batchDialog.textContent).toContain('alice@example.com');
    });
    const p1Checkboxes = Array.from(batchDialog.querySelectorAll<HTMLInputElement>('.share-picker-item input[type="checkbox"]'));
    await act(async () => {
      p1Checkboxes[0].click();
    });
    await flush();

    // 翻到第 2 页并勾选 carol，验证第 1 页已选被保留
    await clickButton('下一页', batchDialog);
    await vi.waitFor(() => {
      expect(batchDialog.textContent).toContain('carol@example.com');
    });
    const p2Checkbox = batchDialog.querySelector<HTMLInputElement>('.share-picker-item input[type="checkbox"]')!;
    await act(async () => {
      p2Checkbox.click();
    });
    await flush();

    // 切换为「无需提取码」，提交按钮动态变为「批量创建 (2)」
    await clickButton('无需提取码', batchDialog);
    expect(batchDialog.textContent).toContain('批量创建时全部链接均免提取码');
    await clickButton('批量创建 (2)', batchDialog);

    await vi.waitFor(() => {
      const bulkCall = requests.find((r) => r.method === 'POST' && r.url === '/api/share-links/bulk-create');
      expect(bulkCall).toBeTruthy();
      expect(bulkCall?.body).toEqual({
        resource_type: 'mailbox',
        mailbox_ids: [101, 103],
        access_key_mode: 'none'
      });
    });

    // 弹出批量结果弹窗，展示 2 条结果、免提取码标签及一键复制全部按钮
    const resultDialog = document.querySelector('.share-batch-result-dialog')!;
    expect(resultDialog).toBeTruthy();
    expect(resultDialog.textContent).toContain('已创建 2 条分享链接');
    expect(resultDialog.querySelectorAll('.share-batch-result-row')).toHaveLength(2);
    await clickButton('一键复制全部', resultDialog);
    expect(copy).toHaveBeenCalledWith(
      'user101@example.com  http://localhost/share/batch-101\nuser103@example.com  http://localhost/share/batch-103',
      expect.any(Object)
    );
  });

  it('creates keyless single external mailbox share and renders keyless OneTimeLinkCard', async () => {
    installFetchMock();
    await renderPage();

    await clickButton('创建分享');
    const dialog = document.querySelector('.share-link-create-dialog')!;
    await clickButton('外部邮箱', dialog);

    await vi.waitFor(() => {
      expect(dialog.textContent).toContain('work@outlook.com');
      expect(dialog.textContent).toContain('personal@gmail.com');
    });
    // 号池账号不出现
    expect(dialog.textContent).not.toContain('rented-pool@outlook.com');

    const firstRemoteCheckbox = dialog.querySelector<HTMLInputElement>('.share-picker-item input[type="checkbox"]')!;
    await act(async () => {
      firstRemoteCheckbox.click();
    });
    await clickButton('无需提取码', dialog);
    await clickButton('创建', dialog);

    await vi.waitFor(() => {
      const call = requests.find((r) => r.method === 'POST' && r.url === '/api/share-links');
      expect(call?.body).toEqual({
        resource_type: 'remote_connection',
        remote_connection_id: 201,
        access_key_mode: 'none'
      });
    });

    const card = container.querySelector('.one-time-secret-card')!;
    expect(card.textContent).toContain('直达链接（免提取码）');
    expect(card.querySelectorAll('code')).toHaveLength(1);
  });

  it('edits note, expiry, access key mode via PATCH and rotates share URL via inline confirm', async () => {
    installFetchMock();
    await renderPage();

    const row1Actions = container.querySelector('[data-share-link-id="11"]')!;
    await clickButton('编辑', row1Actions);

    const dialog = document.querySelector('.share-edit-dialog')!;
    expect(dialog).toBeTruthy();

    const noteInput = dialog.querySelector<HTMLInputElement>('#share-edit-note')!;
    expect(noteInput.value).toBe('发给客户 A 查验证码');
    await setInputValue(noteInput, '已交接给客户 C');
    await clickButton('永不过期', dialog);
    await clickButton('关闭提取码（免密）', dialog);
    await clickButton('保存更改', dialog);

    await vi.waitFor(() => {
      const patchCall = requests.find((r) => r.method === 'PATCH' && r.url === '/api/share-links/11');
      expect(patchCall).toBeTruthy();
      expect(patchCall?.body).toEqual({
        expires_at: '',
        note: '已交接给客户 C',
        access_key_mode: 'none'
      });
    });

    // 再次打开编辑弹窗，测试低频「更换访问网址」内联确认走 rotate-token
    requests.length = 0;
    await clickButton('编辑', row1Actions);
    const dialog2 = document.querySelector('.share-edit-dialog')!;
    await clickButton('更换访问网址', dialog2);
    expect(dialog2.textContent).toContain('换新后旧网址立即作废，确认更换？');
    await clickButton('确认更换', dialog2);

    await vi.waitFor(() => {
      expect(requests.some((r) => r.method === 'POST' && r.url === '/api/share-links/11/rotate-token')).toBe(true);
    });
    const card = container.querySelector('.one-time-secret-card')!;
    expect(card.textContent).toContain('ROT8KEY9');
  });

  it('supports export via reveal and bulk delete in BulkActionDock without redundant bulk copy', async () => {
    installFetchMock();
    await renderPage();

    const checkboxes = Array.from(container.querySelectorAll<HTMLInputElement>('tbody input[type="checkbox"]'));
    await act(async () => {
      checkboxes[0].click();
      checkboxes[1].click();
    });

    const dock = document.querySelector('.bulk-dock')!;
    expect(dock).toBeTruthy();
    expect(dock.textContent).not.toContain('批量复制');

    // 导出 -> 调 reveal 并打开 BatchShareResultDialog (mode=export)
    await clickButton('导出', dock);
    await vi.waitFor(() => {
      const revealReq = requests.find((r) => r.method === 'POST' && r.url === '/api/share-links/reveal');
      expect(revealReq?.body).toEqual({ ids: [11, 12] });
      const exportDialog = document.querySelector('.share-batch-result-dialog');
      expect(exportDialog).toBeTruthy();
      expect(exportDialog?.textContent).toContain('导出已选分享链接（1 条）');
      expect(exportDialog?.textContent).toContain('另有 1 条历史链接未保存副本');
    });
    await clickButton(zhCN.common.close, document.querySelector('.share-batch-result-dialog')!);

    // 删除 -> 调 bulk-delete
    await clickButton('删除 (2)', dock);
    const confirmDialog = document.querySelector('[role="alertdialog"]')!;
    await clickButton('删除', confirmDialog);
    await vi.waitFor(() => {
      const call = requests.find((r) => r.method === 'POST' && r.url === '/api/share-links/bulk-delete');
      expect(call?.body).toEqual({ ids: [11, 12] });
    });
  });

  it('sends backend q, resource_type, and status filters and cleans inactive links', async () => {
    installFetchMock();
    await renderPage();

    const searchInput = container.querySelector<HTMLInputElement>('input[type="search"]')!;
    expect(searchInput.placeholder).toContain('备注');
    await setInputValue(searchInput, '客户 A');
    await act(async () => {
      searchInput.form?.dispatchEvent(new Event('submit', { bubbles: true, cancelable: true }));
    });
    await vi.waitFor(() => {
      expect(requests.some((r) => r.method === 'GET' && r.url.includes('q='))).toBe(true);
    });

    await clickButton('重置');
    await clickButton('清理已失效 (4)');
    const confirmDialog = document.querySelector('[role="alertdialog"]')!;
    await clickButton('清理已失效', confirmDialog);

    await vi.waitFor(() => {
      const call = requests.find((r) => r.method === 'POST' && r.url === '/api/share-links/bulk-delete');
      expect(call?.body).toEqual({ inactive_only: true });
    });
  });

  it('renders only row checkbox in mobile cards without duplicating header select-all checkbox', async () => {
    installFetchMock();
    await renderPage();

    const mobileCards = Array.from(container.querySelectorAll<HTMLElement>('.data-table-mobile-list .data-table-mobile-card'));
    expect(mobileCards).toHaveLength(SAMPLE_ITEMS.length);

    for (const card of mobileCards) {
      const checkboxes = Array.from(card.querySelectorAll<HTMLInputElement>('input[type="checkbox"]'));
      expect(checkboxes).toHaveLength(1);
      expect(card.querySelector('input[aria-label="全选分享链接"]')).toBeNull();
      expect(card.querySelector('.data-table-mobile-card-badges input[type="checkbox"]')).toBeTruthy();
      expect(card.querySelector('.data-table-mobile-card-fields input[type="checkbox"]')).toBeNull();
    }
  });

  it('locks row actions during single-delete dissolve animation, strips deleted ID from selection, and scopes effect to table box', async () => {
    installFetchMock();
    let resolveDissolve!: () => void;
    let capturedScope: ParentNode | null | undefined;
    vi.mocked(runDeleteRowsEffect).mockImplementationOnce(async (_ids, options) => {
      capturedScope = options?.scope;
      await new Promise<void>((resolve) => {
        resolveDissolve = resolve;
      });
    });

    await renderPage();

    // 勾选两条记录，验证 BulkActionDock 计数为 2
    const rowCheckboxes = Array.from(container.querySelectorAll<HTMLInputElement>('tbody input[type="checkbox"]'));
    await act(async () => {
      rowCheckboxes[0].click();
      rowCheckboxes[1].click();
    });
    expect(document.querySelector('.bulk-dock-count-num')?.textContent).toBe('2');

    // 点击第 1 行的删除并确认
    const row1Actions = container.querySelector('[data-share-link-id="11"]')!;
    await clickButton('删除', row1Actions);
    const confirmDialog = document.querySelector('[role="alertdialog"]')!;
    await clickButton('删除', confirmDialog);

    // 400ms 消散动画期间：已删操作立即清空勾选态，该行勾选框与全部 4 个操作按钮均禁用，且 scope 指向当前表格容器
    await vi.waitFor(() => {
      expect(requests.some((r) => r.method === 'DELETE' && r.url === '/api/share-links/11')).toBe(true);
      expect(runDeleteRowsEffect).toHaveBeenCalledTimes(1);
    });
    expect(capturedScope).toBe(container.querySelector('.console-list-table-box'));
    expect(document.querySelector('.bulk-dock')).toBeNull();

    const row1 = container.querySelector<HTMLTableRowElement>('tbody tr[data-row-key="11"]')!;
    expect(row1.querySelector<HTMLInputElement>('input[type="checkbox"]')?.disabled).toBe(true);
    const row1Buttons = Array.from(row1.querySelectorAll<HTMLButtonElement>('.table-actions button'));
    expect(row1Buttons).toHaveLength(4);
    expect(row1Buttons.every((btn) => btn.disabled)).toBe(true);

    // 动画结束后释放锁
    await act(async () => {
      resolveDissolve();
    });
    await flush();
  });
});

describe('SharedMessagePage keyless access', () => {
  let client: QueryClient;
  let container: HTMLDivElement;
  let root: Root;

  beforeEach(() => {
    vi.stubGlobal('IS_REACT_ACT_ENVIRONMENT', true);
    useAppStore.setState({ language: 'zh-CN' });
    window.history.replaceState(null, '', '/share/open-token-123');
    client = new QueryClient({ defaultOptions: { queries: { retry: false } } });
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

  it('directly unlocks and renders messages when backend returns an unlocked keyless share without #key=', async () => {
    const requestedUrls: string[] = [];
    vi.stubGlobal(
      'fetch',
      vi.fn(async (input: RequestInfo | URL) => {
        const url = typeof input === 'string' ? input : input.toString();
        requestedUrls.push(url);
        if (url === '/api/shared/open-token-123') {
          return Response.json({
            success: true,
            data: {
              resource_type: 'mailbox',
              token_prefix: 'open-token-123',
              mailbox: {
                id: 101,
                email: 'open@example.com',
                message_count: 1
              }
            }
          });
        }
        if (url.startsWith('/api/shared/open-token-123/messages')) {
          return Response.json({
            success: true,
            data: {
              items: [
                {
                  id: 'msg-1',
                  recipient: 'open@example.com',
                  from_address: 'noreply@acme.test',
                  subject: 'Your OTP is 849201',
                  preview: 'Code: 849201',
                  seen: false,
                  created_at: '2026-12-22T00:00:00Z',
                  expires_at: '2099-01-01T00:00:00Z'
                }
              ],
              page: 1,
              per_page: 12,
              total: 1,
              total_pages: 1
            }
          });
        }
        return Response.json({ success: true, data: {} });
      })
    );

    await act(async () => {
      root.render(
        <QueryClientProvider client={client}>
          <SharedMessagePage token="open-token-123" />
        </QueryClientProvider>
      );
    });
    // 不得重新锁屏，直接渲染邮箱与邮件列表
    await vi.waitFor(() => {
      expect(container.querySelector('.shared-lock-panel')).toBeNull();
      expect(container.textContent).toContain('open@example.com');
      expect(container.textContent).toContain('Your OTP is 849201');
    });
    // 拉取邮件列表也不携带 key 参数
    const messagesReq = requestedUrls.find((u) => u.startsWith('/api/shared/open-token-123/messages'));
    expect(messagesReq).toBeTruthy();
    expect(messagesReq).not.toContain('key=');
  });

  it('still renders lock screen when backend returns locked=true', async () => {
    vi.stubGlobal(
      'fetch',
      vi.fn(async () =>
        Response.json({
          success: true,
          data: {
            resource_type: 'mailbox',
            token_prefix: 'locked-token-456',
            key_required: true,
            locked: true,
            mailbox: {
              id: 101,
              email: 'locked@example.com',
              message_count: 3
            }
          }
        })
      )
    );

    await act(async () => {
      root.render(
        <QueryClientProvider client={client}>
          <SharedMessagePage token="locked-token-456" />
        </QueryClientProvider>
      );
    });
    await vi.waitFor(() => {
      expect(container.querySelector('.shared-lock-panel')).toBeTruthy();
      expect(container.querySelector('#shared-key')).toBeTruthy();
    });
  });
});
