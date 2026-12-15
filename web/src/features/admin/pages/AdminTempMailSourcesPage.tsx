import { useEffect, useMemo, useState } from 'react';
import { useMutation, useQuery, useQueryClient } from '@tanstack/react-query';
import { Mail } from 'lucide-react';
import { toast } from 'sonner';
import { InfoTip, SelectDropdown } from '../../../components/shared';
import { Button, Input, Switch } from '../../../components/ui';
import { listPublicSources, patchAdminPublicSource } from '../../public-mailbox/publicMailboxApi';
import { PUBLIC_SOURCE_IDS, type PublicCredentialMode, type PublicSource, type PublicSourceId } from '../../public-mailbox/types';
import { queryKeys } from '../../../lib/queryKeys';
import { useText } from '../../../locales';
import { useAppStore } from '../../../store';
import { AdminPageFrame } from '../components/AdminPageFrame';

type Draft = {
  enabled: boolean;
  credential_mode: PublicCredentialMode;
  site_secret: string;
  base_url: string;
};

const EMPTY_DRAFT: Draft = {
  enabled: true,
  credential_mode: 'none',
  site_secret: '',
  base_url: ''
};

function sourceLabel(sourceId: PublicSourceId, text: ReturnType<typeof useText>) {
  switch (sourceId) {
    case 'gptmail':
      return text.placeholders.publicSourceGptmail;
    case 'yyds':
      return text.placeholders.publicSourceYyds;
    case 'mailtm':
      return text.placeholders.publicSourceMailtm;
    case 'guerrilla':
      return text.placeholders.publicSourceGuerrilla;
    case 'tempmaillol':
      return text.placeholders.publicSourceTempmaillol;
    default:
      return sourceId;
  }
}

function draftFromSource(row: PublicSource | undefined): Draft {
  if (!row) return { ...EMPTY_DRAFT };
  return {
    enabled: row.enabled,
    credential_mode: row.credential_mode,
    site_secret: '',
    base_url: ''
  };
}

export function AdminTempMailSourcesPage({ embedded = false }: { embedded?: boolean }) {
  const text = useText();
  const isZh = useAppStore((state) => state.language) === 'zh-CN';
  const labels = text.adminPlaceholders;
  const queryClient = useQueryClient();
  const sourcesQuery = useQuery({
    queryKey: queryKeys.publicSources,
    queryFn: listPublicSources
  });
  const byId = useMemo(() => {
    const map = new Map<PublicSourceId, PublicSource>();
    for (const row of sourcesQuery.data?.items ?? []) map.set(row.source_id, row);
    return map;
  }, [sourcesQuery.data?.items]);
  const [drafts, setDrafts] = useState<Record<PublicSourceId, Draft>>({} as Record<PublicSourceId, Draft>);

  useEffect(() => {
    setDrafts((current) => {
      let changed = false;
      const next = { ...current };
      for (const id of PUBLIC_SOURCE_IDS) {
        const row = byId.get(id);
        const existing = next[id];
        if (!existing) {
          next[id] = draftFromSource(row);
          changed = true;
          continue;
        }
        if (
          row &&
          existing.site_secret === '' &&
          existing.base_url === '' &&
          (existing.enabled !== row.enabled || existing.credential_mode !== row.credential_mode)
        ) {
          next[id] = { ...existing, enabled: row.enabled, credential_mode: row.credential_mode };
          changed = true;
        }
      }
      return changed ? next : current;
    });
  }, [byId]);

  const save = useMutation({
    mutationFn: (sourceId: PublicSourceId) => {
      const draft = drafts[sourceId] ?? EMPTY_DRAFT;
      return patchAdminPublicSource(sourceId, {
        enabled: draft.enabled,
        credential_mode: draft.credential_mode,
        base_url: draft.base_url.trim() || undefined,
        site_secret: draft.site_secret.trim() || undefined
      });
    },
    onSuccess: async (_data, sourceId) => {
      setDrafts((current) => ({
        ...current,
        [sourceId]: { ...(current[sourceId] ?? EMPTY_DRAFT), site_secret: '', base_url: '' }
      }));
      toast.success(labels.sourceSaved);
      await queryClient.invalidateQueries({ queryKey: queryKeys.publicSources });
    },
    onError: (error: Error) => toast.error(error.message)
  });

  const modeOptions = [
    { value: 'none', label: labels.credentialModeNone },
    { value: 'site_or_user', label: labels.credentialModeSiteOrUser },
    { value: 'user_only', label: labels.credentialModeUserOnly }
  ];

  const enabledCount = PUBLIC_SOURCE_IDS.filter((id) => (drafts[id] ?? EMPTY_DRAFT).enabled).length;

  const body = (
    <section className="panel supply-section-card" id="supply-section-sources">
      {embedded ? (
        <div className="supply-section-head">
          <div className="supply-section-title">
            <span className="supply-section-icon" aria-hidden="true">
              <Mail size={15} />
            </span>
            <h2>{text.page['admin-temp-mail-sources']}</h2>
            <span className="supply-section-count">
              {enabledCount} / {PUBLIC_SOURCE_IDS.length}
            </span>
            <InfoTip wide text={labels.publicSourcesDesc} />
          </div>
        </div>
      ) : null}
      <div className="supply-section-body is-flush">
        <div className="ops-source-table">
          <div className="ops-source-table-head" aria-hidden="true">
            <span>{text.page['admin-temp-mail-sources']}</span>
            <span>{labels.credentialMode}</span>
            <span>{labels.siteSecret}</span>
            <span>{labels.baseUrl}</span>
            <span className="text-right">{isZh ? '操作' : 'Actions'}</span>
          </div>
          {PUBLIC_SOURCE_IDS.map((sourceId) => {
            const row = byId.get(sourceId);
            const draft = drafts[sourceId] ?? EMPTY_DRAFT;
            const isDirty = Boolean(
              draft.site_secret.trim() ||
              draft.base_url.trim() ||
              (row && (draft.enabled !== row.enabled || draft.credential_mode !== row.credential_mode))
            );
            const needsSiteKey = draft.credential_mode === 'site_or_user';
            const keyStatusPill = !needsSiteKey ? (
              <span className="mail-inline-chip">{labels.siteKeyNotRequired}</span>
            ) : row?.site_configured ? (
              <span className="status-pill status-ok">{labels.siteKeyConfigured}</span>
            ) : (
              <span className="status-pill status-warn">{labels.siteKeyNotConfigured}</span>
            );

            return (
              <div key={sourceId} className={`ops-source-row ${draft.enabled ? 'is-enabled' : ''} ${isDirty ? 'is-dirty' : ''}`}>
                <div className="ops-source-identity">
                  <Switch
                    size="sm"
                    aria-label={`${sourceLabel(sourceId, text)} ${text.common.enabled}`}
                    checked={draft.enabled}
                    onCheckedChange={(checked) => {
                      setDrafts((current) => ({
                        ...current,
                        [sourceId]: { ...(current[sourceId] ?? EMPTY_DRAFT), enabled: checked }
                      }));
                    }}
                  />
                  <div className="ops-source-name-wrap">
                    <div className="ops-source-title-line">
                      <strong className="ops-source-name">{sourceLabel(sourceId, text)}</strong>
                      {isDirty ? (
                        <span className="ops-draft-badge" role="status">
                          <span className="ops-draft-dot" aria-hidden="true" />
                          {labels.unsavedChanges}
                        </span>
                      ) : null}
                    </div>
                    {keyStatusPill}
                  </div>
                </div>
                <label className="ops-source-cell">
                  <span className="ops-source-mobile-label">{labels.credentialMode}</span>
                  <SelectDropdown
                    ariaLabel={labels.credentialMode}
                    size="sm"
                    value={draft.credential_mode}
                    options={modeOptions}
                    onChange={(value) => {
                      setDrafts((current) => ({
                        ...current,
                        [sourceId]: {
                          ...(current[sourceId] ?? EMPTY_DRAFT),
                          credential_mode: value as PublicCredentialMode
                        }
                      }));
                    }}
                  />
                </label>
                <label className="ops-source-cell">
                  <span className="ops-source-mobile-label">{labels.siteSecret}</span>
                  <Input
                    controlSize="sm"
                    type="password"
                    autoComplete="off"
                    value={draft.site_secret}
                    placeholder={labels.siteSecretPlaceholder}
                    onChange={(event) => {
                      setDrafts((current) => ({
                        ...current,
                        [sourceId]: { ...(current[sourceId] ?? EMPTY_DRAFT), site_secret: event.target.value }
                      }));
                    }}
                  />
                </label>
                <label className="ops-source-cell">
                  <span className="ops-source-mobile-label">{labels.baseUrl}</span>
                  <Input
                    controlSize="sm"
                    value={draft.base_url}
                    placeholder="https://…"
                    onChange={(event) => {
                      setDrafts((current) => ({
                        ...current,
                        [sourceId]: { ...(current[sourceId] ?? EMPTY_DRAFT), base_url: event.target.value }
                      }));
                    }}
                  />
                </label>
                <div className="ops-source-save">
                  {isDirty ? (
                    <Button
                      size="sm"
                      variant="ghost"
                      type="button"
                      disabled={save.isPending && save.variables === sourceId}
                      onClick={() => {
                        setDrafts((current) => ({
                          ...current,
                          [sourceId]: draftFromSource(row)
                        }));
                      }}
                    >
                      {labels.discardDraft}
                    </Button>
                  ) : null}
                  <Button
                    size="sm"
                    variant={isDirty ? 'primary' : 'secondary'}
                    loading={save.isPending && save.variables === sourceId}
                    onClick={() => save.mutate(sourceId)}
                  >
                    {labels.saveSource}
                  </Button>
                </div>
              </div>
            );
          })}
        </div>
      </div>
    </section>
  );

  if (embedded) return body;

  return (
    <AdminPageFrame
      title={text.page['admin-temp-mail-sources']}
      description={labels.publicSourcesDesc}
      isLoading={sourcesQuery.isLoading}
      error={sourcesQuery.error instanceof Error ? sourcesQuery.error : null}
      onRetry={() => sourcesQuery.refetch()}
    >
      {body}
    </AdminPageFrame>
  );
}
