import { useMemo } from 'react';
import { useQuery } from '@tanstack/react-query';
import { CopyPlainTextChip } from '../components/layout/CopyPlainTextChip';
import { DocsChapter } from '../components/layout/DocsChapterHead';
import { MarkdownHTML } from '../components/layout/MarkdownHTML';
import { PublicChrome } from '../components/layout/PublicChrome';
import { PublicToc } from '../components/layout/PublicToc';
import { useScrollSpy } from '../hooks/useScrollSpy';
import { API_DOCS_MD_PATH, API_OPENAPI_JSON_PATH, API_SKILL_MD_PATH } from '../lib/apiDocs';
import { simpleMarkdownToHTML } from '../lib/markdown';
import {
  slimPublicDocsMarkdown,
  slugifyDocsHeading,
  splitPublicDocsHtml,
  type PublicDocsChapter
} from '../lib/publicDocs';
import { useText } from '../locales';
import '../styles/blog.css';
import '../styles/docs-read.css';

type PublicDocsPageProps = {
  signedIn?: boolean;
};

function renderDocsMarkdown(markdown: string) {
  const used = new Set<string>();
  let html = simpleMarkdownToHTML(markdown).replace(/^\s*<h1\b[^>]*>[\s\S]*?<\/h1>/i, '');
  html = html.replace(/<h2>([\s\S]*?)<\/h2>/g, (_match, inner: string) => {
    const title = inner.replace(/<[^>]+>/g, '').trim();
    const id = slugifyDocsHeading(title, used);
    return `<h2 id="${id}">${inner}</h2>`;
  });
  return splitPublicDocsHtml(html);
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
  const slimmedMarkdown = useMemo(() => (docs.data ? slimPublicDocsMarkdown(docs.data) : ''), [docs.data]);
  const rendered = useMemo(
    () => (slimmedMarkdown ? renderDocsMarkdown(slimmedMarkdown) : { introHtml: '', chapters: [] as PublicDocsChapter[] }),
    [slimmedMarkdown]
  );
  const headingIds = useMemo(() => rendered.chapters.map((chapter) => chapter.id), [rendered.chapters]);
  const activeId = useScrollSpy(headingIds);

  return (
    <PublicChrome signedIn={signedIn} active="docs">
      <div className={`docs-layout${rendered.chapters.length > 0 ? ' docs-layout-with-toc' : ''}`}>
        <PublicToc
          items={rendered.chapters.map((chapter) => ({
            id: chapter.id,
            href: `/docs#${chapter.id}`,
            label: chapter.label,
            index: chapter.index
          }))}
          activeId={activeId}
          label={text.faq.toc}
          layoutId="docs-toc"
        />
        <div className="public-read docs-read">
          <header className="public-page-head">
            <h1>{text.docsPublic.title}</h1>
            <div className="public-page-chips docs-meta-links">
              <CopyPlainTextChip value={slimmedMarkdown} />
              <a href={API_DOCS_MD_PATH}>{text.docsPublic.markdown}</a>
              <a href={API_SKILL_MD_PATH}>{text.docsPublic.skill}</a>
              <a href={API_OPENAPI_JSON_PATH}>{text.docsPublic.openapi}</a>
            </div>
            <p className="public-page-lead">{text.docsPublic.subtitle}</p>
          </header>
          {docs.isError ? (
            <p className="public-empty">{text.docsPublic.loadError}</p>
          ) : docs.isLoading ? (
            <p className="public-empty">{text.common.loading}</p>
          ) : (
            <>
              {rendered.introHtml.trim() ? <MarkdownHTML className="public-prose docs-intro" html={rendered.introHtml} /> : null}
              {rendered.chapters.map((chapter) => (
                <DocsChapter
                  key={chapter.id}
                  id={chapter.id}
                  index={chapter.index}
                  title={chapter.label}
                  lead={chapter.leadHtml.trim() ? <MarkdownHTML html={chapter.leadHtml} /> : null}
                >
                  {chapter.html.trim() ? <MarkdownHTML className="public-prose" html={chapter.html} /> : null}
                </DocsChapter>
              ))}
            </>
          )}
        </div>
      </div>
    </PublicChrome>
  );
}
