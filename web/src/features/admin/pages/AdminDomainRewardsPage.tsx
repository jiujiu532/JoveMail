import { EmptyState } from '../../../components/shared';
import { useText } from '../../../locales';
import { AdminPageFrame } from '../components/AdminPageFrame';

export function AdminDomainRewardsPage() {
  const text = useText();
  return (
    <AdminPageFrame
      title={text.page['admin-domain-rewards']}
      description={text.adminPlaceholders.comingSoon}
    >
      <EmptyState label={text.adminPlaceholders.rewardsEmpty} />
    </AdminPageFrame>
  );
}
