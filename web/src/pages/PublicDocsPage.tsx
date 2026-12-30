import { useMemo, useState } from 'react';
import { useQuery } from '@tanstack/react-query';
import { PublicChrome } from '../components/layout/PublicChrome';
import { useScrollSpy } from '../hooks/useScrollSpy';
import {
  API_DOCS_MD_PATH,
  API_SKILL_MD_PATH,
  apiSkillPrompt,
  docEndpointsFromOpenAPI,
  fetchOpenAPIDocument,
  publicDocEndpointsFromOpenAPI
} from '../lib/apiDocs';
import { slimPublicDocsMarkdown } from '../lib/publicDocs';
import { useText } from '../locales';
import { useAppStore } from '../store';
import { ApiDocsArticle } from './ApiDocsArticle';
import { ApiDocsHero } from './ApiDocsHero';
import { ApiDocsReference } from './ApiDocsReference';
import { ApiDocsToc, buildApiDocsSpyIds, buildApiDocsTocItems } from './ApiDocsToc';
import '../styles/api-docs.css';
import '../styles/docs-read.css';

type PublicDocsPageProps = {
  signedIn?: boolean;
};

const PUBLIC_SPY_IDS = buildApiDocsSpyIds(false);

async function fetchDocsMarkdown(signal?: AbortSignal) {
  const response = await fetch(API_DOCS_MD_PATH, { credentials: 'same-origin', signal });
  if (!response.ok) throw new Error(response.statusText);
  const contentType = (response.headers.get('content-type') || '').toLowerCase();
  const body = await response.text();
  const trimmed = body.trimStart().toLowerCase();
  if (
    contentType.includes('application/json') ||
    contentType.includes('text/html') ||
    trimmed.startsWith('<!doctype html') ||
    trimmed.startsWith('<html') ||
    trimmed.startsWith('{')
  ) {
    throw new Error('api docs endpoint returned non-markdown');
  }
  return body;
}

export function PublicDocsPage({ signedIn = false }: PublicDocsPageProps) {
  const language = useAppStore((state) => state.language);
  const text = useText();
  const tocItems = buildApiDocsTocItems(false, text.apiDocs);
  const apiBase = window.location.origin;
  const markdownURL = new URL(API_DOCS_MD_PATH, apiBase).href;
  const skillURL = new URL(API_SKILL_MD_PATH, apiBase).href;
  const [tocMobileOpen, setTocMobileOpen] = useState(false);
  const openapi = useQuery({
    queryKey: ['api-openapi-json', 'public'],
    queryFn: ({ signal }) => fetchOpenAPIDocument(signal),
    retry: false
  });
  const docs = useQuery({
    queryKey: ['api-docs-md', 'public'],
    queryFn: ({ signal }) => fetchDocsMarkdown(signal),
    retry: false
  });
  const tryEndpoints = useMemo(() => docEndpointsFromOpenAPI(openapi.data), [openapi.data]);
  const publicEndpoints = useMemo(() => publicDocEndpointsFromOpenAPI(openapi.data), [openapi.data]);
  const slimmedMarkdown = useMemo(() => (docs.data ? slimPublicDocsMarkdown(docs.data) : ''), [docs.data]);
  const activeId = useScrollSpy(PUBLIC_SPY_IDS);
  const prompt = apiSkillPrompt(skillURL, markdownURL, language);

  return (
    <PublicChrome signedIn={signedIn} active="docs">
      <div className="api-docs-page">
        <ApiDocsHero markdownURL={markdownURL} skillURL={skillURL} prompt={prompt} markdown={slimmedMarkdown} />
        <div className="api-docs-doc-layout">
          <ApiDocsToc
            items={tocItems}
            activeId={activeId}
            mobileOpen={tocMobileOpen}
            onToggleMobile={() => setTocMobileOpen((value) => !value)}
            hrefForId={(id) => `/docs#${id}`}
          />
          <div className="api-docs-article">
            <ApiDocsArticle
              language={language}
              apiBase={apiBase}
              tryEndpoints={tryEndpoints}
              referenceSlot={<ApiDocsReference endpoints={publicEndpoints} language={language} index={7} />}
            />
          </div>
        </div>
      </div>
    </PublicChrome>
  );
}
