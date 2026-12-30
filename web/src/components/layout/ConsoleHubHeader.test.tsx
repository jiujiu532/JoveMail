import { QueryClient, QueryClientProvider } from '@tanstack/react-query';
import { act, Suspense, type ReactNode } from 'react';
import { createRoot, type Root } from 'react-dom/client';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type { User } from '../../api';
import { AdminPageFrame } from '../../features/admin/components/AdminPageFrame';
import { adminPageIds, getAdminPageElement } from '../../features/admin/sectionRegistry';
import { useDirtyNavigationGuard } from '../../hooks/useDirtyNavigationGuard';
import { queryKeys } from '../../lib/queryKeys';
import { currentText, useText } from '../../locales';
import { AnnouncementsPage } from '../../pages/AnnouncementsPage';
import { BillingPage } from '../../pages/BillingPage';
import { DNSProvidersPage } from '../../pages/DNSProvidersPage';
import { AdminOAuthSettingsPage } from '../../features/admin/pages/AdminOAuthSettingsPage';
import { PricingPage } from '../../pages/PricingPage';
import { RedeemPage } from '../../pages/RedeemPage';
import { UsersPage } from '../../pages/UsersPage';
import { useAppStore, type Page } from '../../store';
import { ConsoleHubContext } from './ConsoleHubContext';
import { ConsoleHubHeader } from './ConsoleHubHeader';
import { QUOTA_DIMENSION_KEYS } from '../../lib/quotaDimensions';
import { pageToStandardPath } from '../../lib/routeCatalog';
import { canonicalNavPath, findHubByPage, findHubByPath, hubTabId, shouldShowConsoleHubHeader } from './navArchitecture';
import { pageTitle } from './navGroups';

let reduced = false;
vi.mock('framer-motion', async (importOriginal) => ({
  ...(await importOriginal<typeof import('framer-motion')>()),
  useReducedMotion: () => reduced,
}));

function Hub({ children }: { children?: ReactNode }) {
  const page = useAppStore((state) => state.page);
  const lastAdminPath = useAppStore((state) => state.lastAdminPath);
  const text = useText();
  const routePath = window.location.pathname.startsWith('/admin/')
    ? window.location.pathname
    : pageToStandardPath(page);
  // 订阅 lastAdminPath 确保共享回退 page（如 A15/A16/A18/A19）之间切换时触发重绘
  void lastAdminPath;
  const hub = findHubByPath(routePath, text) ?? findHubByPage(page, text)!;
  const canonical = canonicalNavPath(routePath);
  const activeTab =
    hub.tabs.find((item) => item.path === canonical) ??
    hub.tabs.find((item) => item.page === page) ??
    hub.tabs[0];
  return (
    <>
      <ConsoleHubHeader hub={hub} activePage={page} activePath={routePath} />
      <ConsoleHubContext value={true}>
        <div
          key={routePath}
          id="console-hub-panel"
          role="tabpanel"
          aria-labelledby={hubTabId(activeTab)}
        >
          {children}
        </div>
      </ConsoleHubContext>
    </>
  );
}

function Draft() {
  useDirtyNavigationGuard(true, 'Discard changes?');
  return <input defaultValue="draft" />;
}

describe('ConsoleHubHeader', () => {
  const text = currentText('zh-CN');
  const initialState = useAppStore.getState();
  const initialURL = window.location.href;
  let root: Root;
  let container: HTMLElement;
  let client: QueryClient;

  beforeEach(() => {
    vi.stubGlobal('IS_REACT_ACT_ENVIRONMENT', true);
    reduced = false;
    container = document.createElement('div');
    document.body.append(container);
    root = createRoot(container);
    client = new QueryClient({ defaultOptions: { queries: { enabled: false } } });
  });

  afterEach(() => {
    act(() => root.unmount());
    client.clear();
    container.remove();
    window.history.replaceState(null, '', initialURL);
    useAppStore.setState(initialState);
    vi.restoreAllMocks();
    vi.unstubAllGlobals();
  });

  function render(page: Page, content?: ReactNode) {
    window.history.replaceState(null, '', `#/${page}`);
    useAppStore.setState({ page, language: 'zh-CN' });
    act(() =>
      root.render(
        <QueryClientProvider client={client}>
          <Hub>{content}</Hub>
        </QueryClientProvider>
      )
    );
  }

  const tab = (page: Page) =>
    container.querySelector<HTMLButtonElement>(`#console-hub-tab-${page}`)!;
  const tabByPath = (path: string) =>
    container.querySelector<HTMLButtonElement>(`[role="tab"][data-hub-path="${path}"]`)!;
  const panel = () => container.querySelector('#console-hub-panel')!;

  it('keeps one selected route and one tab stop, with a stable tablist across panel remounts', () => {
    render('admin-dns');
    const list = container.querySelector('[role="tablist"]')!;
    const heading = () => container.querySelector('.console-hub-header h1')!;
    const oldPanel = panel();
    expect(container.querySelector('.console-hub-title-icon')).toBeNull();
    expect(heading().querySelector('svg')).toBeNull();
    expect(heading().textContent).toBe(pageTitle('admin-dns', text));
    expect(list.getAttribute('aria-label')).toBe(text.navHubs.adminDomainsDns);
    expect(list.querySelectorAll('[role="tab"]')).toHaveLength(5);
    expect(tab('admin-dns').getAttribute('aria-selected')).toBe('true');
    act(() => tab('dns-providers').click());
    expect(window.location.pathname).toBe('/admin/dns-providers');
    expect(window.location.hash).toBe('');
    expect(oldPanel.isConnected).toBe(false);
    expect(list.isConnected).toBe(true);
    expect(heading().textContent).toBe(pageTitle('dns-providers', text));
    expect(list.getAttribute('aria-label')).toBe(text.navHubs.adminDomainsDns);
    expect([...list.querySelectorAll('[tabindex="0"]')]).toEqual([tab('dns-providers')]);
    expect(list.querySelector('[aria-selected="true"]')).toBe(tab('dns-providers'));
    expect(tab('dns-providers').getAttribute('aria-controls')).toBe(panel().id);
    expect(panel().getAttribute('aria-labelledby')).toBe(tab('dns-providers').id);
    act(() => useAppStore.setState({ language: 'en-US' }));
    const enText = currentText('en-US');
    expect(heading().textContent).toBe(pageTitle('dns-providers', enText));
    expect(list.getAttribute('aria-label')).toBe(enText.navHubs.adminDomainsDns);
  });

  it('wraps arrow navigation across all 6 commerce tabs with unique DOM IDs, handles Home and End, and leaves browser shortcuts alone', () => {
    render('admin-plans');
    const renderedTabs = Array.from(container.querySelectorAll<HTMLButtonElement>('[role="tab"]'));
    expect(renderedTabs).toHaveLength(6);
    const renderedIds = renderedTabs.map((node) => node.id);
    // T10：A15/A16/A18/A19 共用回退 Page ID 时仍必须生成 6 个互不重复的 DOM ID
    expect(new Set(renderedIds).size).toBe(6);
    expect(renderedIds).toEqual([
      'console-hub-tab-admin-plans',
      'console-hub-tab-admin-orders',
      'console-hub-tab-admin-billing-transactions',
      'console-hub-tab-admin-cdk',
      'console-hub-tab-admin-billing-rules',
      'console-hub-tab-admin-billing-payments',
    ]);

    tab('admin-plans').focus();
    const press = (key: string, altKey = false) => {
      const event = new KeyboardEvent('keydown', { bubbles: true, cancelable: true, key, altKey });
      act(() => {
        document.activeElement!.dispatchEvent(event);
      });
      return event.defaultPrevented;
    };
    expect(press('ArrowLeft', true)).toBe(false);
    expect(press('ArrowLeft')).toBe(true);
    expect(window.location.pathname).toBe('/admin/billing/payments');
    expect(document.activeElement).toBe(tabByPath('/admin/billing/payments'));
    press('ArrowRight');
    expect(window.location.pathname).toBe('/admin/billing/plans');
    expect(document.activeElement).toBe(tab('admin-plans'));
    press('End');
    expect(window.location.pathname).toBe('/admin/billing/payments');
    expect(document.activeElement).toBe(tabByPath('/admin/billing/payments'));
    press('Home');
    expect(window.location.pathname).toBe('/admin/billing/plans');
    expect(document.activeElement).toBe(tab('admin-plans'));
    expect(press('Tab')).toBe(false);
  });

  it.each([
    ['admin-dns', 'dns-providers', '/admin/dns-providers'],
    ['admin-feedback', 'announcements', '/admin/announcements'],
  ] as const)('preserves the %s draft and focus when navigation is declined', (from, to, expectedPath) => {
    const confirm = vi
      .spyOn(window, 'confirm')
      .mockReturnValueOnce(false)
      .mockReturnValueOnce(true);
    render(from, <Draft />);
    const input = panel().querySelector('input')!;
    input.value = 'changed';
    tab(to).focus();
    act(() => tab(to).click());
    expect(window.location.hash).toBe(`#/${from}`);
    expect(document.activeElement).toBe(tab(from));
    expect(panel().querySelector('input')).toBe(input);
    expect(input.value).toBe('changed');
    act(() => tab(to).click());
    expect(window.location.pathname).toBe(expectedPath);
    expect(window.location.hash).toBe('');
    expect(input.isConnected).toBe(false);
    expect(confirm).toHaveBeenCalledTimes(2);
  });

  it.each([false, true])(
    'centers the active tab only on overflow (reduced motion: %s)',
    (reduceMotion) => {
      reduced = reduceMotion;
      render('admin-share-links');
      const list = container.querySelector('[role="tablist"]')!;
      const scroll = vi.fn();
      tab('admin-audit').scrollIntoView = scroll;
      Object.defineProperty(list, 'scrollWidth', { value: 500 });
      act(() => useAppStore.getState().setPage('admin-audit'));
      expect(scroll).toHaveBeenCalledWith({
        block: 'nearest',
        inline: 'center',
        behavior: reduced ? 'instant' : 'smooth',
      });
      expect(document.activeElement).not.toBe(tab('admin-audit'));
    }
  );

  it('T04.1: omits redundant single-tab tablist when a hub has only one visible page', () => {
    const ordersOnly: User = {
      ...admin,
      is_root: false,
      admin_permissions: ['orders'],
    };
    const singleTabHub = findHubByPage('admin-orders', text, ordersOnly)!;
    expect(singleTabHub.tabs).toHaveLength(1);
    act(() =>
      root.render(
        <QueryClientProvider client={client}>
          <ConsoleHubHeader hub={singleTabHub} activePage="admin-orders" activePath="/admin/billing/orders" />
        </QueryClientProvider>
      )
    );
    expect(container.querySelector('.console-hub-header h1')?.textContent).toBe('订单管理');
    expect(container.querySelector('[role="tablist"]')).toBeNull();
    expect(container.querySelector('[role="tab"]')).toBeNull();

    // T13：站点设置中心 A25/A26/A27/A28 全部独立交付，展示 4 个独立页签且默认落 A25
    const siteSettingsHub = findHubByPath('/admin/settings/registration', text, admin)!;
    expect(siteSettingsHub.tabs.map((item) => item.path)).toEqual([
      '/admin/settings/registration',
      '/admin/settings/oauth',
      '/admin/settings/security',
      '/admin/settings/policies',
    ]);
    act(() =>
      root.render(
        <QueryClientProvider client={client}>
          <ConsoleHubHeader
            hub={siteSettingsHub}
            activePage="admin-oauth"
            activePath="/admin/settings/registration"
          />
        </QueryClientProvider>
      )
    );
    expect(container.querySelector('.console-hub-header h1')?.textContent).toBe('注册与验证');
    expect(container.querySelectorAll('[role="tab"]')).toHaveLength(4);

    // T10：仅 transactions 权限访问 A16 时不外包冗余 ConsoleHubHeader（页面自身保留唯一 h1）
    const txOnly: User = {
      ...admin,
      is_root: false,
      admin_permissions: ['transactions'],
    };
    expect(shouldShowConsoleHubHeader('/admin/billing/transactions', text, txOnly)).toBe(false);
    expect(shouldShowConsoleHubHeader('/admin/billing/transactions', text, admin)).toBe(true);
  });

  it('keeps admin descriptions and actions, omits empty rows and preserves standalone headings', () => {
    const action = vi.fn();
    render(
      'admin-plans',
      <AdminPageFrame
        title="Plans"
        description="Details"
        actions={<button onClick={action}>Create</button>}
      >
        <section />
      </AdminPageFrame>
    );
    expect(container.querySelectorAll('h1')).toHaveLength(1);
    expect(panel().querySelector('.info-tip')?.getAttribute('aria-label')).toBe('Details');
    act(() => panel().querySelector<HTMLButtonElement>('.admin-page-actions button')!.click());
    expect(action).toHaveBeenCalledOnce();
    const frame = (
      <AdminPageFrame title="Audit">
        <section />
      </AdminPageFrame>
    );
    act(() => root.render(<Hub>{frame}</Hub>));
    expect(panel().querySelector('.admin-page-header')).toBeNull();
    act(() => root.render(frame));
    expect(container.querySelector('h1')?.textContent).toBe('Audit');
  });

  const admin: User = {
    id: 1,
    role: 'admin', is_root: true,
    nickname: 'admin',
    email: 'admin@example.test',
    enabled: true,
    daily_limit: 0,
    total_limit: 0,
    used_today: 0,
    total_used: 0,
    public_mailbox_created: 0,
    public_mailbox_today: 0,
    private_mailbox_created: 0,
    created_at: '2026-01-01T00:00:00Z',
  };

  it.each([
    ['users', <UsersPage currentUser={admin} />, text.users.createTitle],
    ['dns-providers', <DNSProvidersPage />, text.dns.addAccount],
    ['admin-oauth', <AdminOAuthSettingsPage />, text.oauth.empty],
    ['announcements', <AnnouncementsPage />, text.announcements.createAnnouncement],
  ] as const)(
    'renders a single heading without dropping %s controls or section titles',
    (page, content, label) => {
      render(page, content);
      expect(container.querySelectorAll('h1')).toHaveLength(1);
      expect(panel().textContent).toContain(label);
      if (page === 'admin-oauth')
        expect(panel().querySelectorAll('.segmented-tabs-surface [role="tab"]')).toHaveLength(0);
      if (page === 'dns-providers')
        expect(panel().querySelector('.title-with-help .info-tip')).not.toBeNull();
    }
  );

  it.each([
    ['pricing', <PricingPage />, text.pricing.cycleMonthly, text.page.pricing],
    ['billing', <BillingPage />, '账单流水', text.navLabels.billing],
    ['redeem', <RedeemPage />, text.redeem.history, text.navLabels.redeem],
  ] as const)(
    'renders flat workspace %s standalone with a single h1 PageHeader and without a redundant ConsoleHubHeader',
    (page, content, label, expectedHeading) => {
      expect(findHubByPage(page, text)).toBeNull();
      act(() =>
        root.render(<QueryClientProvider client={client}>{content}</QueryClientProvider>)
      );
      expect(container.querySelector('.console-hub-header')).toBeNull();
      expect(container.querySelectorAll('h1')).toHaveLength(1);
      expect(container.querySelector('h1')?.textContent).toBe(expectedHeading);
      expect(container.textContent).toContain(label);
      if (page === 'redeem') {
        expect(container.querySelector('h2')?.textContent).toBe(text.redeem.history);
      }
    }
  );

  it('keeps the public pricing heading and groups public-domain creation under domain mail', () => {
    client.setQueryData(queryKeys.plans, {
      plans: [{
        id: 1, code: 'free', name: 'Free', price_monthly_cents: 0, price_quarterly_cents: 0,
        price_yearly_cents: 0, quota_json: JSON.stringify({ domain_mailbox_daily: 5 }),
        domain_free_monthly: 0, rental_discount_bps: 1250,
      }]
    });
    useAppStore.setState({ language: 'zh-CN' });
    act(() =>
      root.render(
        <QueryClientProvider client={client}>
          <PricingPage variant="public" />
        </QueryClientProvider>
      )
    );
    expect(container.querySelector('h1')?.textContent).toBe(text.pricing.title);
    const groups = Array.from(container.querySelectorAll('.pricing-spec-group'));
    const dimensions = (group: Element) =>
      Array.from(group.querySelectorAll('.pricing-spec-dim-name'), (node) => node.textContent);
    const labels = groups.flatMap(dimensions);
    expect(labels).toHaveLength(QUOTA_DIMENSION_KEYS.length + 2);
    expect(new Set(labels).size).toBe(labels.length);
    expect(dimensions(groups[0])).toContain(text.pricing.dimension.domainMailboxDaily);
    expect(dimensions(groups[0])).toContain(text.pricing.dimension.domainMailboxBatch);
    expect(dimensions(groups[0])).toContain('公共域名每月免费建箱');
    expect(dimensions(groups[2])).toEqual([
      '高级邮箱租金减免',
      text.pricing.dimension.advancedLeaseTotal,
      text.pricing.dimension.advancedLeaseDaily,
      text.pricing.dimension.advancedLeaseBatch,
      text.pricing.dimension.advancedRps,
    ]);
  });

  it.each(adminPageIds.filter((page) => shouldShowConsoleHubHeader(pageToStandardPath(page), text, admin)))(
    'keeps the shared heading and the expected action row on %s',
    async (page) => {
      client.setQueryData(queryKeys.me, { user: admin });
      client.setQueryData(queryKeys.advancedCatalog, { items: [] });
      client.setQueryData(queryKeys.mailPlanes, {
        domain_enabled: true,
        advanced_enabled: true,
        domain_buy_min: 1,
        domain_buy_max: 20,
        domain_ttl_min_hours: 0,
        domain_ttl_max_hours: 72,
      });
      render(page, <Suspense>{getAdminPageElement(page)}</Suspense>);
      await act(() => vi.dynamicImportSettled());
      expect(panel().querySelector('.admin-page')).not.toBeNull();
      expect(container.querySelectorAll('h1')).toHaveLength(1);
      const toolbar = panel().querySelector('.console-list-toolbar');
      if (page === 'admin-plans') expect(toolbar?.textContent).toContain(text.admin.plans.create);
      if (page === 'admin-cdk') expect(toolbar?.textContent).toContain(text.adminCdk.issue);
      if (page === 'admin-mail-planes')
        expect(panel().textContent).toContain(text.adminPlaceholders.savePlanes);
      if (page === 'admin-remote-pools') {
        expect(panel().textContent).toMatch(/管理号池|Manage pools/);
        expect(panel().textContent).not.toContain(text.adminPlaceholders.savePools);
      }
      if (['admin-quota-alerts', 'admin-orders'].includes(page)) {
        expect(toolbar?.querySelector('button')).toBeTruthy();
      }
      if (
        [
          'admin-domains',
          'admin-dns',
          'admin-site-domains',
          'admin-quota-alerts',
          'admin-plans',
          'admin-orders',
          'admin-cdk',
          'admin-feedback',
          'admin-share-links',
          'admin-webhooks',
          'admin-audit',
        ].includes(page)
      ) {
        expect(panel().querySelector('.admin-page-header')).toBeNull();
      }
    }
  );

  it('T02-H3: returns from D03/D04 detail pathname to canonical tab when clicking the active tab and restores focus if dirty guard blocks', () => {
    const confirm = vi
      .spyOn(window, 'confirm')
      .mockReturnValueOnce(false)
      .mockReturnValueOnce(true);

    window.history.replaceState(null, '', '/admin/dns-providers/9');
    useAppStore.setState({ page: 'dns-providers', language: 'zh-CN' });
    act(() =>
      root.render(
        <QueryClientProvider client={client}>
          <Hub>
            <Draft />
          </Hub>
        </QueryClientProvider>
      )
    );

    // 即使 activePage 已经是 dns-providers，点击该页签仍需触发跳回 /admin/dns-providers 并受草稿守卫保护
    const otherTab = tab('admin-dns');
    otherTab.focus();
    act(() => tab('dns-providers').click());
    expect(confirm).toHaveBeenCalledTimes(1);
    expect(window.location.pathname).toBe('/admin/dns-providers/9');
    expect(document.activeElement).toBe(tab('dns-providers'));

    act(() => tab('dns-providers').click());
    expect(confirm).toHaveBeenCalledTimes(2);
    expect(window.location.pathname).toBe('/admin/dns-providers');
  });
});
