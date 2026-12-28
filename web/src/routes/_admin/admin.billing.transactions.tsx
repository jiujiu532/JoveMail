import { createFileRoute } from '@tanstack/react-router';
import { firstAdminPage } from '../../components/layout/navArchitecture';
import { TransitionalRouteView } from '../../components/layout/RouteStateViews';
import { canAccessAdminPath, pageToStandardPath } from '../../lib/routeCatalog';
import { useAppRouteRuntime } from '../../lib/routeRuntimeContext';

export const Route = createFileRoute('/_admin/admin/billing/transactions')({
  component: AdminBillingTransactionsRouteComponent,
});

function AdminBillingTransactionsRouteComponent() {
  const { user } = useAppRouteRuntime();

  let fallbackPath = '/app/dashboard';
  let fallbackLabelZh = '返回工作台';
  let fallbackLabelEn = 'Back to Workspace';

  if (canAccessAdminPath(user, '/admin/billing/orders')) {
    fallbackPath = '/admin/billing/orders';
    fallbackLabelZh = '前往订单管理';
    fallbackLabelEn = 'Open Orders';
  } else {
    const otherAdminPage = user ? firstAdminPage(user) : undefined;
    const otherAdminPath = otherAdminPage ? pageToStandardPath(otherAdminPage) : null;
    if (otherAdminPath && canAccessAdminPath(user, otherAdminPath)) {
      fallbackPath = otherAdminPath;
      fallbackLabelZh = '进入可用后台入口';
      fallbackLabelEn = 'Open available admin page';
    }
  }

  return (
    <TransitionalRouteView
      titleZh="资金流水"
      titleEn="Wallet Transactions"
      descriptionZh="全站资金流水路由已按 transactions 权限就绪，流水表与核实交付视图将在商业计费阶段接入。"
      descriptionEn="The site-wide wallet transactions route is active and gated by the transactions permission."
      fallbackPath={fallbackPath}
      fallbackLabelZh={fallbackLabelZh}
      fallbackLabelEn={fallbackLabelEn}
    />
  );
}
