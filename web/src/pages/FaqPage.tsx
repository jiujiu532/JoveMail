import { useEffect, useRef, useState } from 'react';
import { faqSectionsFor } from '../content/faq';
import { simpleMarkdownToHTML } from '../lib/markdown';
import { useText } from '../locales';
import { useAppStore } from '../store';
import { PublicChrome } from '../components/layout/PublicChrome';
import '../styles/faq.css';

type FaqPageProps = {
  signedIn?: boolean;
};

export function FaqPage({ signedIn }: FaqPageProps) {
  const language = useAppStore((state) => state.language);
  const text = useText();
  const sections = faqSectionsFor(language);
  const sectionIds = sections.map((section) => section.slug);
  const activeId = useViewportScrollSpy(sectionIds);
  const questionCount = sections.reduce((sum, section) => sum + section.questions.length, 0);

  return (
    <PublicChrome signedIn={signedIn} active="faq">
      <div className="faq-page">
        <header className="public-page-head faq-intro">
          <p className="public-page-kicker">{text.faq.questionCount.replace('{n}', String(questionCount))}</p>
          <h1>{text.faq.title}</h1>
          <p>{text.faq.subtitle}</p>
        </header>

        <div className="faq-layout">
          <FaqToc sections={sections} activeId={activeId} label={text.faq.toc} />
          <div className="faq-main">
            {sections.map((section, index) => (
              <section key={section.slug} id={section.slug} className="faq-section">
                <h2>
                  <span>{String(index + 1).padStart(2, '0')}</span>
                  {section.title}
                </h2>
                {section.questions.map((question) => (
                  <details key={question.id} id={question.id} className="faq-item">
                    <summary>{question.question}</summary>
                    <div
                      className="faq-answer"
                      dangerouslySetInnerHTML={{ __html: simpleMarkdownToHTML(question.answer) }}
                    />
                  </details>
                ))}
              </section>
            ))}
          </div>
        </div>
      </div>
    </PublicChrome>
  );
}

function FaqToc({
  sections,
  activeId,
  label
}: {
  sections: Array<{ slug: string; title: string }>;
  activeId: string;
  label: string;
}) {
  return (
    <>
      <details className="faq-toc-mobile">
        <summary>{label}</summary>
        <TocList sections={sections} activeId={activeId} />
      </details>
      <nav className="faq-toc" aria-label={label}>
        <div className="faq-toc-title">{label}</div>
        <TocList sections={sections} activeId={activeId} />
      </nav>
    </>
  );
}

function TocList({
  sections,
  activeId
}: {
  sections: Array<{ slug: string; title: string }>;
  activeId: string;
}) {
  return (
    <ul className="faq-toc-list">
      {sections.map((section) => (
        <li key={section.slug}>
          <a
            href={`/faq#${section.slug}`}
            className={activeId === section.slug ? 'active' : undefined}
            aria-current={activeId === section.slug ? 'location' : undefined}
          >
            {section.title}
          </a>
        </li>
      ))}
    </ul>
  );
}

function useViewportScrollSpy(ids: string[]): string {
  const [activeId, setActiveId] = useState(ids[0] ?? '');
  const idsKey = ids.join('|');
  const idsRef = useRef(ids);
  idsRef.current = ids;

  useEffect(() => {
    if (idsRef.current.length === 0) return;

    const intersecting = new Set<string>();
    const observer = new IntersectionObserver(
      (entries) => {
        for (const entry of entries) {
          const id = (entry.target as HTMLElement).id;
          if (entry.isIntersecting) intersecting.add(id);
          else intersecting.delete(id);
        }
        const ordered = idsRef.current.filter((id) => intersecting.has(id));
        if (ordered.length > 0) {
          setActiveId(ordered[ordered.length - 1]);
        }
      },
      { root: null, rootMargin: '-8% 0px -75% 0px', threshold: 0 }
    );

    for (const id of idsRef.current) {
      const element = document.getElementById(id);
      if (element) observer.observe(element);
    }

    return () => observer.disconnect();
  }, [idsKey]);

  return activeId;
}
