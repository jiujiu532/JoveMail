import { lazy } from 'react';
import { createFileRoute } from '@tanstack/react-router';

const AdminTransactionsPage = lazy(() =>
  import('../../features/admin/pages/AdminTransactionsPage').then((m) => ({
    default: m.AdminTransactionsPage,
  }))
);

export const Route = createFileRoute('/_admin/admin/billing/transactions')({
  component: () => <AdminTransactionsPage />,
});
