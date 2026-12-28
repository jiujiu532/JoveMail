import { createFileRoute } from '@tanstack/react-router';
import { AdminRegistryLeaf } from '../../lib/routeViews';

export const Route = createFileRoute('/_admin/admin/domains/pool')({
  component: () => <AdminRegistryLeaf page="admin-site-domains" />,
});
