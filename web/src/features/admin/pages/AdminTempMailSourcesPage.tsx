import { useEffect, useMemo, useState } from 'react';
import { useMutation, useQuery, useQueryClient } from '@tanstack/react-query';
import { toast } from 'sonner';
import { SelectDropdown } from '../../../components/shared';
import { Button, Input, Switch } from '../../../components/ui';
import { listPublicSources, patchAdminPublicSource } from '../../public-mailbox/publicMailboxApi';
import { PUBLIC_SOURCE_IDS, type PublicCredentialMode, type PublicSource, type PublicSourceId } from '../../public-mailbox/types';
import { queryKeys } from '../../../lib/queryKeys';
import { useText } from '../../../locales';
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

export function AdminTempMailSourcesPage() {
  const text = useText();
  const queryClient = useQueryClient();
  const sourcesQuery = useQuery({
    queryKey: queryKeys.publicSources,
    queryFn: listPublicSources
  });
  const items = sourcesQuery.data?.items ?? [];
  const byId = useMemo(() => {
    const map = new Map<PublicSourceId, PublicSource>();
    for (const row of items) map.set(row.source_id, row);
    return map;
  }, [items]);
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
        [sourceId]: { ...(current[sourceId] ?? EMPTY_DRAFT), site_secret: '' }
      }));
      toast.success(text.adminPlaceholders.sourceSaved);
      await queryClient.invalidateQueries({ queryKey: queryKeys.publicSources });
    },
    onError: (error: Error) => toast.error(error.message)
  });

  const modeOptions = [
    { value: 'none', label: text.adminPlaceholders.credentialModeNone },
    { value: 'site_or_user', label: text.adminPlaceholders.credentialModeSiteOrUser },
    { value: 'user_only', label: text.adminPlaceholders.credentialModeUserOnly }
  ];

  return (
    <AdminPageFrame
      title={text.page['admin-temp-mail-sources']}
      description={text.adminPlaceholders.publicSourcesDesc}
      isLoading={sourcesQuery.isLoading}
      error={sourcesQuery.error instanceof Error ? sourcesQuery.error : null}
      onRetry={() => sourcesQuery.refetch()}
    >
      {PUBLIC_SOURCE_IDS.map((sourceId) => {
        const draft = drafts[sourceId] ?? EMPTY_DRAFT;
        return (
          <section key={sourceId} className="panel grid gap-3 p-4">
            <div className="flex flex-wrap items-center justify-between gap-3 border-b border-[var(--border)] pb-3">
              <strong>{sourceLabel(sourceId, text)}</strong>
              <label className="flex items-center gap-2 text-sm">
                <span>{text.common.enabled}</span>
                <Switch
                  checked={draft.enabled}
                  onCheckedChange={(checked) => {
                    setDrafts((current) => ({
                      ...current,
                      [sourceId]: { ...(current[sourceId] ?? EMPTY_DRAFT), enabled: checked }
                    }));
                  }}
                />
              </label>
            </div>
            <label className="grid gap-1 text-sm">
              <span className="text-[var(--muted)]">{text.adminPlaceholders.credentialMode}</span>
              <SelectDropdown
                ariaLabel={text.adminPlaceholders.credentialMode}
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
            <label className="grid gap-1 text-sm">
              <span className="text-[var(--muted)]">{text.adminPlaceholders.siteSecret}</span>
              <Input
                controlSize="sm"
                type="password"
                autoComplete="off"
                value={draft.site_secret}
                placeholder={text.adminPlaceholders.siteSecretPlaceholder}
                onChange={(event) => {
                  setDrafts((current) => ({
                    ...current,
                    [sourceId]: { ...(current[sourceId] ?? EMPTY_DRAFT), site_secret: event.target.value }
                  }));
                }}
              />
            </label>
            <label className="grid gap-1 text-sm">
              <span className="text-[var(--muted)]">{text.adminPlaceholders.baseUrl}</span>
              <Input
                controlSize="sm"
                value={draft.base_url}
                onChange={(event) => {
                  setDrafts((current) => ({
                    ...current,
                    [sourceId]: { ...(current[sourceId] ?? EMPTY_DRAFT), base_url: event.target.value }
                  }));
                }}
              />
            </label>
            <div>
              <Button
                size="sm"
                loading={save.isPending && save.variables === sourceId}
                onClick={() => save.mutate(sourceId)}
              >
                {text.adminPlaceholders.saveSource}
              </Button>
            </div>
          </section>
        );
      })}
    </AdminPageFrame>
  );
}
