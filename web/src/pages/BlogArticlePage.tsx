import { useMemo } from 'react';
import { MarkdownHTML } from '../components/layout/MarkdownHTML';
import { PublicChrome } from '../components/layout/PublicChrome';
import { getBlogPost } from '../content/blog';
import { simpleMarkdownToHTML } from '../lib/markdown';
import { useText } from '../locales';
import { useAppStore } from '../store';
import '../styles/blog.css';
import '../styles/docs-read.css';

function stripLeadingTitle(html: string) {
  return html.replace(/^\s*<h1\b[^>]*>[\s\S]*?<\/h1>/i, '').trim();
}

export function BlogArticlePage({ slug, signedIn }: { slug: string; signedIn?: boolean }) {
  const text = useText();
  const language = useAppStore((state) => state.language);
  const post = useMemo(() => getBlogPost(slug, language), [language, slug]);
  const html = useMemo(() => (post ? stripLeadingTitle(simpleMarkdownToHTML(post.markdown)) : ''), [post]);

  return (
    <PublicChrome signedIn={signedIn} active="blog">
      <article className="public-read">
        {post ? (
          <>
            <header className="public-read-head">
              <a className="public-kicker" href="/blog">
                {text.blog.backToList}
              </a>
              <h1>{post.title}</h1>
              <div className="blog-card-meta">
                <span className="blog-chip">{post.category}</span>
                <time dateTime={post.date}>{post.date}</time>
                <span>{text.blog.readingMinutes.replace('{n}', String(post.readingMinutes))}</span>
              </div>
            </header>
            <MarkdownHTML className="public-prose" html={html} />
          </>
        ) : (
          <div className="public-empty-block">
            <h1>{text.blog.notFound}</h1>
            <a className="public-text-link" href="/blog">
              {text.blog.backToList}
            </a>
          </div>
        )}
      </article>
    </PublicChrome>
  );
}
