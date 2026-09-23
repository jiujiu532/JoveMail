import { useMemo, useState } from 'react';
import { faqSectionsFor } from '../content/faq';
import { DocsChapter } from '../components/layout/DocsChapterHead';
import { MarkdownHTML } from '../components/layout/MarkdownHTML';
import { PublicChrome } from '../components/layout/PublicChrome';
import { useScrollSpy } from '../hooks/useScrollSpy';
import { simpleMarkdownToHTML } from '../lib/markdown';
import { useText } from '../locales';
import { useAppStore } from '../store';
import { ApiDocsToc } from './ApiDocsToc';
import '../styles/api-docs.css';
import '../styles/docs-read.css';
import '../styles/faq.css';

type FaqPageProps = {
  signedIn?: boolean;
};

export function FaqPage({ signedIn }: FaqPageProps) {
  const language = useAppStore((state) => state.language);
  const text = useText();
  const sections = faqSectionsFor(language);
  const tocItems = useMemo(
    () => sections.map((section) => ({ id: section.slug, title: section.title })),
    [sections]
  );
  const sectionIds = useMemo(() => tocItems.map((item) => item.id), [tocItems]);
  const activeId = useScrollSpy(sectionIds);
  const questionCount = sections.reduce((sum, section) => sum + section.questions.length, 0);
  const [tocMobileOpen, setTocMobileOpen] = useState(false);

  return (
    <PublicChrome signedIn={signedIn} active="faq">
      <div className="api-docs-page faq-page">
        <header className="api-docs-hero">
          <div className="api-docs-hero-copy">
            <h1>{text.faq.title}</h1>
            <div className="public-page-chips api-docs-hero-chips">
              <span className="public-page-chip">{text.faq.sectionCount.replace('{n}', String(sections.length))}</span>
              <span className="public-page-chip">{text.faq.questionCount.replace('{n}', String(questionCount))}</span>
            </div>
            <p className="docs-chapter-lead api-docs-hero-lead">{text.faq.subtitle}</p>
          </div>
        </header>
        <div className="api-docs-doc-layout">
          <ApiDocsToc
            items={tocItems}
            activeId={activeId}
            mobileOpen={tocMobileOpen}
            onToggleMobile={() => setTocMobileOpen((value) => !value)}
            hrefForId={(id) => `/faq#${id}`}
            label={text.faq.toc}
          />
          <div className="api-docs-article">
            {sections.map((section, index) => (
              <DocsChapter key={section.slug} id={section.slug} index={index + 1} title={section.title} className="faq-section">
                <div className="faq-items">
                  {section.questions.map((question) => (
                    <details key={question.id} id={question.id} className="faq-item">
                      <summary>{question.question}</summary>
                      <MarkdownHTML className="faq-answer" html={simpleMarkdownToHTML(question.answer)} />
                    </details>
                  ))}
                </div>
              </DocsChapter>
            ))}
          </div>
        </div>
      </div>
    </PublicChrome>
  );
}
