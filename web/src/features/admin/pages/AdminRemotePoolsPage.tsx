import { useEffect, useState } from 'react';
import { useMutation, useQueryClient } from '@tanstack/react-query';
import { toast } from 'sonner';
import type { MailPlaneFamily, MailPlanes } from '../../../api';
import { patchJSON } from '../../../api';
import { EmptyState } from '../../../components/shared';
import { Button, Input, Switch } from '../../../components/ui';
import { useMailPlanes } from '../../../hooks/useMailPlanes';
import { queryKeys } from '../../../lib/queryKeys';
import { remoteFamilyLabel } from '../../../lib/remoteFamilies';
import { useText } from '../../../locales';
import { AdminPageFrame } from '../components/AdminPageFrame';

export function AdminRemotePoolsPage() {
  const text = useText();
  const queryClient = useQueryClient();
  const planes = useMailPlanes();
  const [families, setFamilies] = useState<MailPlaneFamily[]>([]);

  useEffect(() => {
    if (!planes.data) return;
    setFamilies(planes.data.families.map((row) => ({ ...row })));
  }, [planes.data]);

  const save = useMutation({
    mutationFn: () => patchJSON<MailPlanes>('/api/admin/mail-planes', { families }),
    onSuccess: (data) => {
      queryClient.setQueryData(queryKeys.mailPlanes, data);
      queryClient.invalidateQueries({ queryKey: queryKeys.advancedCatalog });
      toast.success(text.adminPlaceholders.planesSaved);
    },
    onError: (error: Error) => toast.error(error.message)
  });

  return (
    <AdminPageFrame
      title={text.page['admin-remote-pools']}
      description={text.adminPlaceholders.comingSoon}
      isLoading={planes.isLoading}
      error={planes.error instanceof Error ? planes.error : null}
      onRetry={() => planes.refetch()}
      actions={(
        <Button variant="primary" loading={save.isPending} onClick={() => save.mutate()}>
          {text.adminPlaceholders.savePlanes}
        </Button>
      )}
    >
      {families.length === 0 ? (
        <EmptyState label={text.adminPlaceholders.empty} />
      ) : (
        <section className="panel grid gap-3 p-4">
          {families.map((row, index) => (
            <div key={row.family} className="flex flex-wrap items-center justify-between gap-3 border-b border-[var(--border)] pb-3 last:border-b-0 last:pb-0">
              <strong>{remoteFamilyLabel(row.family, text)}</strong>
              <div className="flex flex-wrap items-center gap-4">
                <label className="flex items-center gap-2 text-sm">
                  <span>{text.adminPlaceholders.sellEnabled}</span>
                  <Switch
                    checked={row.sell_enabled}
                    onCheckedChange={(checked) => {
                      setFamilies((current) =>
                        current.map((item, itemIndex) =>
                          itemIndex === index ? { ...item, sell_enabled: checked } : item
                        )
                      );
                    }}
                  />
                </label>
                <label className="flex items-center gap-2 text-sm">
                  <span>{text.adminPlaceholders.reclaimHours}</span>
                  <Input
                    controlSize="sm"
                    type="number"
                    min={0}
                    value={String(row.reclaim_hours)}
                    onChange={(event) => {
                      const next = Number(event.target.value);
                      setFamilies((current) =>
                        current.map((item, itemIndex) =>
                          itemIndex === index
                            ? { ...item, reclaim_hours: Number.isFinite(next) && next >= 0 ? next : 0 }
                            : item
                        )
                      );
                    }}
                  />
                </label>
              </div>
            </div>
          ))}
        </section>
      )}
    </AdminPageFrame>
  );
}
