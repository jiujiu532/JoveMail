import { createFileRoute } from '@tanstack/react-router';
import { AdminPaymentSettingsPage } from '../../features/admin/pages/AdminPaymentSettingsPage';

export const Route = createFileRoute('/_admin/admin/billing/payments')({
  component: AdminPaymentSettingsPage,
});
