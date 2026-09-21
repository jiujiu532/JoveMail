import { useMemo } from 'react';
import { PublicChrome } from '../components/layout/PublicChrome';
import { getBlogPost } from '../content/blog';
import { simpleMarkdownToHTML } from '../lib/markdown';
import { useText } from '../locales';
import { useAppStore } from '../store';
import '../styles/blog.css';

export function BlogArticlePage({ slug, signedIn }: { slug: string; signedIn?: boolean }) {
  const text = useText();
  const language = useAppStore((state) => state.language);
  const post = useMemo(() => getBlogPost(slug, language), [language, slug]);
  const html = useMemo(() => (post ? simpleMarkdownToHTML(post.markdown) : ''), [post]);

  return (
    <PublicChrome signedIn={signedIn} active="blog">
      <article className="public-read">
        {post ? (
          <>
            <header className="public-read-head">
              <p className="public-kicker">{post.category}</p>
              <h1>{post.title}</h1>
              <div className="blog-card-meta">
                <time dateTime={post.date}>{post.date}</time>
                <span>{text.blog.readingMinutes.replace('{n}', String(post.readingMinutes))}</span>
              </div>
              <ul className="blog-tags">
                {post.tags.map((tag) => (
                  <li key={tag}>{tag}</li>
                ))}
              </ul>
            </header>
            <div className="public-prose" dangerouslySetInnerHTML={{ __html: html }} />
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
