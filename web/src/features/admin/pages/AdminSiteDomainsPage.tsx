import { EmptyState } from '../../../components/shared';
import { useText } from '../../../locales';
import { AdminPageFrame } from '../components/AdminPageFrame';

export function AdminSiteDomainsPage() {
  const text = useText();
  return (
    <AdminPageFrame
      title={text.page['admin-site-domains']}
      description={text.adminPlaceholders.comingSoon}
    >
      <section className="panel grid gap-2 p-4">
        <h2 className="text-sm font-medium">{text.adminPlaceholders.siteOwned}</h2>
        <EmptyState label={text.adminPlaceholders.siteOwnedEmpty} />
      </section>
      <section className="panel grid gap-2 p-4">
        <h2 className="text-sm font-medium">{text.adminPlaceholders.siteDonated}</h2>
        <EmptyState label={text.adminPlaceholders.siteDonatedEmpty} />
      </section>
    </AdminPageFrame>
  );
}
