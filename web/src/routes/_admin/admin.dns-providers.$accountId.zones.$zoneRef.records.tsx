import { createFileRoute } from '@tanstack/react-router';
import { DnsProviderZoneRecordsLeaf } from '../../lib/routeViews';

export const Route = createFileRoute('/_admin/admin/dns-providers/$accountId/zones/$zoneRef/records')({
  component: DnsZoneRecordsRouteComponent,
});

function DnsZoneRecordsRouteComponent() {
  const { accountId, zoneRef } = Route.useParams();
  return <DnsProviderZoneRecordsLeaf accountId={accountId} zoneRef={zoneRef} />;
}
