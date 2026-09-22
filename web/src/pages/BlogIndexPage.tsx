import { useMemo } from 'react';
import { PublicChrome } from '../components/layout/PublicChrome';
import { listBlogPosts } from '../content/blog';
import { useText } from '../locales';
import { useAppStore } from '../store';
import '../styles/blog.css';

export function BlogIndexPage({ signedIn }: { signedIn?: boolean }) {
  const text = useText();
  const language = useAppStore((state) => state.language);
  const posts = useMemo(() => listBlogPosts(language), [language]);

  return (
    <PublicChrome signedIn={signedIn} active="blog">
      <div className="blog-page">
        <header className="public-page-head blog-page-head">
          <h1>{text.blog.title}</h1>
          <div className="public-page-chips">
            <span className="public-page-chip">{text.blog.articleCount.replace('{n}', String(posts.length))}</span>
          </div>
          <p className="public-page-lead">{text.blog.subtitle}</p>
        </header>

        {posts.length === 0 ? (
          <p className="public-empty">{text.blog.empty}</p>
        ) : (
          <ul className="blog-index">
            {posts.map((post, index) => (
              <li key={post.slug}>
                <a className={`blog-card${index === 0 ? ' blog-card-lead' : ''}`} href={`/blog/${post.slug}`}>
                  <div className="blog-card-meta">
                    <span className="blog-chip">{post.category}</span>
                    <time dateTime={post.date}>{post.date}</time>
                    <span>{text.blog.readingMinutes.replace('{n}', String(post.readingMinutes))}</span>
                  </div>
                  <h2>{post.title}</h2>
                  <p>{post.excerpt}</p>
                </a>
              </li>
            ))}
          </ul>
        )}
      </div>
    </PublicChrome>
  );
}
