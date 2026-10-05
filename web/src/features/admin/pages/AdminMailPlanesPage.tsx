import { useEffect, useState } from 'react';
import { useMutation, useQueryClient } from '@tanstack/react-query';
import { toast } from 'sonner';
import type { MailPlanes } from '../../../api';
import { patchJSON } from '../../../api';
import { Button, Input, Switch } from '../../../components/ui';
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
  const [domainBuyMin, setDomainBuyMin] = useState(1);
  const [domainBuyMax, setDomainBuyMax] = useState(20);
  const [domainTtlMin, setDomainTtlMin] = useState(0);
  const [domainTtlMax, setDomainTtlMax] = useState(72);

  useEffect(() => {
    if (!planes.data) return;
    setDomainEnabled(planes.data.domain_enabled);
    setAdvancedEnabled(planes.data.advanced_enabled);
    setPublicEnabled(planes.data.public_enabled);
    setDomainBuyMin(planes.data.domain_buy_min ?? 1);
    setDomainBuyMax(planes.data.domain_buy_max ?? 20);
    setDomainTtlMin(planes.data.domain_ttl_min_hours ?? 0);
    setDomainTtlMax(planes.data.domain_ttl_max_hours ?? 72);
  }, [planes.data]);

  const save = useMutation({
    mutationFn: () =>
      patchJSON<MailPlanes>('/api/admin/mail-planes', {
        domain_enabled: domainEnabled,
        advanced_enabled: advancedEnabled,
        public_enabled: publicEnabled,
        domain_buy_min: domainBuyMin,
        domain_buy_max: domainBuyMax,
        domain_ttl_min_hours: domainTtlMin,
        domain_ttl_max_hours: domainTtlMax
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
        <label className="ops-switch-row">
          <span className="ops-switch-copy">
            <strong>{text.adminPlaceholders.domainPlane}</strong>
          </span>
          <Switch checked={domainEnabled} onCheckedChange={setDomainEnabled} />
        </label>
        <label className="ops-switch-row">
          <span className="ops-switch-copy">
            <strong>{text.adminPlaceholders.advancedPlane}</strong>
          </span>
          <Switch checked={advancedEnabled} onCheckedChange={setAdvancedEnabled} />
        </label>
        <label className="ops-switch-row">
          <span className="ops-switch-copy">
            <strong>{text.adminPlaceholders.publicPlane}</strong>
          </span>
          <Switch checked={publicEnabled} onCheckedChange={setPublicEnabled} />
        </label>
        <div className="ops-form-grid ops-form-grid-2">
          <label className="ops-field">
            <span className="ops-field-label">{text.adminPlaceholders.domainBuyMin}</span>
            <Input
              className="ops-compact-number"
              controlSize="sm"
              type="number"
              min={1}
              value={String(domainBuyMin)}
              onChange={(event) => setDomainBuyMin(Number(event.target.value) || 1)}
            />
          </label>
          <label className="ops-field">
            <span className="ops-field-label">{text.adminPlaceholders.domainBuyMax}</span>
            <Input
              className="ops-compact-number"
              controlSize="sm"
              type="number"
              min={1}
              value={String(domainBuyMax)}
              onChange={(event) => setDomainBuyMax(Number(event.target.value) || 1)}
            />
          </label>
          <label className="ops-field">
            <span className="ops-field-label">{text.adminPlaceholders.domainTtlMin}</span>
            <Input
              className="ops-compact-number"
              controlSize="sm"
              type="number"
              min={0}
              value={String(domainTtlMin)}
              onChange={(event) => setDomainTtlMin(Number(event.target.value) || 0)}
            />
          </label>
          <label className="ops-field">
            <span className="ops-field-label">{text.adminPlaceholders.domainTtlMax}</span>
            <Input
              className="ops-compact-number"
              controlSize="sm"
              type="number"
              min={0}
              value={String(domainTtlMax)}
              onChange={(event) => setDomainTtlMax(Number(event.target.value) || 0)}
            />
          </label>
        </div>
      </section>
    </AdminPageFrame>
  );
}
