import { EmptyState } from '../../../components/shared';
import { Button } from '../../../components/ui';
import { useText } from '../../../locales';
import { AdminPageFrame } from '../components/AdminPageFrame';

export function AdminCdkPage() {
  const text = useText();
  return (
    <AdminPageFrame
      title={text.page['admin-cdk']}
      description={text.adminPlaceholders.comingSoon}
      actions={(
        <Button disabled title={text.adminPlaceholders.cdkIssueDisabled}>
          {text.adminPlaceholders.cdkIssue}
        </Button>
      )}
    >
      <EmptyState label={text.adminPlaceholders.empty} />
    </AdminPageFrame>
  );
}
