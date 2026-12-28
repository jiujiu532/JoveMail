import { createFileRoute } from '@tanstack/react-router';
import { AdminRegistryLeaf } from '../../lib/routeViews';

export const Route = createFileRoute('/_admin/admin/domains/inspections/')({
  component: () => <AdminRegistryLeaf page="admin-dns" />,
});
