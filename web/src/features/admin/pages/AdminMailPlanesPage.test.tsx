import { QueryClient, QueryClientProvider } from '@tanstack/react-query';
import { act } from 'react';
import { createRoot, type Root } from 'react-dom/client';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { queryKeys } from '../../../lib/queryKeys';
import { useAppStore } from '../../../store';
import { AdminMailPlanesPage } from './AdminMailPlanesPage';

vi.mock('sonner', () => ({ toast: { success: vi.fn(), error: vi.fn(), info: vi.fn() } }));

const baseSettings = {
  version: 3,
  domain_unit_cents: 100,
  domain_enabled: true,
  advanced_enabled: true,
  domain_buy_min: 1,
  domain_buy_max: 20,
  domain_ttl_min_hours: 1,
  domain_ttl_max_hours: 72,
  advanced_buy_min: 1,
  advanced_buy_max: 10,
  families: [
    { family: 'outlook', sell_enabled: true, bind_enabled: true, reclaim_hours: 24 },
    { family: 'gmail', sell_enabled: false, bind_enabled: true, reclaim_hours: 0 },
    { family: 'icloud', sell_enabled: false, bind_enabled: false, reclaim_hours: 0 },
  ],
};

const catalogStock = {
  family: 'outlook',
  sell_enabled: true,
  available: 12,
  lease_hours: 24,
  unit_cents: 150,
  discount_bps: 0,
  amount_cents: 150,
};

const ok = (data: unknown) => Response.json({ success: true, data });

async function settle() {
  await act(async () => {
    await new Promise((resolve) => setTimeout(resolve, 0));
  });
}

function setInputValue(input: HTMLInputElement, value: string) {
  act(() => {
    Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, 'value')!.set!.call(input, value);
    input.dispatchEvent(new Event('input', { bubbles: true }));
    input.dispatchEvent(new Event('change', { bubbles: true }));
  });
}

describe('AdminMailPlanesPage (A03 Mail Channels)', () => {
  let client: QueryClient;
  let root: Root;
  let container: HTMLDivElement;
  const getPlanes = vi.fn<() => Response>();
  const getCatalog = vi.fn<() => Response>();
  const getHistory = vi.fn<() => Response>();
  const getHistoryDetail = vi.fn<(version: number) => Response>();
  const patchPlanes = vi.fn<(body: Record<string, unknown>) => Response>();

  beforeEach(() => {
    vi.stubGlobal('IS_REACT_ACT_ENVIRONMENT', true);
    useAppStore.setState({ language: 'zh-CN' });
    client = new QueryClient({ defaultOptions: { queries: { retry: false, staleTime: Infinity } } });
    client.setQueryData(queryKeys.me, { user: { id: 1, role: 'admin', enabled: true, is_root: true } });
    client.setQueryData(queryKeys.admin.mailPlanes, baseSettings);
    client.setQueryData(queryKeys.mailPlanes, baseSettings);
    client.setQueryData(queryKeys.advancedCatalog, { items: [catalogStock] });

    getPlanes.mockReset().mockImplementation(() => ok(baseSettings));
    getCatalog.mockReset().mockImplementation(() => ok({ items: [catalogStock] }));
    getHistory.mockReset().mockImplementation(() =>
      ok({
        items: [
          {
            version: 3,
            schema_version: 1,
            actor_id: 1,
            actor_email: 'root@example.test',
            saved_at: '2026-10-01T10:00:00Z',
            change_count: 1,
            changes: [{ field: 'families.outlook.reclaim_hours', before: 12, after: 24 }],
          },
          {
            version: 2,
            schema_version: 1,
            actor_id: 1,
            actor_email: 'root@example.test',
            saved_at: '2026-09-30T10:00:00Z',
            change_count: 1,
            changes: [{ field: 'domain_buy_max', before: 10, after: 20 }],
          },
        ],
      })
    );
    getHistoryDetail.mockReset().mockImplementation((version: number) =>
      ok({
        version,
        schema_version: 1,
        actor_id: 1,
        actor_email: 'root@example.test',
        saved_at: '2026-09-30T10:00:00Z',
        previous_version: version > 1 ? version - 1 : null,
        snapshot:
          version === 2
            ? {
                ...baseSettings,
                domain_buy_max: 15,
                families: [
                  { family: 'outlook', sell_enabled: true, bind_enabled: true, reclaim_hours: 12 },
                  { family: 'gmail', sell_enabled: false, bind_enabled: false, reclaim_hours: 0 },
                ],
              }
            : { ...baseSettings },
        changes: [{ field: 'domain_buy_max', before: 10, after: 15 }],
      })
    );
    patchPlanes.mockReset().mockImplementation((body) =>
      ok({
        ...baseSettings,
        ...body,
        version: Number(body.expected_version ?? 3) + 1,
      })
    );

    vi.stubGlobal(
      'fetch',
      vi.fn(async (input: string, init?: RequestInit) => {
        const path = String(input);
        if (path === '/api/admin/mail-planes' && init?.method === 'PATCH') {
          return patchPlanes(JSON.parse(String(init.body)));
        }
        if (path === '/api/admin/mail-planes' || path === '/api/mail-planes') {
          return getPlanes();
        }
        if (path === '/api/advanced-catalog') {
          return getCatalog();
        }
        if (path === '/api/admin/mail-planes/history') {
          return getHistory();
        }
        const detailMatch = /^\/api\/admin\/mail-planes\/history\/(\d+)$/.exec(path);
        if (detailMatch) {
          return getHistoryDetail(Number(detailMatch[1]));
        }
        throw new Error(`Unexpected request: ${path}`);
      })
    );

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

  async function renderPage(embedded = false) {
    await act(async () => {
      root.render(
        <QueryClientProvider client={client}>
          <AdminMailPlanesPage embedded={embedded} />
        </QueryClientProvider>
      );
    });
    await settle();
  }

  function findButton(label: string) {
    return Array.from(document.querySelectorAll('button')).find((b) =>
      b.textContent?.includes(label)
    );
  }

  async function clickButton(label: string) {
    const btn = findButton(label);
    expect(btn, `button "${label}"`).toBeDefined();
    await act(async () => {
      btn!.click();
    });
    await settle();
  }

  it('renders all 3 groups on one page with Outlook-only sell/reclaim controls and billing rules link', async () => {
    const navSpy = vi.spyOn(useAppStore.getState(), 'navigatePath').mockImplementation(() => true);
    await renderPage();

    const domainGroup = container.querySelector('#mail-plane-group-domain');
    const advancedGroup = container.querySelector('#mail-plane-group-advanced');
    const selfBindGroup = container.querySelector('#mail-plane-group-self-bind');

    expect(domainGroup).not.toBeNull();
    expect(advancedGroup).not.toBeNull();
    expect(selfBindGroup).not.toBeNull();

    // 站内高级邮箱供给仅暴露 Outlook 开售与租期，绝不向 Gmail 或其他厂商暴露售卖/租期控件
    expect(advancedGroup?.querySelector('[data-supply-family="outlook"]')).not.toBeNull();
    expect(advancedGroup?.querySelector('[data-supply-family="gmail"]')).toBeNull();
    expect(advancedGroup?.textContent).toContain('关闭售卖不等于禁止自绑');
    expect(container.querySelector('[aria-label*="Gmail"][aria-label*="开售"]')).toBeNull();
    expect(container.querySelector('[aria-label*="Gmail"][aria-label*="租期"]')).toBeNull();

    // 外部自绑通道展示 Outlook 和 Gmail 自绑开关
    expect(selfBindGroup?.querySelector('[data-self-bind-family="outlook"]')).not.toBeNull();
    expect(selfBindGroup?.querySelector('[data-self-bind-family="gmail"]')).not.toBeNull();

    // 定价入口跳往 /admin/billing/rules 而非 admin-orders
    const pricingBtn = container.querySelector<HTMLButtonElement>(
      '[data-pricing-link="/admin/billing/rules"]'
    );
    expect(pricingBtn).not.toBeNull();
    await act(async () => pricingBtn!.click());
    expect(navSpy).toHaveBeenCalledWith('/admin/billing/rules');
    navSpy.mockRestore();
  });

  it('toggling self-bind does not auto-save and preserves Outlook reclaim_hours & sell_enabled on atomic save', async () => {
    await renderPage();

    const gmailBindSwitch = container.querySelector<HTMLButtonElement>(
      '[aria-label="Gmail 外部自绑"]'
    )!;
    const outlookBindSwitch = container.querySelector<HTMLButtonElement>(
      '[aria-label="Outlook 外部自绑"]'
    )!;
    expect(gmailBindSwitch).not.toBeNull();
    expect(outlookBindSwitch).not.toBeNull();

    // 切换开关不自动保存，浮出底部 SettingsSaveBar
    await act(async () => {
      gmailBindSwitch.click();
      outlookBindSwitch.click();
    });
    await settle();
    expect(patchPlanes).not.toHaveBeenCalled();
    expect(document.querySelector('[data-settings-save-bar="true"]')).not.toBeNull();

    await clickButton('保存');
    expect(patchPlanes).toHaveBeenCalledOnce();
    expect(patchPlanes).toHaveBeenCalledWith({
      expected_version: 3,
      families: [
        { family: 'outlook', sell_enabled: true, bind_enabled: false, reclaim_hours: 24 },
        { family: 'gmail', sell_enabled: false, bind_enabled: false, reclaim_hours: 0 },
      ],
    });
  });

  it('blocks entire 3-group save when any single field is invalid and focuses the first invalid field', async () => {
    await renderPage();

    // 组 1 合法修改 + 组 2 写入非法 Outlook 租期 0（开售态必须 >= 1）
    const domainSwitch = container.querySelector<HTMLButtonElement>('[aria-label="域名邮箱"]')!;
    await act(async () => domainSwitch.click());

    const outlookHours = container.querySelector<HTMLInputElement>(
      '[data-settings-field="families.outlook.reclaim_hours"]'
    )!;
    setInputValue(outlookHours, '0');
    await settle();

    const focusSpy = vi.spyOn(outlookHours, 'focus');
    await clickButton('保存');

    expect(patchPlanes).not.toHaveBeenCalled();
    expect(container.textContent).toContain('Outlook 固定租期须为 1 至 2,562,047 之间的整数小时');
    expect(focusSpy).toHaveBeenCalled();

    // 再测试组 1 非法范围（min > max）同样阻止整页保存
    setInputValue(outlookHours, '48');
    const domainMin = container.querySelector<HTMLInputElement>(
      '[data-settings-field="domain_buy_min"]'
    )!;
    setInputValue(domainMin, '99');
    await settle();

    await clickButton('保存');
    expect(patchPlanes).not.toHaveBeenCalled();
    expect(container.textContent).toContain('单次最多购买数不得小于最少购买数');
  });

  it('loads historical snapshot into draft without publishing and saves with restored_from_version + expected_version', async () => {
    await renderPage();

    // 打开版本历史抽屉
    const historyBtn = container.querySelector<HTMLButtonElement>(
      '[data-mail-planes-history-btn="true"]'
    )!;
    await act(async () => historyBtn.click());
    await settle();

    expect(getHistory).toHaveBeenCalledOnce();
    expect(getHistoryDetail).toHaveBeenCalled();

    // 选择 v2
    const v2Btn = Array.from(document.querySelectorAll('button')).find((b) =>
      b.textContent?.includes('v2')
    );
    expect(v2Btn).toBeDefined();
    await act(async () => v2Btn!.click());
    await settle();
    expect(getHistoryDetail).toHaveBeenCalledWith(2);

    // 点击「载入到草稿」— 绝不直接调用 PATCH
    await clickButton('载入到草稿');
    expect(patchPlanes).not.toHaveBeenCalled();

    // 底部保存栏展示历史恢复标记，且草稿已载入 v2 的值
    const saveBar = document.querySelector('[data-settings-save-bar="true"]');
    expect(saveBar?.textContent).toContain('v2');
    const outlookHours = container.querySelector<HTMLInputElement>(
      '[data-settings-field="families.outlook.reclaim_hours"]'
    )!;
    expect(outlookHours.value).toBe('12');

    // 手动点击保存：携带当前基线 expected_version=3 与 restored_from_version=2
    await clickButton('保存');
    expect(patchPlanes).toHaveBeenCalledOnce();
    const sent = patchPlanes.mock.calls[0][0];
    expect(sent.expected_version).toBe(3);
    expect(sent.restored_from_version).toBe(2);
    expect(sent.domain_buy_max).toBe(15);
  });

  it('prompts ConfirmModal when loading history over a dirty draft', async () => {
    await renderPage();

    // 先弄脏草稿
    const domainSwitch = container.querySelector<HTMLButtonElement>('[aria-label="域名邮箱"]')!;
    await act(async () => domainSwitch.click());
    await settle();

    const historyBtn = container.querySelector<HTMLButtonElement>(
      '[data-mail-planes-history-btn="true"]'
    )!;
    await act(async () => historyBtn.click());
    await settle();

    const v2Btn = Array.from(document.querySelectorAll('button')).find((b) =>
      b.textContent?.includes('v2')
    );
    await act(async () => v2Btn!.click());
    await settle();

    // 点击载入到草稿 -> 弹出二次确认框（不直接覆盖）
    await clickButton('载入到草稿');
    expect(document.querySelector('[role="alertdialog"], [role="dialog"]')).not.toBeNull();
    expect(patchPlanes).not.toHaveBeenCalled();
  });

  it('handles 409 VERSION_CONFLICT with inline diff panel supporting reload latest and rebase onto latest', async () => {
    await renderPage();

    const latestFromServer = {
      ...baseSettings,
      version: 4,
      domain_buy_max: 30,
      families: [
        { family: 'outlook', sell_enabled: true, bind_enabled: true, reclaim_hours: 48 },
        { family: 'gmail', sell_enabled: false, bind_enabled: true, reclaim_hours: 0 },
        { family: 'icloud', sell_enabled: false, bind_enabled: false, reclaim_hours: 0 },
      ],
    };

    patchPlanes.mockImplementationOnce(() =>
      Response.json(
        {
          success: false,
          code: 'VERSION_CONFLICT',
          error: 'mail plane settings changed',
          data: { current_version: 4, latest: latestFromServer },
        },
        { status: 409 }
      )
    );

    const outlookHours = container.querySelector<HTMLInputElement>(
      '[data-settings-field="families.outlook.reclaim_hours"]'
    )!;
    setInputValue(outlookHours, '36');
    await settle();

    await clickButton('保存');
    expect(patchPlanes).toHaveBeenCalledTimes(1);

    const conflictPanel = container.querySelector('[data-settings-conflict-panel="true"]');
    expect(conflictPanel).not.toBeNull();
    expect(conflictPanel?.textContent).toContain('v4');
    expect(conflictPanel?.textContent).toContain('48');
    expect(conflictPanel?.textContent).toContain('36');

    // 测试「基于最新基线继续编辑」：保留本地草稿 36 并基于 expected_version=4 重试
    await clickButton('基于最新基线继续编辑');
    expect(container.querySelector('[data-settings-conflict-panel="true"]')).toBeNull();
    expect(outlookHours.value).toBe('36');

    await clickButton('保存');
    expect(patchPlanes).toHaveBeenCalledTimes(2);
    expect(patchPlanes.mock.calls[1][0].expected_version).toBe(4);
  });

  it('handles 409 VERSION_CONFLICT reload latest discarding local draft', async () => {
    await renderPage();

    const latestFromServer = {
      ...baseSettings,
      version: 5,
      domain_buy_max: 40,
    };

    patchPlanes.mockImplementationOnce(() =>
      Response.json(
        {
          success: false,
          code: 'VERSION_CONFLICT',
          error: 'mail plane settings changed',
          data: { current_version: 5, latest: latestFromServer },
        },
        { status: 409 }
      )
    );

    const domainMax = container.querySelector<HTMLInputElement>(
      '[data-settings-field="domain_buy_max"]'
    )!;
    setInputValue(domainMax, '25');
    await settle();

    await clickButton('保存');
    expect(container.querySelector('[data-settings-conflict-panel="true"]')).not.toBeNull();

    await clickButton('重载最新配置');
    expect(container.querySelector('[data-settings-conflict-panel="true"]')).toBeNull();
    expect(domainMax.value).toBe('40');
    expect(document.querySelector('[data-settings-save-bar="true"]')).toBeNull();
  });
});
