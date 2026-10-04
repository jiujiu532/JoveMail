import { useQuery } from '@tanstack/react-query';
import { MoreHorizontal, Search } from 'lucide-react';
import { useEffect, useRef, useState } from 'react';
import { SelectDropdown, StatusPill } from '../../components/shared';
import { Button } from '../../components/ui';
import { useText } from '../../locales';
import { localizeFamily, providerLabel } from './familyConfig';
import { type ConnectionStatusFilter, parseConnectionStatusFilter } from './filterConnections';
import { listRemoteAliases, remoteMailboxKeys } from './remoteMailboxApi';
import type { FamilyConfig, RemoteConnection, RemoteFamily } from './types';
import { HEALTHY_STATUSES, REAUTH_STATUSES } from './types';

type Props = {
  config: FamilyConfig;
  list: RemoteConnection[];
  selectedId: number | null;
  selectedIds: number[];
  loading: boolean;
  errorMessage?: string;
  loadingLabel: string;
  search: string;
  statusFilter: ConnectionStatusFilter;
  syncPending: boolean;
  onSearchChange: (value: string) => void;
  onStatusFilterChange: (value: ConnectionStatusFilter) => void;
  onToggleSelect: (id: number, checked: boolean) => void;
  onToggleSelectAll: (checked: boolean) => void;
  onSelect: (connection: RemoteConnection) => void;
  onSync: (connection: RemoteConnection) => void;
  onOpenAliases: (connection: RemoteConnection) => void;
  onOpenCredentials: (connection: RemoteConnection) => void;
  onOpenMetadata: (connection: RemoteConnection) => void;
  onDelete: (connection: RemoteConnection) => void;
};

export function ConnectionRail({
  config,
  list,
  selectedId,
  selectedIds,
  loading,
  errorMessage,
  loadingLabel,
  search,
  statusFilter,
  syncPending,
  onSearchChange,
  onStatusFilterChange,
  onToggleSelect,
  onToggleSelectAll,
  onSelect,
  onSync,
  onOpenAliases,
  onOpenCredentials,
  onOpenMetadata,
  onDelete
}: Props) {
  const text = useText();
  const copy = text.remoteMailbox;
  const family = localizeFamily(config, text);
  const allSelected = list.length > 0 && list.every((row) => selectedIds.includes(row.id));
  return (
    <aside className="remote-rail" aria-label={copy.railAria}>
      <div className="remote-rail-toolbar">
        <label className="remote-search-field">
          <Search size={14} aria-hidden />
          <input
            className="input remote-search-input"
            value={search}
            onChange={(event) => onSearchChange(event.target.value)}
            placeholder={copy.searchPlaceholder}
          />
        </label>
        <div className="remote-rail-toolbar-row">
          <SelectDropdown
            className="remote-status-filter"
            size="sm"
            value={statusFilter}
            ariaLabel={copy.statusFilterAria}
            onChange={(value) => onStatusFilterChange(parseConnectionStatusFilter(value))}
            options={[
              { value: 'all', label: copy.statusAll },
              { value: 'healthy', label: copy.statusHealthy },
              { value: 'reauth', label: copy.statusReauth },
              { value: 'other', label: copy.statusOther }
            ]}
          />
          <label className="remote-select-all">
            <input type="checkbox" checked={allSelected} onChange={(event) => onToggleSelectAll(event.target.checked)} />
            <span>{copy.selectAll}</span>
          </label>
        </div>
      </div>

      <div className="remote-rail-list">
        {errorMessage ? (
          <div className="remote-pane-empty" role="status">{errorMessage}</div>
        ) : loading ? (
          <div className="remote-pane-empty" role="status">{loadingLabel}</div>
        ) : list.length === 0 ? (
          <div className="remote-pane-empty" role="status">
            <p className="remote-pane-empty-title">{copy.noConnections}</p>
            <p className="remote-pane-empty-text">{family.emptyLabel}</p>
          </div>
        ) : (
          list.map((connection) => (
            <ConnectionCard
              key={connection.id}
              connection={connection}
              family={config.family}
              selected={selectedId === connection.id}
              checked={selectedIds.includes(connection.id)}
              supportsCredentials={config.supportsCredentialsUpdate}
              syncPending={syncPending}
              onCheckedChange={(checked) => onToggleSelect(connection.id, checked)}
              onSelect={() => onSelect(connection)}
              onSync={() => onSync(connection)}
              onOpenAliases={() => onOpenAliases(connection)}
              onOpenCredentials={() => onOpenCredentials(connection)}
              onOpenMetadata={() => onOpenMetadata(connection)}
              onDelete={() => onDelete(connection)}
            />
          ))
        )}
      </div>
    </aside>
  );
}

function ConnectionCard({
  connection,
  family,
  selected,
  checked,
  supportsCredentials,
  syncPending,
  onCheckedChange,
  onSelect,
  onSync,
  onOpenAliases,
  onOpenCredentials,
  onOpenMetadata,
  onDelete
}: {
  connection: RemoteConnection;
  family: RemoteFamily;
  selected: boolean;
  checked: boolean;
  supportsCredentials: boolean;
  syncPending: boolean;
  onCheckedChange: (checked: boolean) => void;
  onSelect: () => void;
  onSync: () => void;
  onOpenAliases: () => void;
  onOpenCredentials: () => void;
  onOpenMetadata: () => void;
  onDelete: () => void;
}) {
  const [menuOpen, setMenuOpen] = useState(false);
  const menuRef = useRef<HTMLDivElement | null>(null);
  const needsReauth = REAUTH_STATUSES.has(connection.status);
  const healthy = HEALTHY_STATUSES.has(connection.status) && !needsReauth;

  const text = useText();
  const copy = text.remoteMailbox;
  const aliases = useQuery({
    queryKey: remoteMailboxKeys.aliases(connection.id),
    queryFn: () => listRemoteAliases(family, connection.id),
    enabled: selected
  });
  const aliasSummary = Array.isArray(aliases.data)
    ? aliases.data.length === 0
      ? copy.noAliases
      : copy.aliasCount.replace('{count}', String(aliases.data.length))
    : selected
      ? copy.aliasesLoading
      : null;
  const tagSummary =
    Array.isArray(connection.tags) && connection.tags.length > 0
      ? connection.tags.map((tag) => tag.name).join(' · ')
      : null;

  useEffect(() => {
    if (!menuOpen) return;
    const onPointerDown = (event: MouseEvent) => {
      if (!menuRef.current?.contains(event.target as Node)) setMenuOpen(false);
    };
    document.addEventListener('mousedown', onPointerDown);
    return () => document.removeEventListener('mousedown', onPointerDown);
  }, [menuOpen]);

  return (
    <div className={`remote-account-card ${selected ? 'is-selected' : ''}`}>
      <label className="remote-account-check">
        <input type="checkbox" checked={checked} onChange={(event) => onCheckedChange(event.target.checked)} />
      </label>
      <button type="button" className="remote-account-main" onClick={onSelect}>
        <div className="remote-account-top">
          <span className="automation-primary-cell">{connection.address}</span>
          <StatusPill ok={healthy}>{connection.status}</StatusPill>
        </div>
        <div className="automation-muted-cell">
          {providerLabel(connection.provider_kind, text)}
          {connection.display_name ? ` · ${connection.display_name}` : ''}
        </div>
        {connection.note ? <div className="remote-account-alias">{connection.note}</div> : null}
        {tagSummary ? <div className="remote-account-alias">{copy.tagsPrefix.replace('{tags}', tagSummary)}</div> : null}
        {aliasSummary ? <div className="remote-account-alias">{aliasSummary}</div> : null}
        {connection.last_error ? <div className="automation-error-line">{connection.last_error}</div> : null}
        {needsReauth ? <div className="automation-error-line">{copy.needsReauth}</div> : null}
      </button>

      <div className="remote-account-menu" ref={menuRef}>
        <Button
          variant="ghost"
          size="sm"
          leadingIcon={<MoreHorizontal size={14} />}
          aria-label={copy.moreActionsAria.replace('{address}', connection.address)}
          aria-expanded={menuOpen}
          onClick={() => setMenuOpen((value) => !value)}
        >
          {copy.actions}
        </Button>
        {menuOpen ? (
          <div className="remote-overflow-menu" role="menu">
            <button type="button" role="menuitem" disabled={syncPending} onClick={() => { setMenuOpen(false); onSync(); }}>
              {copy.sync}
            </button>
            <button type="button" role="menuitem" onClick={() => { setMenuOpen(false); onOpenMetadata(); }}>
              {copy.editInfo}
            </button>
            <button type="button" role="menuitem" onClick={() => { setMenuOpen(false); onOpenAliases(); }}>
              {copy.localAliases}
            </button>
            {supportsCredentials ? (
              <button type="button" role="menuitem" onClick={() => { setMenuOpen(false); onOpenCredentials(); }}>
                {copy.updateCredentials}
              </button>
            ) : null}
            <button type="button" role="menuitem" className="is-danger" onClick={() => { setMenuOpen(false); onDelete(); }}>
              {copy.deleteConnection}
            </button>
          </div>
        ) : null}
      </div>
    </div>
  );
}
