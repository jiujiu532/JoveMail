import { createFileRoute } from '@tanstack/react-router';
import { TransitionalRouteView } from '../../components/layout/RouteStateViews';

export const Route = createFileRoute('/_admin/admin/billing/transactions')({
  component: () => (
    <TransitionalRouteView
      titleZh="资金流水"
      titleEn="Wallet Transactions"
      descriptionZh="全站资金流水路由已按 transactions 权限就绪，流水表与核实交付视图将在商业计费阶段接入。"
      descriptionEn="The site-wide wallet transactions route is active and gated by the transactions permission."
      fallbackPath="/admin/billing/orders"
      fallbackLabelZh="前往订单管理"
      fallbackLabelEn="Open Orders"
    />
  ),
});
