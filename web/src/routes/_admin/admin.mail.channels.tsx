import { createFileRoute } from '@tanstack/react-router';
import { AdminRegistryLeaf } from '../../lib/routeViews';

export const Route = createFileRoute('/_admin/admin/mail/channels')({
  component: () => <AdminRegistryLeaf page="admin-mail-planes" />,
});
