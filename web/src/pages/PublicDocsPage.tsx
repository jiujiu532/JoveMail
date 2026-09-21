import { useMemo } from 'react';
import { useQuery } from '@tanstack/react-query';
import { PublicChrome } from '../components/layout/PublicChrome';
import { API_DOCS_MD_PATH, API_OPENAPI_JSON_PATH, API_SKILL_MD_PATH } from '../lib/apiDocs';
import { simpleMarkdownToHTML } from '../lib/markdown';
import { useText } from '../locales';
import '../styles/blog.css';

type PublicDocsPageProps = {
  signedIn?: boolean;
};

type DocsHeading = {
  id: string;
  title: string;
  level: 2 | 3;
};

function slugifyHeading(title: string, used: Set<string>) {
  const base =
    title
      .toLowerCase()
      .replace(/[^\p{L}\p{N}]+/gu, '-')
      .replace(/^-+|-+$/g, '') || 'section';
  let id = `docs-${base}`;
  let n = 2;
  while (used.has(id)) {
    id = `docs-${base}-${n}`;
    n += 1;
  }
  used.add(id);
  return id;
}

function renderDocsMarkdown(markdown: string) {
  const headings: DocsHeading[] = [];
  const used = new Set<string>();
  const html = simpleMarkdownToHTML(markdown).replace(/<h([23])>([\s\S]*?)<\/h\1>/g, (_match, level: string, inner: string) => {
    const title = inner.replace(/<[^>]+>/g, '').trim();
    const id = slugifyHeading(title, used);
    headings.push({ id, title, level: level === '3' ? 3 : 2 });
    return `<h${level} id="${id}">${inner}</h${level}>`;
  });
  return { html, headings };
}

async function fetchDocsMarkdown() {
  const response = await fetch(API_DOCS_MD_PATH, { credentials: 'same-origin' });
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
  const text = useText();
  const docs = useQuery({
    queryKey: ['api-docs-md', 'public'],
    queryFn: fetchDocsMarkdown,
    retry: false
  });
  const rendered = useMemo(
    () => (docs.data ? renderDocsMarkdown(docs.data) : { html: '', headings: [] as DocsHeading[] }),
    [docs.data]
  );

  return (
    <PublicChrome signedIn={signedIn} active="docs">
      <div className="docs-layout">
        {rendered.headings.length > 0 && (
          <nav className="docs-toc" aria-label={text.docsPublic.title}>
            <div className="docs-toc-title">{text.faq.toc}</div>
            <ol>
              {rendered.headings.map((heading) => (
                <li key={heading.id} className={heading.level === 3 ? 'is-sub' : undefined}>
                  <a href={`/docs#${heading.id}`}>{heading.title}</a>
                </li>
              ))}
            </ol>
          </nav>
        )}
        <div className="public-read docs-read">
          <header className="public-read-head">
            <h1>{text.docsPublic.title}</h1>
            <div className="docs-meta-links">
              <a href={API_DOCS_MD_PATH}>{API_DOCS_MD_PATH}</a>
              <a href={API_SKILL_MD_PATH}>{API_SKILL_MD_PATH}</a>
              <a href={API_OPENAPI_JSON_PATH}>{API_OPENAPI_JSON_PATH}</a>
            </div>
          </header>
          {docs.isError ? (
            <p className="public-empty">{text.docsPublic.loadError}</p>
          ) : docs.isLoading ? (
            <p className="public-empty">{text.common.loading}</p>
          ) : (
            <div className="public-prose" dangerouslySetInnerHTML={{ __html: rendered.html }} />
          )}
        </div>
      </div>
    </PublicChrome>
  );
}
