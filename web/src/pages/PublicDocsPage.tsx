import { useMemo } from 'react';
import { useQuery } from '@tanstack/react-query';
import { PublicChrome } from '../components/layout/PublicChrome';
import { useScrollSpy } from '../hooks/useScrollSpy';
import { API_DOCS_MD_PATH, API_OPENAPI_JSON_PATH, API_SKILL_MD_PATH } from '../lib/apiDocs';
import { simpleMarkdownToHTML } from '../lib/markdown';
import { stripPublicDocsIntroUrls, tocHeadingLabel } from '../lib/publicDocs';
import { useText } from '../locales';
import '../styles/blog.css';

type PublicDocsPageProps = {
  signedIn?: boolean;
};

type DocsHeading = {
  id: string;
  title: string;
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

function isInlineTocTitle(title: string) {
  const normalized = title.trim().toLowerCase();
  return normalized === '目录' || normalized === 'contents' || normalized === 'table of contents';
}

function renderDocsMarkdown(markdown: string) {
  const headings: DocsHeading[] = [];
  const used = new Set<string>();
  let html = simpleMarkdownToHTML(stripPublicDocsIntroUrls(markdown)).replace(/^\s*<h1\b[^>]*>[\s\S]*?<\/h1>/i, '');
  html = html.replace(/<h([23])>([\s\S]*?)<\/h\1>/g, (_match, level: string, inner: string) => {
    const title = inner.replace(/<[^>]+>/g, '').trim();
    if (level === '2' && isInlineTocTitle(title)) {
      return '<h2 class="docs-inline-toc" hidden></h2>';
    }
    if (level === '2') {
      const id = slugifyHeading(title, used);
      headings.push({ id, title });
      return `<h2 id="${id}">${inner}</h2>`;
    }
    return `<h3>${inner}</h3>`;
  });
  html = html.replace(/<h2 class="docs-inline-toc" hidden><\/h2>\s*<(ul|ol)>[\s\S]*?<\/\1>/, '');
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
  const headingIds = useMemo(() => rendered.headings.map((heading) => heading.id), [rendered.headings]);
  const activeId = useScrollSpy(headingIds);

  return (
    <PublicChrome signedIn={signedIn} active="docs">
      <div className="docs-layout">
        {rendered.headings.length > 0 && (
          <nav className="docs-toc" aria-label={text.faq.toc}>
            <div className="docs-toc-title">{text.faq.toc}</div>
            <ul>
              {rendered.headings.map((heading) => (
                <li key={heading.id}>
                  <a
                    href={`/docs#${heading.id}`}
                    className={activeId === heading.id ? 'active' : undefined}
                    aria-current={activeId === heading.id ? 'location' : undefined}
                  >
                    {tocHeadingLabel(heading.title)}
                  </a>
                </li>
              ))}
            </ul>
          </nav>
        )}
        <div className="public-read docs-read">
          <header className="public-page-head public-read-head">
            <h1>{text.docsPublic.title}</h1>
            <p>{text.docsPublic.subtitle}</p>
            <div className="docs-meta-links">
              <a href={API_DOCS_MD_PATH}>{text.docsPublic.markdown}</a>
              <a href={API_SKILL_MD_PATH}>{text.docsPublic.skill}</a>
              <a href={API_OPENAPI_JSON_PATH}>{text.docsPublic.openapi}</a>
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
