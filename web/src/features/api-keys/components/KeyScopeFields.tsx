import { useState } from 'react';
import { ChevronDown, X } from 'lucide-react';
import { SegmentedTabs } from '../../../components/shared';
import { Button, Input } from '../../../components/ui';
import { useText } from '../../../locales';
import { useAppStore } from '../../../store';
import { useDebouncedValue } from '../../remote-mailbox/debounce';
import { operationGroups, resourceKinds, scopeError } from '../keyScope';
import { useKeyResources } from '../queries';
import type { KeyResource, KeyScope, ResourceKind } from '../types';

const resourceLabels = {
  mailbox: ['指定邮箱', 'Mailboxes'],
  domain: ['指定域名', 'Domains'],
  connection: ['自绑邮箱', 'Linked accounts'],
  assignment: ['指定租约', 'Leases']
};

function toggle<T>(items: T[], item: T) {
  return items.includes(item) ? items.filter(value => value !== item) : [...items, item];
}

export function KeyScopeFields({ scope, change }: { scope: KeyScope; change: (draft: KeyScope) => void }) {
  const en = useAppStore(s => s.language) === 'en-US';
  const [expanded, setExpanded] = useState(false);
  const [active, setActive] = useState<ResourceKind | null>(null);
  const [labels, setLabels] = useState<Record<string, string>>({});
  const { all_resources: all, operations } = scope;
  const selected = operationGroups.flatMap(group => group.entries
    .filter(([op]) => operations.includes(op))
    .map(([, zh, english]) => en ? english : zh));
  const error = scopeError(scope, en);

  function select(kind: ResourceKind, { id, label }: KeyResource) {
    const field = `${kind}_ids` as const;
    change({ ...scope, [field]: toggle(scope[field] ?? [], id) });
    setLabels(current => ({ ...current, [`${kind}:${id}`]: label }));
  }

  return (
    <section className="grid min-w-0 grid-cols-1 gap-3 border-t border-[var(--border)] pt-3 text-sm">
      <div className="flex items-center justify-between gap-2">
        <h3 className="font-semibold">{en ? 'Allowed operations' : '允许的操作'} · {operations.length}</h3>
        <Button type="button" variant="ghost" size="sm" aria-expanded={expanded} aria-controls="key-operations"
          onClick={() => setExpanded(!expanded)}>
          {en ? 'Choose operations' : '选择操作'}
          <ChevronDown size={14} className={expanded ? 'rotate-180' : ''} />
        </Button>
      </div>
      <p className="break-words text-xs leading-5" aria-live="polite">{selected.join(en ? ', ' : '、')}</p>
      <div id="key-operations" hidden={!expanded}>
        {operationGroups.map(group => (
          <fieldset key={group.title[1]} className="mb-2 min-w-0">
            <legend className="mb-1 text-xs font-medium text-[var(--muted)]">{group.title[en ? 1 : 0]}</legend>
            <div className="grid grid-cols-1 gap-x-2 sm:grid-cols-2">
              {group.entries.map(([op, zh, english]) => (
                <label key={op} className="flex min-h-10 cursor-pointer items-center gap-2 rounded-md px-1 hover:bg-[var(--soft)] sm:min-h-8">
                  <input type="checkbox" value={op} checked={operations.includes(op)}
                    onChange={() => change({ ...scope, operations: toggle(operations, op) })} />
                  {en ? english : zh}
                </label>
              ))}
            </div>
          </fieldset>
        ))}
      </div>
      <h3 className="font-semibold">{en ? 'Resource access' : '资源范围'}</h3>
      <SegmentedTabs variant="solid" size="sm" fullWidth value={all ? 'all' : 'selected'}
        ariaLabel={en ? 'Resource access' : '资源范围'}
        items={[
          { value: 'all', label: en ? 'All resources' : '全部资源' },
          { value: 'selected', label: en ? 'Selected resources' : '指定资源' }
        ]}
        onValueChange={value => {
          setActive(null);
          change({ ...scope, all_resources: value === 'all' });
        }} />
      <p className="text-xs leading-5 text-[var(--muted)]">
        {all ? (en
          ? 'Includes your current and future domain mailboxes, domains and linked accounts. Leases are excluded unless selected below.'
          : '覆盖本人当前和未来的域名邮箱、域名与自绑邮箱。租约不在内，须单独选择。') : (en
          ? 'Choose any combination. A domain covers your mailboxes there and allows creation with the matching operation. Individual mailboxes and linked accounts cover only the selected entries.'
          : '可组合选择。域名覆盖该域内本人的邮箱，配合开箱权限可在该域开箱。指定邮箱仅限该实体，自绑邮箱仅限所选连接。')}
        {' '}{en ? 'Each lease expires with its current term, even if you rent the same address again.' : '租约仅本次租期有效，同址再租须重新授权。'}
      </p>
      <div className="min-w-0 divide-y divide-[var(--border)]">
        {resourceKinds(all).map(kind => {
          const ids = scope[`${kind}_ids`] ?? [];
          const title = resourceLabels[kind][en ? 1 : 0];
          return (
            <div key={kind} className="grid min-w-0 gap-1 py-1">
              <Button type="button" variant="ghost" size="sm" aria-expanded={active === kind}
                onClick={() => setActive(active === kind ? null : kind)}>
                <span className="flex-1 text-left">{title} · {ids.length}</span>
                <ChevronDown size={14} className={active === kind ? 'rotate-180' : ''} />
              </Button>
              {ids.length > 0 && (
                <div className="flex min-w-0 flex-wrap gap-1">
                  {ids.map(id => {
                    const label = labels[`${kind}:${id}`] || '';
                    return (
                      <button key={id} type="button" className="inline-flex min-h-8 max-w-full items-center gap-1 rounded-md bg-[var(--soft)] px-2 text-xs hover:text-[var(--bad)]"
                        aria-label={`${en ? 'Remove' : '移除'} ${title} #${id}`} onClick={() => select(kind, { id, label })}>
                        <span className="break-all">{label} #{id}</span><X size={13} className="shrink-0" />
                      </button>
                    );
                  })}
                </div>
              )}
              {active === kind && <ResourceSearch kind={kind} title={title} ids={ids} onToggle={row => select(kind, row)} />}
            </div>
          );
        })}
      </div>
      {error && <p role="alert" className="field-error">{error}</p>}
    </section>
  );
}

function ResourceSearch({ kind, title, ids, onToggle }: {
  kind: ResourceKind;
  title: string;
  ids: number[];
  onToggle: (row: KeyResource) => void;
}) {
  const en = useAppStore(s => s.language) === 'en-US';
  const text = useText();
  const [search, setSearch] = useState('');
  const q = useDebouncedValue(search.trim());
  const query = useKeyResources(kind, q);
  const pending = q !== search.trim() || query.isPending;
  const placeholder = en ? `Search ${title.toLowerCase()}` : `搜索${title}`;
  return (
    <div className="grid min-w-0 gap-1 py-1">
      <Input type="search" placeholder={placeholder} aria-label={placeholder} autoComplete="off" value={search}
        onChange={event => setSearch(event.target.value)}
        onKeyDown={event => { if (event.key === 'Enter') event.preventDefault(); }} />
      {pending ? <span role="status" className="text-xs text-[var(--muted)]">{text.common.loading}</span>
        : query.isError ? <div role="alert" className="flex items-center justify-between gap-2 text-xs">
          {en ? 'Could not load resources.' : '资源加载失败。'}
          <Button type="button" variant="ghost" size="sm" onClick={() => void query.refetch()}>{text.common.retry}</Button>
        </div> : !query.data.length ? (
          <span role="status" className="text-xs text-[var(--muted)]">{en ? 'No matching resources.' : '没有匹配的资源。'}</span>
        ) : (
          <>
            {query.data.length >= 50 && <span className="text-xs text-[var(--muted)]">{en ? 'Showing 50 results. Refine your search for more.' : '仅显示前 50 项，请细化搜索。'}</span>}
            <div className="max-h-44 overflow-y-auto" role="group" aria-label={title}>
              {query.data.map(row => (
                <label key={row.id} className="flex min-h-10 cursor-pointer items-center gap-2 rounded-md px-1 hover:bg-[var(--soft)] sm:min-h-8">
                  <input type="checkbox" value={row.id} checked={ids.includes(row.id)} onChange={() => onToggle(row)} />
                  <span className="break-all">{row.label} #{row.id}</span>
                </label>
              ))}
            </div>
          </>
        )}
    </div>
  );
}
