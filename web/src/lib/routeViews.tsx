import { lazy, Suspense, useEffect, type ReactNode } from 'react';
import { useQueryClient } from '@tanstack/react-query';
import type { User } from '../api';
import { CenteredState, LoadingState } from '../components/shared';
import { RouteNotFoundView } from '../components/layout/RouteStateViews';
import { PageHeader } from '../components/ui';
import { getAdminPageElement } from '../features/admin/sectionRegistry';
import { useText } from '../locales';
import { useAppRouteRuntime } from './routeRuntimeContext';
import { navigateViaRouter } from './routerBridge';
import {
  isValidPositiveIntParam,
  isValidZoneRefParam,
} from './routeCatalog';
import { useAppStore, type Page } from '../store';

export const LazyInstallPage = lazy(() => import('../pages/InstallPage').then((m) => ({ default: m.InstallPage })));
export const LazyLandingPage = lazy(() => import('../pages/LandingPage').then((m) => ({ default: m.LandingPage })));
export const LazyLoginPage = lazy(() => import('../pages/LoginPage').then((m) => ({ default: m.LoginPage })));
export const LazyLegalPage = lazy(() => import('../pages/LegalPage').then((m) => ({ default: m.LegalPage })));
export const LazySharedMessagePage = lazy(() => import('../pages/SharedMessagePage').then((m) => ({ default: m.SharedMessagePage })));
export const LazyPublicPricingPage = lazy(() => import('../pages/PublicPricingPage').then((m) => ({ default: m.PublicPricingPage })));
export const LazyPublicDocsPage = lazy(() => import('../pages/PublicDocsPage').then((m) => ({ default: m.PublicDocsPage })));
export const LazyFaqPage = lazy(() => import('../pages/FaqPage').then((m) => ({ default: m.FaqPage })));
export const LazyBlogIndexPage = lazy(() => import('../pages/BlogIndexPage').then((m) => ({ default: m.BlogIndexPage })));
export const LazyBlogArticlePage = lazy(() => import('../pages/BlogArticlePage').then((m) => ({ default: m.BlogArticlePage })));
export const LazyPublicStatsPage = lazy(() => import('../pages/PublicStatsPage').then((m) => ({ default: m.PublicStatsPage })));

export const LazyDashboard = lazy(() => import('../pages/Dashboard').then((m) => ({ default: m.Dashboard })));
export const LazyWorkspaceTasksPage = lazy(() =>
  import('../pages/WorkspaceTasksPage').then((m) => ({ default: m.WorkspaceTasksPage }))
);
export const LazyAdminTasksPage = lazy(() =>
  import('../features/admin/pages/AdminTasksPage').then((m) => ({ default: m.AdminTasksPage }))
);
export const LazyInboxPage = lazy(() => import('../pages/InboxPage').then((m) => ({ default: m.InboxPage })));
export const LazyBatchReviewPage = lazy(() => import('../pages/BatchReviewPage').then((m) => ({ default: m.BatchReviewPage })));
export const LazyBatchReviewDraftForm = lazy(() =>
  import('../features/batch-review/DraftForm').then((m) => ({ default: m.DraftForm }))
);
export const LazyBatchReviewTaskDetail = lazy(() =>
  import('../features/batch-review/TaskDetail').then((m) => ({ default: m.TaskDetail }))
);
export const LazyShareLinksPage = lazy(() => import('../pages/ShareLinksPage').then((m) => ({ default: m.ShareLinksPage })));
export const LazyDomainManagementPage = lazy(() => import('../pages/DomainManagementPage').then((m) => ({ default: m.DomainManagementPage })));
export const LazyDonationsPage = lazy(() => import('../pages/DonationsPage').then((m) => ({ default: m.DonationsPage })));
export const LazyAccountSettingsPage = lazy(() =>
  import('../pages/AccountSettingsPage').then((m) => ({ default: m.AccountSettingsPage }))
);
export const LazyApiKeysFeature = lazy(() => import('../features/api-keys').then((m) => ({ default: m.ApiKeysFeature })));
export const LazyWebhooksFeature = lazy(() => import('../features/webhooks').then((m) => ({ default: m.WebhooksFeature })));
export const LazyAPIDocsPage = lazy(() => import('../pages/APIDocsPage').then((m) => ({ default: m.APIDocsPage })));
export const LazyUsersPage = lazy(() => import('../pages/UsersPage').then((m) => ({ default: m.UsersPage })));
export const LazyAdminRegistrationSettingsPage = lazy(() =>
  import('../features/admin/pages/AdminRegistrationSettingsPage').then((m) => ({
    default: m.AdminRegistrationSettingsPage,
  }))
);
export const LazyAdminOAuthSettingsPage = lazy(() =>
  import('../features/admin/pages/AdminOAuthSettingsPage').then((m) => ({
    default: m.AdminOAuthSettingsPage,
  }))
);
export const LazyAdminLoginSecurityPage = lazy(() =>
  import('../features/admin/pages/AdminLoginSecurityPage').then((m) => ({
    default: m.AdminLoginSecurityPage,
  }))
);
export const LazyAdminGlobalPoliciesPage = lazy(() =>
  import('../features/admin/pages/AdminGlobalPoliciesPage').then((m) => ({
    default: m.AdminGlobalPoliciesPage,
  }))
);
export const LazyAnnouncementsPage = lazy(() => import('../pages/AnnouncementsPage').then((m) => ({ default: m.AnnouncementsPage })));
export const LazyExtractorRulesPage = lazy(() => import('../pages/ExtractorRulesPage').then((m) => ({ default: m.ExtractorRulesPage })));
export const LazyAdvancedMailboxesPage = lazy(() => import('../pages/AdvancedMailboxesPage').then((m) => ({ default: m.AdvancedMailboxesPage })));
export const LazyExternalAccountsPage = lazy(() => import('../pages/ExternalAccountsPage').then((m) => ({ default: m.ExternalAccountsPage })));
export const LazyFeedbackPage = lazy(() => import('../pages/FeedbackPage').then((m) => ({ default: m.FeedbackPage })));
export const LazyRedeemPage = lazy(() => import('../pages/RedeemPage').then((m) => ({ default: m.RedeemPage })));
export const LazyPricingPage = lazy(() => import('../pages/PricingPage').then((m) => ({ default: m.PricingPage })));
export const LazyBillingPage = lazy(() => import('../pages/BillingPage').then((m) => ({ default: m.BillingPage })));
export const LazyDNSProvidersPage = lazy(() => import('../pages/DNSProvidersPage').then((m) => ({ default: m.DNSProvidersPage })));
export const LazyAdminDomainCheckSettingsPage = lazy(() =>
  import('../features/admin/pages/AdminDomainCheckSettingsPage').then((m) => ({
    default: m.AdminDomainCheckSettingsPage,
  }))
);
export const LazyAdminDomainRewardsPage = lazy(() =>
  import('../features/admin/pages/AdminDomainRewardsPage').then((m) => ({
    default: m.AdminDomainRewardsPage,
  }))
);
export const LazyAdminDomainRewardsSettingsPage = lazy(() =>
  import('../features/admin/pages/AdminDomainRewardsSettingsPage').then((m) => ({
    default: m.AdminDomainRewardsSettingsPage,
  }))
);

export function PublicRouteSuspense({ children }: { children: ReactNode }) {
  const text = useText();
  return <Suspense fallback={<CenteredState>{text.common.loading}</CenteredState>}>{children}</Suspense>;
}

export function ConsoleRouteSuspense({ children }: { children: ReactNode }) {
  const text = useText();
  return <Suspense fallback={<LoadingState label={text.common.loading} />}>{children}</Suspense>;
}

export function AdminRegistryLeaf({ page }: { page: Page }) {
  return <ConsoleRouteSuspense>{getAdminPageElement(page)}</ConsoleRouteSuspense>;
}

export function WorkspaceInboxLeaf() {
  const { user, setReviewSelection } = useAppRouteRuntime();
  if (!user) return null;
  return (
    <ConsoleRouteSuspense>
      <LazyInboxPage
        onReview={(emails) => {
          setReviewSelection({ userId: user.id, emails });
          navigateViaRouter('/app/batch-review/new');
        }}
      />
    </ConsoleRouteSuspense>
  );
}

export function WorkspaceUserLeaf({ render }: { render: (user: User) => ReactNode }) {
  const { user } = useAppRouteRuntime();
  if (!user) return null;
  return <ConsoleRouteSuspense>{render(user)}</ConsoleRouteSuspense>;
}

export function BatchReviewNewLeaf() {
  const { user, reviewSelection, setReviewSelection } = useAppRouteRuntime();
  const text = useText();
  const isZh = useAppStore((s) => s.language) === 'zh-CN';
  const client = useQueryClient();

  useEffect(() => {
    if (reviewSelection && user && reviewSelection.userId !== user.id) {
      setReviewSelection(undefined);
    }
  }, [reviewSelection, setReviewSelection, user]);

  if (!user) return null;
  const initialEmails = reviewSelection?.userId === user.id ? reviewSelection.emails : [];

  return (
    <div className="grid min-w-0 content-start gap-4 text-sm [overflow-wrap:anywhere]">
      <PageHeader
        title={text.page['batch-review']}
        hint={
          isZh
            ? '使用已建的域名邮箱逐址核对。离页后任务继续，可随时回来查看。'
            : 'Review existing domain mailboxes address by address. Tasks continue when you leave.'
        }
      />
      <ConsoleRouteSuspense>
        <LazyBatchReviewDraftForm
          userId={user.id}
          initialEmails={initialEmails}
          onBack={() => {
            setReviewSelection(undefined);
            navigateViaRouter('/app/batch-review', { ignoreBlocker: true });
          }}
          onCreated={(task) => {
            setReviewSelection(undefined);
            // 与 features/batch-review/api.ts 的 taskKey(userId, id) 保持一致，避免首包静态引入 batch-review 模块
            client.setQueryData(['batch-tasks', user.id, task.id] as const, task);
            navigateViaRouter(`/app/batch-review/${task.id}`, {
              replace: true,
              ignoreBlocker: true,
            });
          }}
        />
      </ConsoleRouteSuspense>
    </div>
  );
}

export function BatchReviewDetailLeaf({ taskId }: { taskId: string }) {
  const { user, signedIn, setReviewSelection } = useAppRouteRuntime();
  const text = useText();
  const isZh = useAppStore((s) => s.language) === 'zh-CN';

  if (!isValidPositiveIntParam(taskId)) {
    return <RouteNotFoundView pathname={`/app/batch-review/${taskId}`} signedIn={signedIn} />;
  }
  if (!user) return null;

  const numericId = Number(taskId);
  return (
    <div className="grid min-w-0 content-start gap-4 text-sm [overflow-wrap:anywhere]">
      <PageHeader
        title={text.page['batch-review']}
        hint={
          isZh
            ? '使用已建的域名邮箱逐址核对。离页后任务继续，可随时回来查看。'
            : 'Review existing domain mailboxes address by address. Tasks continue when you leave.'
        }
      />
      <ConsoleRouteSuspense>
        <LazyBatchReviewTaskDetail
          key={numericId}
          userId={user.id}
          id={numericId}
          onBack={() => navigateViaRouter('/app/batch-review', { ignoreBlocker: true })}
          onReuse={(emails) => {
            setReviewSelection({ userId: user.id, emails });
            navigateViaRouter('/app/batch-review/new', { ignoreBlocker: true });
          }}
        />
      </ConsoleRouteSuspense>
    </div>
  );
}

export function DnsProviderAccountLeaf({ accountId }: { accountId: string }) {
  const { signedIn } = useAppRouteRuntime();
  if (!isValidPositiveIntParam(accountId)) {
    return <RouteNotFoundView pathname={`/admin/dns-providers/${accountId}`} signedIn={signedIn} />;
  }
  const numericAccountId = Number(accountId);
  return (
    <div data-dns-account-id={accountId}>
      <ConsoleRouteSuspense>
        <LazyDNSProvidersPage viewMode="account" initialAccountId={numericAccountId} />
      </ConsoleRouteSuspense>
    </div>
  );
}

export function DnsProviderZoneRecordsLeaf({
  accountId,
  zoneRef,
}: {
  accountId: string;
  zoneRef: string;
}) {
  const { signedIn } = useAppRouteRuntime();
  if (!isValidPositiveIntParam(accountId) || !isValidZoneRefParam(zoneRef, { alreadyDecoded: true })) {
    return (
      <RouteNotFoundView
        pathname={`/admin/dns-providers/${accountId}/zones/${zoneRef}/records`}
        signedIn={signedIn}
      />
    );
  }
  const numericAccountId = Number(accountId);
  return (
    <div data-dns-account-id={accountId} data-dns-zone-ref={zoneRef}>
      <ConsoleRouteSuspense>
        <LazyDNSProvidersPage
          viewMode="zone-records"
          initialAccountId={numericAccountId}
          initialZoneRef={zoneRef}
        />
      </ConsoleRouteSuspense>
    </div>
  );
}
