import { useMemo, useState } from 'react';
import { ArrowUpRight, BookOpen, Github, HelpCircle, Layers } from 'lucide-react';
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
  const isEn = language === 'en-US';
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
            <div className="public-page-chips api-docs-hero-chips faq-meta-chips">
              <span className="public-page-chip faq-meta-chip">
                <Layers size={13} aria-hidden="true" />
                <span>{text.faq.sectionCount.replace('{n}', String(sections.length))}</span>
              </span>
              <span className="public-page-chip faq-meta-chip">
                <HelpCircle size={13} aria-hidden="true" />
                <span>{text.faq.questionCount.replace('{n}', String(questionCount))}</span>
              </span>
            </div>
            <p className="docs-chapter-lead api-docs-hero-lead faq-lead-banner">{text.faq.subtitle}</p>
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
              <DocsChapter
                key={section.slug}
                id={section.slug}
                index={index + 1}
                title={section.title}
                meta={text.faq.questionCount.replace('{n}', String(section.questions.length))}
                className="faq-section"
              >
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

            {/* 底部轻盈收尾引导条：串联完整接口文档与 GitHub 反馈入口 */}
            <aside className="faq-footer-cta" aria-label={isEn ? 'Further help' : '更多帮助'}>
              <h2 className="faq-footer-cta-title">
                {isEn ? 'Still have questions?' : '还有其他问题？'}
              </h2>
              <p className="faq-footer-cta-desc">
                {isEn
                  ? 'Explore the full API reference or open an issue on GitHub.'
                  : '可以查阅完整接口文档，或前往 GitHub 提交反馈。'}
              </p>
              <div className="faq-footer-cta-actions">
                <a className="faq-footer-cta-link faq-footer-cta-primary" href="/docs">
                  <BookOpen size={15} aria-hidden="true" />
                  <span>{text.publicNav.docs}</span>
                  <ArrowUpRight size={14} className="faq-footer-cta-arrow" aria-hidden="true" />
                </a>
                <a
                  className="faq-footer-cta-link"
                  href="https://github.com/jovemail/JoveMail"
                  target="_blank"
                  rel="noopener noreferrer"
                >
                  <Github size={15} aria-hidden="true" />
                  <span>GitHub</span>
                  <ArrowUpRight size={14} className="faq-footer-cta-arrow" aria-hidden="true" />
                </a>
              </div>
            </aside>
          </div>
        </div>
      </div>
    </PublicChrome>
  );
}
