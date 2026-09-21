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
      <div className="public-read">
        <header className="public-read-head">
          <h1>{text.blog.title}</h1>
        </header>
        {posts.length === 0 ? (
          <p className="public-empty">{text.blog.empty}</p>
        ) : (
          <ul className="blog-index">
            {posts.map((post) => (
              <li key={post.slug}>
                <a className="blog-card" href={`/blog/${post.slug}`}>
                  <div className="blog-card-meta">
                    <time dateTime={post.date}>{post.date}</time>
                    <span>{text.blog.readingMinutes.replace('{n}', String(post.readingMinutes))}</span>
                  </div>
                  <h2>{post.title}</h2>
                  <p>{post.excerpt}</p>
                  <ul className="blog-tags">
                    {post.tags.map((tag) => (
                      <li key={tag}>{tag}</li>
                    ))}
                  </ul>
                </a>
              </li>
            ))}
          </ul>
        )}
      </div>
    </PublicChrome>
  );
}
