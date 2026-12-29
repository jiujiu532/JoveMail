import { createFileRoute } from '@tanstack/react-router';
import { AdminBillingRulesPage } from '../../features/admin/pages/AdminBillingRulesPage';

export const Route = createFileRoute('/_admin/admin/billing/rules')({
  component: AdminBillingRulesPage,
});
