import { useMemo } from 'react';
import { ArrowRight } from 'lucide-react';
import { PublicChrome } from '../components/layout/PublicChrome';
import { listBlogPosts } from '../content/blog';
import { useText } from '../locales';
import { useAppStore } from '../store';
import '../styles/blog.css';

export function BlogIndexPage({ signedIn }: { signedIn?: boolean }) {
  const text = useText();
  const language = useAppStore((state) => state.language);
  const posts = useMemo(() => listBlogPosts(language), [language]);
  const featured = posts[0];
  const rest = posts.slice(1);

  return (
    <PublicChrome signedIn={signedIn} active="blog">
      <div className="blog-page">
        <header className="public-page-head blog-page-head">
          <h1>{text.blog.title}</h1>
          <p>{text.blog.subtitle}</p>
        </header>

        {posts.length === 0 ? (
          <p className="public-empty">{text.blog.empty}</p>
        ) : (
          <>
            {featured ? (
              <a className="blog-featured" href={`/blog/${featured.slug}`}>
                <div className="blog-featured-copy">
                  <div className="blog-card-meta">
                    <span className="blog-chip">{featured.category}</span>
                    <time dateTime={featured.date}>{featured.date}</time>
                    <span>{text.blog.readingMinutes.replace('{n}', String(featured.readingMinutes))}</span>
                  </div>
                  <h2>{featured.title}</h2>
                  <p>{featured.excerpt}</p>
                  <span className="blog-continue">
                    {text.blog.continueReading}
                    <ArrowRight size={15} aria-hidden="true" />
                  </span>
                </div>
              </a>
            ) : null}

            {rest.length > 0 ? (
              <ul className="blog-index">
                {rest.map((post) => (
                  <li key={post.slug}>
                    <a className="blog-card" href={`/blog/${post.slug}`}>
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
            ) : null}
          </>
        )}
      </div>
    </PublicChrome>
  );
}
