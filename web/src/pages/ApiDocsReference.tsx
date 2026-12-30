import { useMemo, useState } from 'react';
import { ArrowRight, ChevronRight, Globe, KeyRound, Lock, Search } from 'lucide-react';
import { DocsChapter } from '../components/layout/DocsChapterHead';
import { InfoTip } from '../components/shared';
import {
  DOC_RESOURCE_GROUP_ORDER,
  endpointDesc,
  endpointTitle,
  resourceGroup,
  resourceGroupLabel,
  type DocAuth,
  type DocEndpoint,
  type DocResourceGroup
} from '../lib/apiDocs';
import { useText } from '../locales';
import type { Language } from '../store';

type AuthFilter = 'all' | DocAuth;

type ApiDocsReferenceProps = {
  endpoints: DocEndpoint[];
  language: Language;
  index?: number;
  onTryEndpoint?: (endpoint: DocEndpoint) => void;
};

export function ApiDocsReference({ endpoints, language, index = 8, onTryEndpoint }: ApiDocsReferenceProps) {
  const docs = useText().apiDocs;
  const [query, setQuery] = useState('');
  const [authFilter, setAuthFilter] = useState<AuthFilter>('all');

  const counts = useMemo(() => {
    return {
      all: endpoints.length,
      public: endpoints.filter((item) => item.auth === 'public').length,
      apiKey: endpoints.filter((item) => item.auth === 'apiKey').length,
      session: endpoints.filter((item) => item.auth === 'session').length
    };
  }, [endpoints]);

  const effectiveAuthFilter: AuthFilter =
    authFilter === 'session' && counts.session === 0 ? 'all' : authFilter;

  const filtered = useMemo(() => {
    const q = query.trim().toLowerCase();
    return endpoints.filter((endpoint) => {
      if (effectiveAuthFilter !== 'all' && endpoint.auth !== effectiveAuthFilter) return false;
      if (!q) return true;
      const haystack = [
        endpoint.method,
        endpoint.path,
        endpointTitle(endpoint, language),
        endpointDesc(endpoint, language),
        endpoint.auth
      ]
        .join(' ')
        .toLowerCase();
      return haystack.includes(q);
    });
  }, [effectiveAuthFilter, endpoints, language, query]);

  const groups = useMemo(() => {
    const map = new Map<DocResourceGroup, DocEndpoint[]>();
    for (const endpoint of filtered) {
      const group = resourceGroup(endpoint.path);
      const list = map.get(group) || [];
      list.push(endpoint);
      map.set(group, list);
    }
    return DOC_RESOURCE_GROUP_ORDER
      .map((group) => ({
        group,
        items: (map.get(group) || []).sort((a, b) => `${a.path} ${a.method}`.localeCompare(`${b.path} ${b.method}`))
      }))
      .filter((entry) => entry.items.length > 0);
  }, [filtered]);

  return (
    <DocsChapter
      id="reference"
      index={index}
      title={docs.referenceTitle}
      className="api-docs-chapter"
      lead={docs.referenceLead}
      unboxed
    >
      <div className="api-docs-reference-toolbar">
        <label className="api-docs-reference-search" htmlFor="api-docs-reference-q">
          <Search size={14} aria-hidden="true" />
          <input
            id="api-docs-reference-q"
            className="input"
            value={query}
            onChange={(event) => setQuery(event.target.value)}
            placeholder={docs.referenceSearch}
          />
        </label>
        <div className="api-docs-reference-filters" role="group" aria-label={docs.referenceFilterAria}>
          {(
            [
              ['all', docs.referenceFilterAll.replace('{count}', String(counts.all))],
              ['apiKey', docs.referenceFilterApiKey.replace('{count}', String(counts.apiKey))],
              ...(counts.session > 0
                ? [['session', docs.referenceFilterSession.replace('{count}', String(counts.session))] as [AuthFilter, string]]
                : []),
              ['public', docs.referenceFilterPublic.replace('{count}', String(counts.public))]
            ] as Array<[AuthFilter, string]>
          ).map(([value, label]) => (
            <button
              key={value}
              type="button"
              data-auth-filter={value}
              className={`api-docs-filter-chip ${effectiveAuthFilter === value ? 'active' : ''}`}
              aria-pressed={effectiveAuthFilter === value}
              onClick={() => setAuthFilter(value)}
            >
              {label}
            </button>
          ))}
        </div>
      </div>

      {groups.length === 0 ? (
        <div className="api-docs-reference-empty">{docs.referenceEmpty}</div>
      ) : (
        <div className="api-docs-reference-groups">
          {groups.map(({ group, items }) => (
            <details
              key={group}
              className="api-docs-reference-group"
              open={group === 'emails' || group === 'remote-mail' || group === 'mailboxes'}
            >
              <summary>
                <span className="api-docs-reference-group-title">
                  <ChevronRight size={15} className="api-docs-reference-chevron" aria-hidden="true" />
                  <span>{resourceGroupLabel(group, language)}</span>
                </span>
                <span className="api-docs-reference-count">{items.length}</span>
              </summary>
              <div className="api-docs-reference-rows">
                {items.map((endpoint) => (
                  <ReferenceRow
                    key={`${endpoint.method}-${endpoint.path}`}
                    endpoint={endpoint}
                    language={language}
                    onTryEndpoint={onTryEndpoint}
                  />
                ))}
              </div>
            </details>
          ))}
        </div>
      )}
    </DocsChapter>
  );
}

function ReferenceRow({
  endpoint,
  language,
  onTryEndpoint
}: {
  endpoint: DocEndpoint;
  language: Language;
  onTryEndpoint?: (endpoint: DocEndpoint) => void;
}) {
  const docs = useText().apiDocs;
  const canTry = Boolean(onTryEndpoint) && (endpoint.auth === 'public' || endpoint.auth === 'apiKey');
  return (
    <div className="api-docs-reference-row">
      <div className="api-docs-reference-row-main">
        <span className={`method-badge method-${endpoint.method.toLowerCase()}`}>{endpoint.method}</span>
        <div className="api-docs-reference-row-copy">
          <span className="api-docs-reference-path">{endpoint.path}</span>
          <p>{endpointDesc(endpoint, language) || endpointTitle(endpoint, language)}</p>
        </div>
      </div>
      <div className="api-docs-reference-row-side">
        <AuthPill auth={endpoint.auth} />
        {canTry ? (
          <button
            type="button"
            className="api-docs-step-try-btn api-docs-reference-try-btn"
            onClick={() => onTryEndpoint?.(endpoint)}
          >
            <span>{docs.tryItOpen}</span>
            <ArrowRight size={13} aria-hidden="true" />
          </button>
        ) : endpoint.auth === 'session' ? (
          <span className="api-docs-reference-locked-hint">
            <Lock size={12} aria-hidden="true" />
            {docs.sessionOnly}
          </span>
        ) : null}
      </div>
    </div>
  );
}

function AuthPill({ auth }: { auth: DocAuth }) {
  const docs = useText().apiDocs;
  if (auth === 'apiKey') {
    return (
      <span className="api-docs-auth-pill api-docs-auth-pill-apikey">
        <KeyRound size={11} aria-hidden="true" />
        {docs.authApiKeyCallable}
      </span>
    );
  }
  if (auth === 'session') {
    return (
      <span className="api-docs-auth-pill api-docs-auth-pill-session">
        <Lock size={11} aria-hidden="true" />
        {docs.sessionOnlyWeb}
        <InfoTip text={docs.authSessionTip} />
      </span>
    );
  }
  return (
    <span className="api-docs-auth-pill api-docs-auth-pill-public">
      <Globe size={11} aria-hidden="true" />
      {docs.authPublic}
    </span>
  );
}
