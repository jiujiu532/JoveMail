import { useMemo, useState } from 'react';
import { Lock, Search } from 'lucide-react';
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
import type { Language } from '../store';

type AuthFilter = 'all' | DocAuth;

type ApiDocsReferenceProps = {
  endpoints: DocEndpoint[];
  language: Language;
  index?: number;
  onTryEndpoint?: (endpoint: DocEndpoint) => void;
};

export function ApiDocsReference({ endpoints, language, index = 8, onTryEndpoint }: ApiDocsReferenceProps) {
  const [query, setQuery] = useState('');
  const [authFilter, setAuthFilter] = useState<AuthFilter>('all');

  const filtered = useMemo(() => {
    const q = query.trim().toLowerCase();
    return endpoints.filter((endpoint) => {
      if (authFilter !== 'all' && endpoint.auth !== authFilter) return false;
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
  }, [authFilter, endpoints, language, query]);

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

  const counts = useMemo(() => {
    return {
      all: endpoints.length,
      public: endpoints.filter((item) => item.auth === 'public').length,
      apiKey: endpoints.filter((item) => item.auth === 'apiKey').length,
      session: endpoints.filter((item) => item.auth === 'session').length
    };
  }, [endpoints]);

  return (
    <DocsChapter
      id="reference"
      index={index}
      title="接口速查"
      className="api-docs-chapter"
      lead="若你在写自动化脚本或 Agent，优先使用标注为「API Key 可调」的端点。标注「仅网页会话」的接口只能在已登录控制台中调用，不能用 X-API-Key 从脚本调用。"
      unboxed
    >
      <div className="api-docs-reference-toolbar">
        <label className="api-docs-reference-search" htmlFor="api-docs-reference-q">
          <Search size={14} />
          <input
            id="api-docs-reference-q"
            className="input"
            value={query}
            onChange={(event) => setQuery(event.target.value)}
            placeholder={language === 'zh-CN' ? '搜索方法、路径或描述…' : 'Search method, path, or description…'}
          />
        </label>
        <div className="api-docs-reference-filters" role="group" aria-label="按认证筛选">
          {(
            [
              ['all', `全部 (${counts.all})`],
              ['apiKey', `API Key (${counts.apiKey})`],
              ['session', `仅会话 (${counts.session})`],
              ['public', `公开 (${counts.public})`]
            ] as Array<[AuthFilter, string]>
          ).map(([value, label]) => (
            <button
              key={value}
              type="button"
              className={`api-docs-filter-chip ${authFilter === value ? 'active' : ''}`}
              onClick={() => setAuthFilter(value)}
            >
              {label}
            </button>
          ))}
        </div>
      </div>

      {groups.length === 0 ? (
        <div className="api-docs-reference-empty">没有匹配的接口。</div>
      ) : (
        <div className="api-docs-reference-groups">
          {groups.map(({ group, items }) => (
            <details key={group} className="api-docs-reference-group" open={group === 'emails' || group === 'remote-mail' || group === 'mailboxes'}>
              <summary>
                <span>{resourceGroupLabel(group, language)}</span>
                <small>{items.length}</small>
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
  const canTry = Boolean(onTryEndpoint) && (endpoint.auth === 'public' || endpoint.auth === 'apiKey');
  return (
    <div className="api-docs-reference-row">
      <div className="api-docs-reference-row-main">
        <span className={`method-badge method-${endpoint.method.toLowerCase()}`}>{endpoint.method}</span>
        <div className="api-docs-reference-row-copy">
          <code>{endpoint.path}</code>
          <p>{endpointDesc(endpoint, language) || endpointTitle(endpoint, language)}</p>
        </div>
      </div>
      <div className="api-docs-reference-row-side">
        <AuthPill auth={endpoint.auth} language={language} />
        {canTry ? (
          <button type="button" className="btn-secondary api-docs-scenario-try-btn" onClick={() => onTryEndpoint?.(endpoint)}>
            {language === 'zh-CN' ? '在试调台打开' : 'Open in try-it'}
          </button>
        ) : endpoint.auth === 'session' ? (
          <span className="api-docs-reference-locked-hint">
            <Lock size={13} />
            {language === 'zh-CN' ? '仅会话' : 'Session only'}
          </span>
        ) : null}
      </div>
    </div>
  );
}

function AuthPill({ auth, language }: { auth: DocAuth; language: Language }) {
  if (auth === 'apiKey') {
    return <span className="api-docs-auth-pill api-docs-auth-pill-apikey">API Key 可调</span>;
  }
  if (auth === 'session') {
    return (
      <span className="api-docs-auth-pill api-docs-auth-pill-session">
        <Lock size={12} />
        仅网页会话
        <InfoTip
          text={
            language === 'zh-CN'
              ? '此接口只能在已登录的网页会话中调用，不能用 X-API-Key 从脚本调用。'
              : 'This endpoint requires a signed-in web session and cannot be called with X-API-Key from a script.'
          }
        />
      </span>
    );
  }
  return <span className="api-docs-auth-pill">公开</span>;
}
