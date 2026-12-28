import { describe, expect, it } from 'vitest';
import { createMemoryHistory } from '@tanstack/history';
import type { User } from '../api';
import { createAppRouter } from '../router';
import {
  isPublicSpaPath,
  navigatePublic,
  publicRouteFromLocation,
} from './publicNav';
import {
  ADMIN_ROUTE_ACCESS_RULES,
  canAccessAdminPath,
  firstPermittedAdminPath,
  hasAnyAdminAccess,
  isInventoryDeniedWithSupplyOnly,
  isKnownStandardPathname,
  isValidPositiveIntParam,
  isValidZoneRefParam,
  LEGACY_ADMIN_TAB_ALIASES,
  LEGACY_CONSOLE_ALIASES,
  PAGE_TO_STANDARD_PATH,
  REDIRECTOR_PATHS,
  TARGET_STANDARD_ROUTE_TEMPLATES,
} from './routeCatalog';
import {
  buildInstallRedirectHref,
  buildLoginRedirectHref,
  resolveLegacyConsoleHash,
  resolveLegacyLocation,
  resolveShareLocation,
  sanitizeLoginRedirect,
} from './legacyRouteAdapter';
import type { Page } from '../store';

function makeUser(overrides: Partial<User> = {}): User {
  return {
    id: 10,
    email: 'tester@example.test',
    nickname: 'tester',
    role: 'user',
    enabled: true,
    daily_limit: 0,
    total_limit: 0,
    used_today: 0,
    total_used: 0,
    public_mailbox_created: 0,
    public_mailbox_today: 0,
    private_mailbox_created: 0,
    created_at: '2026-01-01T00:00:00Z',
    ...overrides,
  };
}

function collectRegisteredPaths(): Set<string> {
  const router = createAppRouter(createMemoryHistory({ initialEntries: ['/'] }));
  const out = new Set<string>();
  for (const route of Object.values(router.routesById)) {
    const fullPath = route.fullPath;
    if (typeof fullPath === 'string') {
      const normalized = fullPath === '/' ? '/' : fullPath.replace(/\/+$/, '');
      out.add(normalized);
    }
  }
  return out;
}

/** 独立硬编码的 34 项现行 Page ID -> 标准路径基线（不引用生产表，防止自证循环）。 */
const EXPECTED_34_PAGE_PATHS: ReadonlyArray<readonly [Page, string]> = [
  // 15 项个人工作台
  ['dashboard', '/app/dashboard'],
  ['inbox', '/app/inbox'],
  ['advanced-mailboxes', '/app/advanced-mailboxes'],
  ['batch-review', '/app/batch-review'],
  ['domain-management', '/app/domains'],
  ['external-accounts', '/app/external-accounts'],
  ['share-links', '/app/share-links'],
  ['pricing', '/app/pricing'],
  ['billing', '/app/billing'],
  ['redeem', '/app/redeem'],
  ['api-keys', '/app/api-keys'],
  ['api-docs', '/app/api-debug'],
  ['webhooks', '/app/webhooks'],
  ['extractor-rules', '/app/extractor-rules'],
  ['feedback', '/app/feedback'],
  // 19 项管理后台
  ['admin-overview', '/admin/overview'],
  ['admin-mail-planes', '/admin/mail/channels'],
  ['admin-remote-pools', '/admin/mail/inventory'],
  ['admin-site-domains', '/admin/domains/pool'],
  ['admin-domains', '/admin/domains/health'],
  ['admin-dns', '/admin/domains/inspections'],
  ['dns-providers', '/admin/dns-providers'],
  ['admin-domain-rewards', '/admin/domain-rewards/ledger'],
  ['users', '/admin/users'],
  ['admin-quota-alerts', '/admin/quota-alerts'],
  ['admin-plans', '/admin/billing/plans'],
  ['admin-orders', '/admin/billing/orders'],
  ['admin-cdk', '/admin/billing/cdks'],
  ['admin-feedback', '/admin/feedback'],
  ['announcements', '/admin/announcements'],
  ['admin-share-links', '/admin/share-links'],
  ['admin-webhooks', '/admin/webhooks'],
  ['admin-audit', '/admin/audit'],
  ['admin-oauth', '/admin/settings/oauth'],
];

/** 独立硬编码的 28 项管理路由权限基线（对照 target-routes.md）。 */
const EXPECTED_28_ADMIN_ROUTE_RULES: ReadonlyArray<{
  path: string;
  rootOnly?: boolean;
  anyBusinessPermission?: boolean;
  allowedPermissions?: readonly string[];
  deniedPermission: string;
}> = [
  { path: '/admin/overview', allowedPermissions: ['overview'], deniedPermission: 'orders' },
  { path: '/admin/tasks', anyBusinessPermission: true, deniedPermission: 'exports' },
  { path: '/admin/mail/channels', allowedPermissions: ['supply'], deniedPermission: 'inventory' },
  { path: '/admin/mail/inventory', allowedPermissions: ['inventory'], deniedPermission: 'supply' },
  { path: '/admin/domains/pool', allowedPermissions: ['domains'], deniedPermission: 'orders' },
  { path: '/admin/domains/health', allowedPermissions: ['domains'], deniedPermission: 'orders' },
  { path: '/admin/domains/inspections', allowedPermissions: ['domains'], deniedPermission: 'orders' },
  { path: '/admin/domains/inspections/settings', allowedPermissions: ['domains'], deniedPermission: 'orders' },
  { path: '/admin/dns-providers', allowedPermissions: ['dns'], deniedPermission: 'orders' },
  { path: '/admin/domain-rewards/ledger', allowedPermissions: ['donations'], deniedPermission: 'orders' },
  { path: '/admin/domain-rewards/settings', allowedPermissions: ['donations'], deniedPermission: 'orders' },
  { path: '/admin/users', allowedPermissions: ['users'], deniedPermission: 'orders' },
  { path: '/admin/quota-alerts', allowedPermissions: ['overview'], deniedPermission: 'orders' },
  { path: '/admin/billing/plans', allowedPermissions: ['plans'], deniedPermission: 'orders' },
  { path: '/admin/billing/orders', allowedPermissions: ['orders'], deniedPermission: 'users' },
  { path: '/admin/billing/transactions', allowedPermissions: ['transactions'], deniedPermission: 'orders' },
  { path: '/admin/billing/cdks', allowedPermissions: ['codes'], deniedPermission: 'orders' },
  { path: '/admin/billing/rules', rootOnly: true, deniedPermission: 'orders' },
  { path: '/admin/billing/payments', rootOnly: true, deniedPermission: 'orders' },
  { path: '/admin/feedback', allowedPermissions: ['feedback'], deniedPermission: 'orders' },
  { path: '/admin/announcements', allowedPermissions: ['announcements'], deniedPermission: 'orders' },
  { path: '/admin/share-links', allowedPermissions: ['shares'], deniedPermission: 'orders' },
  { path: '/admin/webhooks', allowedPermissions: ['webhooks'], deniedPermission: 'orders' },
  { path: '/admin/audit', allowedPermissions: ['audit'], deniedPermission: 'orders' },
  { path: '/admin/settings/registration', rootOnly: true, deniedPermission: 'orders' },
  { path: '/admin/settings/oauth', rootOnly: true, deniedPermission: 'orders' },
  { path: '/admin/settings/security', rootOnly: true, deniedPermission: 'orders' },
  { path: '/admin/settings/policies', rootOnly: true, deniedPermission: 'orders' },
];

describe('route catalog & generated routeTree completeness', () => {
  it('registers all 63 standard route templates and 2 redirectors in generated routeTree.gen.ts', () => {
    expect(TARGET_STANDARD_ROUTE_TEMPLATES).toHaveLength(63);
    expect(new Set(TARGET_STANDARD_ROUTE_TEMPLATES).size).toBe(63);
    expect(REDIRECTOR_PATHS).toEqual(['/app', '/admin']);

    const registered = collectRegisteredPaths();
    for (const template of TARGET_STANDARD_ROUTE_TEMPLATES) {
      expect(registered.has(template), `missing route template: ${template}`).toBe(true);
    }
    for (const redirector of REDIRECTOR_PATHS) {
      expect(registered.has(redirector), `missing redirector: ${redirector}`).toBe(true);
    }
    expect(registered.has('/home')).toBe(true);
  });

  it('maps all 34 existing Page IDs (15 workspace + 19 admin) against hardcoded expected table', () => {
    expect(EXPECTED_34_PAGE_PATHS).toHaveLength(34);
    expect(Object.keys(PAGE_TO_STANDARD_PATH)).toHaveLength(34);
    expect(EXPECTED_34_PAGE_PATHS.filter(([, path]) => path.startsWith('/app/'))).toHaveLength(15);
    expect(EXPECTED_34_PAGE_PATHS.filter(([, path]) => path.startsWith('/admin/'))).toHaveLength(19);

    for (const [page, targetPath] of EXPECTED_34_PAGE_PATHS) {
      expect(PAGE_TO_STANDARD_PATH[page], `PAGE_TO_STANDARD_PATH[${page}]`).toBe(targetPath);
      const resolved = resolveLegacyConsoleHash(`#/${page}`);
      expect(resolved, `legacy page #/${page}`).toMatchObject({
        page,
        path: targetPath,
        unknown: false,
      });
      const loc = resolveLegacyLocation({ pathname: '/', search: '', hash: `#/${page}` });
      expect(loc).toEqual({ kind: 'normalize', href: targetPath });
    }
  });

  it('maps all 7 fixed legacy aliases accurately (including #/orders -> /app/billing and #/admin -> /admin/overview)', () => {
    expect(Object.keys(LEGACY_CONSOLE_ALIASES)).toHaveLength(7);
    const expected: Record<string, string> = {
      'domain-settings': '/app/domains',
      domains: '/app/domains',
      'gmail-mailboxes': '/app/advanced-mailboxes',
      'outlook-mailboxes': '/app/advanced-mailboxes',
      'remote-connections': '/app/advanced-mailboxes',
      orders: '/app/billing',
      admin: '/admin/overview',
    };
    for (const [alias, targetPath] of Object.entries(expected)) {
      expect(resolveLegacyLocation({ pathname: '/', search: '', hash: `#/${alias}` })).toEqual({
        kind: 'normalize',
        href: targetPath,
      });
      expect(resolveLegacyLocation({ pathname: '/', search: '', hash: `#${alias}` })).toEqual({
        kind: 'normalize',
        href: targetPath,
      });
    }
  });

  it('maps all 8 case-sensitive admin?tab= aliases and falls back to /admin/overview on unknown/wrong-case tabs', () => {
    expect(Object.keys(LEGACY_ADMIN_TAB_ALIASES)).toHaveLength(8);
    const expectedTabs: Record<string, string> = {
      dns: '/admin/domains/inspections',
      domainHealth: '/admin/domains/health',
      quotaAlerts: '/admin/quota-alerts',
      plans: '/admin/billing/plans',
      orders: '/admin/billing/orders',
      shareLinks: '/admin/share-links',
      webhooks: '/admin/webhooks',
      audit: '/admin/audit',
    };
    for (const [tab, targetPath] of Object.entries(expectedTabs)) {
      expect(
        resolveLegacyLocation({ pathname: '/', search: '', hash: `#/admin?tab=${tab}` })
      ).toEqual({
        kind: 'normalize',
        href: targetPath,
      });
    }
    for (const badTab of ['foo', 'DNS', 'DomainHealth', 'dns?x=1']) {
      expect(
        resolveLegacyLocation({ pathname: '/', search: '', hash: `#/admin?tab=${badTab}` })
      ).toEqual({
        kind: 'normalize',
        href: '/admin/overview',
      });
    }
  });
});

describe('legacyRouteAdapter T02.1 boundaries', () => {
  it('separates public /pricing & #/plans from legacy console #/pricing (/app/pricing)', () => {
    expect(resolveLegacyLocation({ pathname: '/pricing', search: '', hash: '' })).toEqual({
      kind: 'noop',
    });
    expect(resolveLegacyLocation({ pathname: '/', search: '', hash: '#/plans' })).toEqual({
      kind: 'normalize',
      href: '/pricing',
    });
    expect(resolveLegacyLocation({ pathname: '/', search: '', hash: '#/pricing' })).toEqual({
      kind: 'normalize',
      href: '/app/pricing',
    });
    expect(resolveLegacyLocation({ pathname: '/login', search: '', hash: '#/pricing' })).toEqual({
      kind: 'normalize',
      href: '/login?redirect=%2Fapp%2Fpricing',
    });
    expect(resolveLegacyLocation({ pathname: '/login', search: '', hash: '#/faq' })).toEqual({
      kind: 'normalize',
      href: '/login',
    });
  });

  it('keeps root /, /home, #/home and public anchors out of console routing and normalizes navigatePublic(/home) to /', () => {
    expect(resolveLegacyLocation({ pathname: '/', search: '', hash: '' })).toEqual({ kind: 'noop' });
    expect(resolveLegacyLocation({ pathname: '/', search: '', hash: '#' })).toEqual({ kind: 'noop' });
    expect(resolveLegacyLocation({ pathname: '/', search: '', hash: '#/' })).toEqual({ kind: 'noop' });
    expect(resolveLegacyLocation({ pathname: '/', search: '', hash: '#home-main' })).toEqual({ kind: 'noop' });
    expect(resolveLegacyLocation({ pathname: '/', search: '', hash: '#how' })).toEqual({ kind: 'noop' });
    expect(resolveLegacyLocation({ pathname: '/docs', search: '', hash: '#authentication' })).toEqual({ kind: 'noop' });
    expect(resolveLegacyLocation({ pathname: '/faq', search: '', hash: '#getting-started' })).toEqual({ kind: 'noop' });
    expect(resolveLegacyLocation({ pathname: '/login', search: '', hash: '#auth-panel' })).toEqual({ kind: 'noop' });
    expect(resolveLegacyLocation({ pathname: '/home', search: '', hash: '' })).toEqual({
      kind: 'normalize',
      href: '/',
    });
    expect(resolveLegacyLocation({ pathname: '/', search: '', hash: '#/home' })).toEqual({
      kind: 'normalize',
      href: '/',
    });

    // navigatePublic('/home') 直接规范化为 `/`
    window.history.replaceState(null, '', '/app/dashboard');
    navigatePublic('/home');
    expect(window.location.pathname).toBe('/');
    expect(window.location.hash).toBe('');
  });

  it('handles blog hash aliases including invalid multi-segment/traversal slugs without falling into console', () => {
    expect(resolveLegacyLocation({ pathname: '/', search: '', hash: '#/blog' })).toEqual({
      kind: 'normalize',
      href: '/blog',
    });
    expect(resolveLegacyLocation({ pathname: '/', search: '', hash: '#/blog/first-post' })).toEqual({
      kind: 'normalize',
      href: '/blog/first-post',
    });
    expect(resolveLegacyLocation({ pathname: '/', search: '', hash: '#/blog/..' })).toEqual({
      kind: 'invalid-public',
      pathname: '/blog/..',
    });
    expect(resolveLegacyLocation({ pathname: '/', search: '', hash: '#/blog/.' })).toEqual({
      kind: 'invalid-public',
      pathname: '/blog/.',
    });
    expect(resolveLegacyLocation({ pathname: '/', search: '', hash: '#/blog/%2e%2e' })).toEqual({
      kind: 'invalid-public',
      pathname: '/blog/%2e%2e',
    });
    expect(resolveLegacyLocation({ pathname: '/', search: '', hash: '#/blog/a/b' })).toEqual({
      kind: 'invalid-public',
      pathname: '/blog/a/b',
    });

    expect(isPublicSpaPath('/blog/first-post')).toBe(true);
    expect(isPublicSpaPath('/blog/..')).toBe(false);
    expect(isPublicSpaPath('/blog/a..b')).toBe(false);
    expect(publicRouteFromLocation('/blog/first-post')).toEqual({ kind: 'blog-article', slug: 'first-post' });
    expect(publicRouteFromLocation('/blog/..')).toBeNull();
  });

  it('normalizes legacy & single-trailing-slash share URLs and rejects multi-slash/conflicting/malformed tokens', () => {
    expect(resolveShareLocation({ pathname: '/share/tok123', search: '', hash: '#key=secret' })).toEqual({
      kind: 'valid',
      token: 'tok123',
      canonicalHref: '/share/tok123#key=secret',
      needsNormalize: false,
    });
    expect(resolveShareLocation({ pathname: '/share/tok123/', search: '', hash: '' })).toEqual({
      kind: 'valid',
      token: 'tok123',
      canonicalHref: '/share/tok123',
      needsNormalize: true,
    });
    expect(resolveShareLocation({ pathname: '/share/tok123/', search: '?key=abc', hash: '' })).toEqual({
      kind: 'valid',
      token: 'tok123',
      canonicalHref: '/share/tok123?key=abc',
      needsNormalize: true,
    });
    expect(resolveShareLocation({ pathname: '/', search: '', hash: '#/share/tok123?key=secret' })).toEqual({
      kind: 'valid',
      token: 'tok123',
      canonicalHref: '/share/tok123#key=secret',
      needsNormalize: true,
    });
    expect(resolveShareLocation({ pathname: '/', search: '', hash: '#/share/tok123' })).toEqual({
      kind: 'valid',
      token: 'tok123',
      canonicalHref: '/share/tok123',
      needsNormalize: true,
    });
    expect(resolveShareLocation({ pathname: '/share///tok123', search: '', hash: '' })).toEqual({
      kind: 'invalid',
      reason: 'malformed-token',
    });
    expect(resolveShareLocation({ pathname: '/share/tok123//', search: '', hash: '' })).toEqual({
      kind: 'invalid',
      reason: 'malformed-token',
    });
    expect(resolveShareLocation({ pathname: '/share/tokA', search: '', hash: '#/share/tokB' })).toEqual({
      kind: 'invalid',
      reason: 'conflicting-tokens',
    });
    expect(resolveShareLocation({ pathname: '/share/a/b', search: '', hash: '' })).toEqual({
      kind: 'invalid',
      reason: 'malformed-token',
    });
    expect(resolveShareLocation({ pathname: '/', search: '', hash: '#/share/a/b' })).toEqual({
      kind: 'invalid',
      reason: 'malformed-token',
    });
  });

  it('strips payment gateway params from both legacy /#/billing and standard /app/billing returns', () => {
    expect(
      resolveLegacyLocation({
        pathname: '/',
        search: '',
        hash: '#/billing?trade_no=202601&out_trade_no=ORD1&sign=abc&sign_type=MD5&money=9.90&trade_status=TRADE_SUCCESS',
      })
    ).toEqual({
      kind: 'normalize',
      href: '/app/billing',
    });
    expect(
      resolveLegacyLocation({
        pathname: '/app/billing',
        search: '?trade_no=202601&sign=abc&money=9.90&trade_status=TRADE_SUCCESS',
        hash: '',
      })
    ).toEqual({
      kind: 'normalize',
      href: '/app/billing',
    });
  });

  it('keeps standard path priority on cold load while bridging runtime hashchange (e.g. api.ts 429 #/pricing)', () => {
    expect(
      resolveLegacyLocation({ pathname: '/app/billing', search: '', hash: '#/admin-audit' })
    ).toEqual({ kind: 'noop' });

    expect(
      resolveLegacyLocation(
        { pathname: '/app/api-keys', search: '', hash: '#/pricing' },
        { runtimeHashChange: true }
      )
    ).toEqual({
      kind: 'normalize',
      href: '/app/pricing',
    });
  });

  it('flags unknown legacy console hashes for toast + /app/dashboard replacement', () => {
    for (const hash of ['#/not-a-page', '#/public-mailboxes', '#/admin-temp-mail-sources']) {
      expect(resolveLegacyLocation({ pathname: '/', search: '', hash })).toEqual({
        kind: 'normalize',
        href: '/app/dashboard',
        unknownLegacyHash: true,
      });
    }
  });

  it('validates D01-D04 dynamic parameter boundaries and rejects malformed inputs', () => {
    expect(isValidPositiveIntParam('1')).toBe(true);
    expect(isValidPositiveIntParam('999999')).toBe(true);
    expect(isValidPositiveIntParam('0')).toBe(false);
    expect(isValidPositiveIntParam('-1')).toBe(false);
    expect(isValidPositiveIntParam('abc')).toBe(false);
    expect(isValidPositiveIntParam('new')).toBe(false);
    expect(isValidPositiveIntParam('1.5')).toBe(false);

    expect(isValidZoneRefParam('zone-123_abc.com')).toBe(true);
    expect(isValidZoneRefParam('id:cf-9981')).toBe(true);
    expect(isValidZoneRefParam('..')).toBe(false);
    expect(isValidZoneRefParam('a..b')).toBe(false);
    expect(isValidZoneRefParam('a/b')).toBe(false);
    expect(isValidZoneRefParam('key=secret')).toBe(false);
    expect(isValidZoneRefParam('%E0%A4%A')).toBe(false);

    expect(isKnownStandardPathname('/app/batch-review/new')).toBe(true);
    expect(isKnownStandardPathname('/app/batch-review/123')).toBe(true);
    expect(isKnownStandardPathname('/app/batch-review/abc')).toBe(false);
    expect(isKnownStandardPathname('/app/batch-review/0')).toBe(false);
    expect(isKnownStandardPathname('/app/batch-review/123/extra')).toBe(false);
    expect(isKnownStandardPathname('/admin/dns-providers/42')).toBe(true);
    expect(isKnownStandardPathname('/admin/dns-providers/0')).toBe(false);
    expect(isKnownStandardPathname('/admin/dns-providers/42/zones/z-1/records')).toBe(true);
    expect(isKnownStandardPathname('/admin/dns-providers/42/zones/bad..ref/records')).toBe(false);
    expect(isKnownStandardPathname('/app/does-not-exist')).toBe(false);
    expect(isKnownStandardPathname('/admin/does-not-exist')).toBe(false);
  });
});

describe('sanitizeLoginRedirect & buildLoginRedirectHref / buildInstallRedirectHref', () => {
  it('accepts valid targets, strips secrets/plaintext search, and preserves non-sensitive has_q=1 (H2)', () => {
    expect(sanitizeLoginRedirect('/app/pricing')).toBe('/app/pricing');
    expect(sanitizeLoginRedirect('/app/batch-review/new')).toBe('/app/batch-review/new');
    expect(sanitizeLoginRedirect('/app/batch-review/123')).toBe('/app/batch-review/123');
    expect(sanitizeLoginRedirect('/admin/billing/orders?status=pending&page=2')).toBe(
      '/admin/billing/orders?status=pending&page=2'
    );
    expect(sanitizeLoginRedirect('/admin/dns-providers/42/zones/z1/records')).toBe(
      '/admin/dns-providers/42/zones/z1/records'
    );
    // H2：明文搜索词与密钥必须剥离，但非敏感 has_q=1 必须保留/写入以便登录后展示缺词警告与范围暂停
    expect(
      sanitizeLoginRedirect('/admin/users?role=admin&search=alice&q=secret&key=k1&api_key=ak&has_q=1#frag')
    ).toBe('/admin/users?role=admin&has_q=1');
    expect(sanitizeLoginRedirect('/admin/users?role=admin&search=alice')).toBe(
      '/admin/users?role=admin&has_q=1'
    );
    expect(sanitizeLoginRedirect('/admin/users?role=admin&has_q=1')).toBe(
      '/admin/users?role=admin&has_q=1'
    );
    // 无搜索词时仅剥离敏感参数，不凭空附加 has_q=1
    expect(sanitizeLoginRedirect('/admin/users?role=admin&key=k1&token=t1')).toBe(
      '/admin/users?role=admin'
    );
    expect(sanitizeLoginRedirect('#/pricing')).toBe('/app/pricing');
    expect(buildLoginRedirectHref('/app/pricing')).toBe('/login?redirect=%2Fapp%2Fpricing');
    expect(buildInstallRedirectHref('/app/billing?page=2')).toBe(
      '/install?redirect=%2Fapp%2Fbilling%3Fpage%3D2'
    );
    expect(buildInstallRedirectHref('https://evil.com')).toBe('/install');
  });

  it('rejects external, protocol-relative, nested auth, share, api, unknown and invalid-param redirects', () => {
    const malicious = [
      '',
      'https://evil.com/app/dashboard',
      'http://evil.com',
      '//evil.com/app/dashboard',
      '/\\evil.com',
      'javascript:alert(1)',
      '/login',
      '/login?redirect=%2Fapp%2Fdashboard',
      '/register',
      '/install',
      '/share/abc',
      '/api/emails',
      '/unknown-path',
      '/app/does-not-exist',
      '/admin/does-not-exist',
      '/app/batch-review/abc',
      '/app/batch-review/0',
      '/admin/dns-providers/abc',
      '/admin/dns-providers/1/zones/bad..ref/records',
    ];
    for (const candidate of malicious) {
      expect(sanitizeLoginRedirect(candidate), `should reject: ${candidate}`).toBeNull();
    }
    expect(buildLoginRedirectHref('https://evil.com')).toBe('/login');
  });
});

describe('admin route permission matrix & supply-only inventory rule', () => {
  it('enforces independent hardcoded 28-entry permission matrix for all admin routes', () => {
    expect(EXPECTED_28_ADMIN_ROUTE_RULES).toHaveLength(28);
    expect(Object.keys(ADMIN_ROUTE_ACCESS_RULES)).toHaveLength(28);

    const regular = makeUser({ role: 'user' });
    const root = makeUser({ role: 'admin', is_root: true });
    const exportsOnly = makeUser({ role: 'admin', admin_permissions: ['exports'] });

    expect(hasAnyAdminAccess(regular)).toBe(false);
    expect(hasAnyAdminAccess(exportsOnly)).toBe(false);
    expect(firstPermittedAdminPath(regular)).toBeNull();
    expect(firstPermittedAdminPath(exportsOnly)).toBeNull();

    for (const rule of EXPECTED_28_ADMIN_ROUTE_RULES) {
      expect(canAccessAdminPath(root, rule.path), `root -> ${rule.path}`).toBe(true);
      expect(canAccessAdminPath(regular, rule.path), `user -> ${rule.path}`).toBe(false);
      expect(canAccessAdminPath(exportsOnly, rule.path), `exportsOnly -> ${rule.path}`).toBe(false);

      const deniedAdmin = makeUser({ role: 'admin', admin_permissions: [rule.deniedPermission] });
      expect(
        canAccessAdminPath(deniedAdmin, rule.path),
        `${rule.deniedPermission} should be denied ${rule.path}`
      ).toBe(false);

      if (rule.anyBusinessPermission) {
        const ordersAdmin = makeUser({ role: 'admin', admin_permissions: ['orders'] });
        expect(canAccessAdminPath(ordersAdmin, rule.path), `orders -> ${rule.path}`).toBe(true);
      } else if (rule.allowedPermissions) {
        for (const perm of rule.allowedPermissions) {
          const allowedAdmin = makeUser({ role: 'admin', admin_permissions: [perm] });
          expect(canAccessAdminPath(allowedAdmin, rule.path), `${perm} -> ${rule.path}`).toBe(true);
        }
      }
    }

    const ordersOnly = makeUser({ role: 'admin', admin_permissions: ['orders'] });
    const supplyOnly = makeUser({ role: 'admin', admin_permissions: ['supply'] });
    const inventoryOnly = makeUser({ role: 'admin', admin_permissions: ['inventory'] });
    const txAdmin = makeUser({ role: 'admin', admin_permissions: ['transactions'] });

    expect(firstPermittedAdminPath(root)).toBe('/admin/overview');
    expect(firstPermittedAdminPath(ordersOnly)).toBe('/admin/billing/orders');
    expect(firstPermittedAdminPath(supplyOnly)).toBe('/admin/mail/channels');
    expect(firstPermittedAdminPath(inventoryOnly)).toBe('/admin/mail/inventory');
    expect(firstPermittedAdminPath(txAdmin)).toBe('/admin/billing/transactions');

    // §5.7：仅有 supply 无 inventory 访问 /admin/mail/inventory 必须拒绝并标记 supply-only 提示
    expect(canAccessAdminPath(supplyOnly, '/admin/mail/inventory')).toBe(false);
    expect(isInventoryDeniedWithSupplyOnly(supplyOnly, '/admin/mail/inventory')).toBe(true);
    expect(canAccessAdminPath(inventoryOnly, '/admin/mail/inventory')).toBe(true);
    expect(isInventoryDeniedWithSupplyOnly(inventoryOnly, '/admin/mail/inventory')).toBe(false);
    expect(isInventoryDeniedWithSupplyOnly(root, '/admin/mail/inventory')).toBe(false);
  });
});
