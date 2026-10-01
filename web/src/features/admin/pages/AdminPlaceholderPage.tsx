import { EmptyState } from '../../../components/shared';
import { useText } from '../../../locales';
import { AdminPageFrame } from '../components/AdminPageFrame';
import type { AdminPageId } from '../pageIds';

export function AdminPlaceholderPage({ page }: { page: AdminPageId }) {
  const text = useText();
  return (
    <AdminPageFrame title={text.page[page]} description={text.adminPlaceholders.comingSoon}>
      <EmptyState label={text.adminPlaceholders.empty} />
    </AdminPageFrame>
  );
}
