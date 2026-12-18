import {
  BookOpen,
  Globe2,
  Inbox,
  KeyRound,
  LayoutDashboard,
  ListChecks,
  LogIn,
  Mail,
  Megaphone,
  MessageSquare,
  Network,
  ReceiptText,
  ScanSearch,
  Settings,
  Share2,
  Shield,
  ShieldCheck,
  Ticket,
  Unplug,
  UserCog,
  Wallet,
  Webhook,
  type LucideIcon,
} from 'lucide-react';
import type { User } from '../../api';
import type { AdminPageId, ConsoleMode } from '../../features/admin/pageIds';
import { getAdminSection } from '../../features/admin/sectionRegistry';
import type zhCN from '../../locales/zh-CN';
import type { Page } from '../../store';
import { modeOfPage } from '../../features/admin/pageIds';
import { pageTitle } from './navGroups';

export { isAdminConsolePage, modeOfPage, type ConsoleMode } from '../../features/admin/pageIds';

import { canOpenAdminPage } from '../../features/admin/permissions';

export type NavItem = { page: Page; label: string; icon: LucideIcon };
export type NavHub = { id: string; label: string; icon: LucideIcon; tabs: NavItem[] };
export type BreadcrumbSegment = {
  label: string;
  page?: Page;
  kind: 'root' | 'group' | 'hub' | 'current';
};
export type MailPlaneNavFlags = {
  domainEnabled?: boolean;
  advancedEnabled?: boolean;
};

type LocaleText = typeof zhCN;
type LeafDef = Pick<NavItem, 'page' | 'icon'> & {
  labelKey?: keyof LocaleText['navHubs'];
};
type HubDef = {
  id: keyof LocaleText['navHubs'];
  icon: LucideIcon;
  tabs: [LeafDef, LeafDef, ...LeafDef[]];
};
type NavSections = {
  mainGroups: { title: string; items: NavItem[] }[];
  footerItems: NavItem[];
};

const workspaceGroups: {
  title: keyof LocaleText['navGroup'];
  items: ((LeafDef | HubDef) & { gate?: keyof MailPlaneNavFlags })[];
}[] = [
  { title: 'overview', items: [{ page: 'dashboard', icon: LayoutDashboard }] },
  {
    title: 'mailWorkspaces',
    items: [
      { page: 'inbox', icon: Inbox, gate: 'domainEnabled' },
      { page: 'advanced-mailboxes', icon: Mail, gate: 'advancedEnabled' },
      { page: 'batch-review', icon: ListChecks },
    ],
  },
  {
    title: 'assets',
    items: [
      { page: 'domain-management', icon: Globe2 },
      { page: 'external-accounts', icon: Unplug },
      { page: 'share-links', icon: Share2 },
      {
        id: 'billing',
        icon: Wallet,
        tabs: [
          { page: 'pricing', icon: Wallet },
          { page: 'billing', icon: ReceiptText },
          { page: 'redeem', icon: Ticket },
        ],
      },
    ],
  },
  {
    title: 'developer',
    items: [
      { page: 'api-keys', icon: KeyRound },
      { page: 'webhooks', icon: Webhook },
      { page: 'extractor-rules', icon: ScanSearch },
      { page: 'api-docs', icon: BookOpen },
    ],
  },
];

const workspaceFooter: (LeafDef | HubDef)[] = [
  { page: 'feedback', icon: MessageSquare },
];

function adminPage(page: AdminPageId): LeafDef {
  return { page, icon: getAdminSection(page)?.icon ?? Shield };
}

const adminItems: (LeafDef | HubDef)[] = [
  adminPage('admin-overview'),
  {
    id: 'adminSupply',
    icon: Inbox,
    tabs: [
      adminPage('admin-mail-planes'),
      adminPage('admin-remote-pools'),
    ],
  },
  {
    id: 'adminDomainsDns',
    icon: Globe2,
    tabs: [
      adminPage('admin-site-domains'),
      adminPage('admin-domains'),
      adminPage('admin-dns'),
      { page: 'dns-providers', icon: Network },
    ],
  },
  adminPage('admin-domain-rewards'),
  {
    id: 'adminUsersQuota',
    icon: UserCog,
    tabs: [{ page: 'users', icon: UserCog }, adminPage('admin-quota-alerts')],
  },
  {
    id: 'adminCommerce',
    icon: ReceiptText,
    tabs: [adminPage('admin-plans'), adminPage('admin-orders'), adminPage('admin-cdk')],
  },
  {
    id: 'adminGovernance',
    icon: ShieldCheck,
    tabs: [
      adminPage('admin-feedback'),
      adminPage('admin-share-links'),
      adminPage('admin-webhooks'),
      adminPage('admin-audit'),
    ],
  },
  {
    id: 'adminSiteSettings',
    icon: Settings,
    tabs: [
      { page: 'admin-oauth', icon: LogIn },
      { page: 'announcements', icon: Megaphone },
    ],
  },
];

// 中心不占用新路由。首个页签是侧栏落点，任一子页都能反查同一个中心。
const hubByPage = new Map<Page, HubDef>();
for (const entry of [
  ...workspaceGroups.flatMap((group) => group.items),
  ...workspaceFooter,
  ...adminItems,
]) {
  if ('tabs' in entry) {
    for (const tab of entry.tabs) hubByPage.set(tab.page, entry);
  }
}

const workspaceGroupByPage = new Map<Page, keyof LocaleText['navGroup']>();
for (const group of workspaceGroups) {
  for (const item of group.items) {
    if ('tabs' in item) {
      for (const tab of item.tabs) workspaceGroupByPage.set(tab.page, group.title);
    } else {
      workspaceGroupByPage.set(item.page, group.title);
    }
  }
}

function navItem(entry: LeafDef | HubDef, text: LocaleText): NavItem {
  if ('tabs' in entry) {
    return { page: entry.tabs[0].page, label: text.navHubs[entry.id], icon: entry.icon };
  }
  return {
    page: entry.page,
    label: entry.labelKey ? text.navHubs[entry.labelKey] : pageTitle(entry.page, text),
    icon: entry.icon,
  };
}

export function findHubByPage(page: Page, text: LocaleText, user?: User): NavHub | null {
  const hub = hubByPage.get(page);
  if (!hub) return null;
  const tabs = user && modeOfPage(page) === 'admin' ? hub.tabs.filter((tab) => canOpenAdminPage(user, tab.page)) : hub.tabs;
  if (!tabs.some((tab) => tab.page === page)) return null;
  return {
    id: hub.id,
    label: text.navHubs[hub.id],
    icon: hub.icon,
    tabs: tabs.map((tab) => navItem(tab, text)),
  };
}

export function getPageBreadcrumb(page: Page, text: LocaleText, user?: User): BreadcrumbSegment[] {
  const mode = modeOfPage(page);
  const homePage: Page = mode === 'admin' ? (user ? firstAdminPage(user) ?? 'dashboard' : 'admin-overview') : 'dashboard';
  const segments: BreadcrumbSegment[] = [
    {
      label: text.navMode[mode],
      page: page === homePage ? undefined : homePage,
      kind: 'root',
    },
  ];

  const hub = findHubByPage(page, text, user);
  if (hub) {
    segments.push({
      label: hub.label,
      page: page === hub.tabs[0].page ? undefined : hub.tabs[0].page,
      kind: 'hub',
    });
  } else if (mode === 'workspace') {
    const groupKey = workspaceGroupByPage.get(page);
    if (groupKey && groupKey !== 'overview') {
      segments.push({
        label: text.navGroup[groupKey],
        kind: 'group',
      });
    }
  }

  segments.push({
    label: pageTitle(page, text),
    kind: 'current',
  });
  return segments;
}

function adminLandingPage(user: User, item: LeafDef | HubDef) {
  const pages = 'tabs' in item ? item.tabs : [item];
  return pages.find((tab) => canOpenAdminPage(user, tab.page))?.page;
}

export function firstAdminPage(user: User) {
  for (const item of adminItems) {
    const page = adminLandingPage(user, item);
    if (page) return page;
  }
}

export function getConsoleNavSections(
  user: User,
  mode: ConsoleMode,
  text: LocaleText,
  planes: MailPlaneNavFlags = {}
): NavSections {
  if (mode === 'admin') {
    if (user.role !== 'admin') return { mainGroups: [], footerItems: [] };
    const items = adminItems.flatMap((item) => {
      const page = adminLandingPage(user, item);
      return page ? [{ ...navItem(item, text), page }] : [];
    });
    if (!items.length) return { mainGroups: [], footerItems: [] };
    return { mainGroups: [{ title: text.navMode.admin, items }], footerItems: [] };
  }
  const mainGroups = workspaceGroups
    .map(({ title, items }) => ({
      title: text.navGroup[title],
      items: items
        .filter(({ gate }) => !gate || planes[gate] !== false)
        .map((item) => navItem(item, text)),
    }))
    .filter(({ items }) => items.length > 0);
  return { mainGroups, footerItems: workspaceFooter.map((item) => navItem(item, text)) };
}

export function getCommandPaletteEntries(
  user: User,
  text: LocaleText,
  planes: MailPlaneNavFlags = {}
): Array<NavItem & { groupTitle: string; hubLabel?: string }> {
  // 先复用侧栏的角色与平面过滤，再将可见中心展开为直达命令。
  const workspace = getConsoleNavSections(user, 'workspace', text, planes);
  const admin = getConsoleNavSections(user, 'admin', text, planes);
  const groups = [
    ...workspace.mainGroups,
    { title: text.navMode.workspace, items: workspace.footerItems },
    ...admin.mainGroups,
  ];
  return groups.flatMap(({ title: groupTitle, items }) =>
    items.flatMap((item) => {
      const hub = findHubByPage(item.page, text, user);
      if (!hub) return [{ ...item, groupTitle }];
      return hub.tabs.map((tab) => ({ ...tab, groupTitle, hubLabel: hub.label }));
    })
  );
}
