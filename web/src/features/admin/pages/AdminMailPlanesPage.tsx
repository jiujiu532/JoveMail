import { useEffect, useState } from 'react';
import { useMutation, useQueryClient } from '@tanstack/react-query';
import { toast } from 'sonner';
import type { MailPlanes } from '../../../api';
import { patchJSON } from '../../../api';
import { Button, Switch } from '../../../components/ui';
import { useMailPlanes } from '../../../hooks/useMailPlanes';
import { queryKeys } from '../../../lib/queryKeys';
import { useText } from '../../../locales';
import { AdminPageFrame } from '../components/AdminPageFrame';

export function AdminMailPlanesPage() {
  const text = useText();
  const queryClient = useQueryClient();
  const planes = useMailPlanes();
  const [domainEnabled, setDomainEnabled] = useState(true);
  const [advancedEnabled, setAdvancedEnabled] = useState(true);
  const [publicEnabled, setPublicEnabled] = useState(true);

  useEffect(() => {
    if (!planes.data) return;
    setDomainEnabled(planes.data.domain_enabled);
    setAdvancedEnabled(planes.data.advanced_enabled);
    setPublicEnabled(planes.data.public_enabled);
  }, [planes.data]);

  const save = useMutation({
    mutationFn: () =>
      patchJSON<MailPlanes>('/api/admin/mail-planes', {
        domain_enabled: domainEnabled,
        advanced_enabled: advancedEnabled,
        public_enabled: publicEnabled
      }),
    onSuccess: (data) => {
      queryClient.setQueryData(queryKeys.mailPlanes, data);
      queryClient.invalidateQueries({ queryKey: queryKeys.advancedCatalog });
      toast.success(text.adminPlaceholders.planesSaved);
    },
    onError: (error: Error) => toast.error(error.message)
  });

  return (
    <AdminPageFrame
      title={text.page['admin-mail-planes']}
      description={text.adminPlaceholders.planeHint}
      isLoading={planes.isLoading}
      error={planes.error instanceof Error ? planes.error : null}
      onRetry={() => planes.refetch()}
      actions={(
        <Button variant="primary" loading={save.isPending} onClick={() => save.mutate()}>
          {text.adminPlaceholders.savePlanes}
        </Button>
      )}
    >
      <section className="panel grid gap-4 p-4">
        <label className="flex items-center justify-between gap-4">
          <span>{text.adminPlaceholders.domainPlane}</span>
          <Switch checked={domainEnabled} onCheckedChange={setDomainEnabled} />
        </label>
        <label className="flex items-center justify-between gap-4">
          <span>{text.adminPlaceholders.advancedPlane}</span>
          <Switch checked={advancedEnabled} onCheckedChange={setAdvancedEnabled} />
        </label>
        <label className="flex items-center justify-between gap-4">
          <span>{text.adminPlaceholders.publicPlane}</span>
          <Switch checked={publicEnabled} onCheckedChange={setPublicEnabled} />
        </label>
      </section>
    </AdminPageFrame>
  );
}
