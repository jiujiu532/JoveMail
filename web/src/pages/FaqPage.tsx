import { faqSectionsFor } from '../content/faq';
import { DocsChapter } from '../components/layout/DocsChapterHead';
import { MarkdownHTML } from '../components/layout/MarkdownHTML';
import { PublicChrome } from '../components/layout/PublicChrome';
import { PublicToc } from '../components/layout/PublicToc';
import { useScrollSpy } from '../hooks/useScrollSpy';
import { simpleMarkdownToHTML } from '../lib/markdown';
import { useText } from '../locales';
import { useAppStore } from '../store';
import '../styles/faq.css';
import '../styles/docs-read.css';

type FaqPageProps = {
  signedIn?: boolean;
};

export function FaqPage({ signedIn }: FaqPageProps) {
  const language = useAppStore((state) => state.language);
  const text = useText();
  const sections = faqSectionsFor(language);
  const sectionIds = sections.map((section) => section.slug);
  const activeId = useScrollSpy(sectionIds);
  const questionCount = sections.reduce((sum, section) => sum + section.questions.length, 0);

  return (
    <PublicChrome signedIn={signedIn} active="faq">
      <div className={`faq-layout${sections.length > 0 ? ' faq-layout-with-toc' : ''}`}>
        <PublicToc
          items={sections.map((section, index) => ({
            id: section.slug,
            href: `/faq#${section.slug}`,
            label: section.title,
            index: index + 1
          }))}
          activeId={activeId}
          label={text.faq.toc}
          layoutId="faq-toc"
        />
        <div className="faq-main">
          <header className="public-page-head">
            <h1>{text.faq.title}</h1>
            <div className="public-page-chips">
              <span className="public-page-chip">{text.faq.sectionCount.replace('{n}', String(sections.length))}</span>
              <span className="public-page-chip">{text.faq.questionCount.replace('{n}', String(questionCount))}</span>
            </div>
            <p className="public-page-lead">{text.faq.subtitle}</p>
          </header>
          {sections.map((section, index) => (
            <DocsChapter
              key={section.slug}
              id={section.slug}
              index={index + 1}
              title={section.title}
              className="faq-section"
              unboxed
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
        </div>
      </div>
    </PublicChrome>
  );
}
