import { useState } from 'react';
import { useMutation, useQueryClient } from '@tanstack/react-query';
import { SlidersHorizontal } from 'lucide-react';
import { toast } from 'sonner';
import type { MailPlanes } from '../../../api';
import { patchJSON } from '../../../api';
import { Button, Input, Switch } from '../../../components/ui';
import { InfoTip } from '../../../components/shared';
import { useMailPlanes } from '../../../hooks/useMailPlanes';
import { queryKeys } from '../../../lib/queryKeys';
import { useText } from '../../../locales';
import { AdminPageFrame } from '../components/AdminPageFrame';

export function AdminMailPlanesPage({ embedded = false }: { embedded?: boolean }) {
  const text = useText();
  const queryClient = useQueryClient();
  const planes = useMailPlanes();
  const labels = text.adminPlaceholders;
  const saved = {
    domain_enabled: planes.data?.domain_enabled,
    advanced_enabled: planes.data?.advanced_enabled,
    public_enabled: planes.data?.public_enabled,
    domain_buy_min: planes.data?.domain_buy_min,
    domain_buy_max: planes.data?.domain_buy_max,
    domain_ttl_min_hours: planes.data?.domain_ttl_min_hours,
    domain_ttl_max_hours: planes.data?.domain_ttl_max_hours
  };
  const [draft, setDraft] = useState<Partial<typeof saved>>({});
  const form = { ...saved, ...draft };

  function edit<K extends keyof typeof saved>(key: K, value: (typeof saved)[K]) {
    setDraft((current) => {
      const next = { ...current, [key]: value };
      if (saved[key] === value) delete next[key];
      return next;
    });
  }

  const switches = [
    ['domain_enabled', labels.domainPlane],
    ['advanced_enabled', labels.advancedPlane],
    ['public_enabled', labels.publicPlane]
  ] as const;
  const limits = [
    ['domain_buy_min', labels.domainBuyMin, 1],
    ['domain_buy_max', labels.domainBuyMax, 1],
    ['domain_ttl_min_hours', labels.domainTtlMin, 0],
    ['domain_ttl_max_hours', labels.domainTtlMax, 0]
  ] as const;
  const changes = [...switches, ...limits].filter(([key]) => form[key] !== saved[key]);
  const dirty = changes.length > 0;
  const incomplete = switches.some(([key]) => typeof saved[key] !== 'boolean') ||
    limits.some(([key, , min]) => {
      const value = saved[key];
      return value === undefined || !Number.isSafeInteger(value) || value < min;
    });
  const verified = planes.isSuccess && !planes.isStale && !planes.isFetching && !incomplete;

  const save = useMutation({
    mutationFn: () => patchJSON<MailPlanes>('/api/admin/mail-planes',
      Object.fromEntries(changes.map(([key]) => [key, form[key]]))
    ),
    onSuccess: (data) => {
      queryClient.setQueryData(queryKeys.mailPlanes, data);
      setDraft({});
      queryClient.invalidateQueries({ queryKey: queryKeys.advancedCatalog });
      toast.success(labels.planesSaved);
    },
    onError: (error: Error) => toast.error(error.message)
  });

  const actionControls = (
    <div className="flex flex-wrap items-center gap-2">
      {dirty ? (
        <>
          <span className="status-pill status-warn" role="status">{labels.draftUnsaved}</span>
          <Button variant="ghost" size="sm" disabled={save.isPending} onClick={() => setDraft({})}>
            {labels.discardDraft}
          </Button>
        </>
      ) : null}
      <Button
        variant={dirty ? 'primary' : 'secondary'}
        size={embedded ? 'sm' : 'md'}
        loading={save.isPending}
        disabled={!dirty || !verified}
        onClick={() => save.mutate()}
      >
        {labels.savePlanes}
      </Button>
    </div>
  );

  const body = (
    <section className="panel supply-section-card" id="supply-section-planes">
      {embedded ? (
        <div className="supply-section-head">
          <div className="supply-section-title">
            <span className="supply-section-icon" aria-hidden="true">
              <SlidersHorizontal size={15} />
            </span>
            <h2>{text.page['admin-mail-planes']}</h2>
            <InfoTip wide text={labels.planeHint} />
          </div>
          <div className="supply-section-actions">{actionControls}</div>
        </div>
      ) : null}
      <div className="supply-section-body">
        {!verified && (
          <div className="ops-supply-banner" role="alert">
            <span className="text-xs font-medium text-[var(--warn)]">{labels.settingsUnverified}</span>
            <Button variant="secondary" size="sm" loading={planes.isFetching} onClick={() => planes.refetch()}>
              {text.common.retry}
            </Button>
          </div>
        )}
        <div className="ops-toggle-grid supply-plane-grid" data-onboarding-target="admin-mail-planes">
          {switches.map(([key, label]) => {
            const isChanged = form[key] !== saved[key];
            return (
              <div
                key={key}
                className={`ops-plane-card ops-toggle-card ${form[key] ? 'is-enabled' : ''} ${isChanged ? 'is-dirty' : ''}`}
              >
                <div className="ops-toggle-card-head">
                  <div className="ops-toggle-card-copy">
                    <div className="ops-toggle-card-title-row">
                      <strong>{label}</strong>
                      {isChanged && (
                        <span className="ops-draft-badge" role="status">
                          <span className="ops-draft-dot" aria-hidden="true" />
                          {labels.draftUnsaved}
                        </span>
                      )}
                    </div>
                    <p className="ops-toggle-card-desc">
                      {key === 'domain_enabled' ? labels.domainPlaneDesc : null}
                      {key === 'public_enabled' ? labels.publicPlaneDesc : null}
                      {key === 'advanced_enabled' && (
                        <>
                          {verified && (saved.advanced_enabled ? labels.advancedOpen : labels.advancedClosed)}{' '}
                          {labels.advancedPoolHint}
                        </>
                      )}
                    </p>
                  </div>
                  <Switch
                    size="sm"
                    aria-label={label}
                    checked={Boolean(form[key])}
                    disabled={save.isPending}
                    onCheckedChange={(checked) => edit(key, checked)}
                  />
                </div>
              </div>
            );
          })}
        </div>
        <div className="ops-limits-grid border-t border-[var(--border)] pt-3.5">
          {limits.map(([key, label, min]) => {
            const isChanged = form[key] !== saved[key];
            return (
              <label key={key} className={`ops-inline-metric-tile ${isChanged ? 'is-dirty' : ''}`}>
                <span className="ops-inline-metric-label">{label}</span>
                <Input
                  className="ops-compact-number"
                  controlSize="sm"
                  type="number"
                  min={min}
                  disabled={save.isPending}
                  value={form[key] === undefined ? '' : String(form[key])}
                  onChange={(event) => edit(key, Number(event.target.value) || min)}
                />
              </label>
            );
          })}
        </div>
      </div>
    </section>
  );

  if (embedded) return body;

  return (
    <AdminPageFrame
      title={text.page['admin-mail-planes']}
      description={labels.planeHint}
      isLoading={planes.isLoading}
      error={!planes.isLoading && incomplete ? new Error(labels.settingsUnverified) : null}
      onRetry={() => planes.refetch()}
      actions={actionControls}
    >
      {body}
    </AdminPageFrame>
  );
}
