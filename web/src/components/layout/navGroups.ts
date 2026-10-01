import {
  Activity,
  BookOpen,
  Globe2,
  Inbox,
  KeyRound,
  LayoutDashboard,
  LogIn,
  Mail,
  Mails,
  Megaphone,
  MessageSquare,
  Network,
  ReceiptText,
  ScanSearch,
  Settings,
  Share2,
  Ticket,
  Unplug,
  UserCog,
  Wallet,
  Webhook,
  type LucideIcon
} from 'lucide-react';
import type { User } from '../../api';
import { currentText } from '../../locales';
import type { Page } from '../../store';
import { adminNavSectionItems } from '../../features/admin/sectionRegistry';

export type NavLeafItem = { page: Page; label: string; icon: LucideIcon };
export type NavBranchItem = { label: string; icon: LucideIcon; items: NavLeafItem[]; defaultOpen?: boolean };
export type NavItem = NavLeafItem | NavBranchItem;

export function isNavBranch(item: NavItem): item is NavBranchItem {
  return 'items' in item;
}

export type MailPlaneNavFlags = {
  domainEnabled?: boolean;
  advancedEnabled?: boolean;
  publicEnabled?: boolean;
};

export function navGroups(
  user: User,
  text = currentText(),
  planes: MailPlaneNavFlags = {}
): { title: string; items: NavItem[] }[] {
  const domainEnabled = planes.domainEnabled !== false;
  const advancedEnabled = planes.advancedEnabled !== false;
  const publicEnabled = planes.publicEnabled !== false;
  const mailItems: NavItem[] = [
    { page: 'dashboard' as Page, label: text.page.dashboard, icon: LayoutDashboard }
  ];
  if (domainEnabled) {
    mailItems.push({ page: 'inbox' as Page, label: text.page.inbox, icon: Inbox });
  }
  if (advancedEnabled) {
    mailItems.push({ page: 'advanced-mailboxes' as Page, label: text.page['advanced-mailboxes'], icon: Mail });
  }
  if (publicEnabled) {
    mailItems.push({ page: 'public-mailboxes' as Page, label: text.page['public-mailboxes'], icon: Mails });
  }
  mailItems.push(
    { page: 'domain-management' as Page, label: text.page['domain-management'], icon: Globe2 },
    { page: 'share-links' as Page, label: text.page['share-links'], icon: Share2 },
    { page: 'external-accounts' as Page, label: text.page['external-accounts'], icon: Unplug },
    { page: 'feedback' as Page, label: text.page.feedback, icon: MessageSquare }
  );

  const groups: { title: string; items: NavItem[] }[] = [
    {
      title: text.nav.mail,
      items: mailItems
    },
    {
      title: text.nav.automation,
      items: [
        { page: 'api-keys' as Page, label: text.page['api-keys'], icon: KeyRound },
        { page: 'webhooks' as Page, label: text.page.webhooks, icon: Webhook },
        { page: 'extractor-rules' as Page, label: text.page['extractor-rules'] || '提取规则', icon: ScanSearch },
        { page: 'api-docs' as Page, label: text.page['api-docs'], icon: BookOpen }
      ]
    },
    {
      title: text.nav.billing,
      items: [
        { page: 'pricing' as Page, label: text.page.pricing, icon: Wallet },
        { page: 'billing' as Page, label: text.page.billing, icon: ReceiptText },
        { page: 'redeem' as Page, label: text.page.redeem, icon: Ticket }
      ]
    }
  ];
  if (user.role === 'admin') {
    const adminSections = adminNavSectionItems(text);
    groups.push({
      title: text.nav.admin,
      items: [
        adminSections.overview,
        {
          label: text.nav.adminMailResources,
          icon: Inbox,
          defaultOpen: false,
          items: [
            adminSections.mailPlanes,
            adminSections.remotePools,
            adminSections.siteDomains,
            adminSections.domainRewards,
            adminSections.tempMailSources
          ]
        },
        {
          label: text.nav.adminAccounts,
          icon: UserCog,
          defaultOpen: false,
          items: [
            { page: 'users' as Page, label: text.page.users, icon: UserCog },
            adminSections.quotaAlerts,
            adminSections.plans,
            adminSections.orders,
            adminSections.cdk
          ]
        },
        {
          label: text.nav.adminOperations,
          icon: Activity,
          defaultOpen: false,
          items: [
            adminSections.dns,
            adminSections.domains,
            adminSections.audit
          ]
        },
        {
          label: text.nav.adminGovernance,
          icon: Network,
          defaultOpen: false,
          items: [
            adminSections.shareLinks,
            adminSections.webhooks,
            adminSections.feedback
          ]
        },
        {
          label: text.nav.adminSettings,
          icon: Settings,
          defaultOpen: false,
          items: [
            { page: 'admin-oauth' as Page, label: text.page['admin-oauth'], icon: LogIn },
            { page: 'announcements' as Page, label: text.page.announcements, icon: Megaphone }
          ]
        }
      ]
    });
  }
  return groups;
}

export function pageTitle(page: Page, text = currentText()) {
  return text.page[page];
}
