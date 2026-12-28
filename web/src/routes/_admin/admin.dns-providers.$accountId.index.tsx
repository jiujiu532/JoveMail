import { createFileRoute } from '@tanstack/react-router';
import { DnsProviderAccountLeaf } from '../../lib/routeViews';

export const Route = createFileRoute('/_admin/admin/dns-providers/$accountId/')({
  component: DnsAccountRouteComponent,
});

function DnsAccountRouteComponent() {
  const { accountId } = Route.useParams();
  return <DnsProviderAccountLeaf accountId={accountId} />;
}
