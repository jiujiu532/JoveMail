import { createFileRoute } from '@tanstack/react-router';
import { AdminRegistryLeaf } from '../../lib/routeViews';

export const Route = createFileRoute('/_admin/admin/domains/health')({
  component: () => <AdminRegistryLeaf page="admin-domains" />,
});
