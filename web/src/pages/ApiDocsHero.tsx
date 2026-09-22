import { Bot, Check, Copy, Download, Link2 } from 'lucide-react';
import { CopyPlainTextChip } from '../components/layout/CopyPlainTextChip';
import { useText } from '../locales';
import { useCopyState } from '../hooks/useCopyState';
import { copy } from '../lib/clipboard';
import { downloadMarkdown } from '../lib/download';
import { API_OPENAPI_JSON_PATH } from '../lib/apiDocs';

interface ApiDocsHeroProps {
  markdownURL: string;
  skillURL: string;
  prompt: string;
  markdown: string;
}

export function ApiDocsHero({ markdownURL, skillURL, prompt, markdown }: ApiDocsHeroProps) {
  const text = useText();
  const [docsCopied, markDocsCopied] = useCopyState();
  const [skillCopied, markSkillCopied] = useCopyState();
  const [promptCopied, markPromptCopied] = useCopyState();
  const openapiURL = new URL(API_OPENAPI_JSON_PATH, markdownURL).href;

  return (
    <section className="api-docs-hero">
      <div className="api-docs-hero-copy">
        <h1>{text.apiDocs.title}</h1>
        <div className="public-page-chips docs-meta-links api-docs-hero-chips">
          <CopyPlainTextChip value={markdown} />
          <a href={markdownURL}>{text.docsPublic.markdown}</a>
          <a href={skillURL}>{text.docsPublic.skill}</a>
          <a href={openapiURL}>{text.docsPublic.openapi}</a>
        </div>
        <p className="docs-chapter-lead api-docs-hero-lead">{text.apiDocs.desc}</p>
      </div>

      <div className="docs-ai-actions api-docs-hero-actions">
        <button
          type="button"
          className="btn-secondary"
          onClick={() => {
            void copy(markdownURL, { toastMessage: text.apiDocs.docsLinkCopied }).then((ok) => {
              if (ok) markDocsCopied();
            });
          }}
        >
          {docsCopied ? <Check size={15} /> : <Link2 size={15} />}
          {docsCopied ? text.common.copied : text.common.copyMdLink}
        </button>
        <button type="button" className="btn-secondary" onClick={() => downloadMarkdown('jovemail-api-docs.md', markdown)}>
          <Download size={15} />
          {text.common.exportMd}
        </button>
        <button
          type="button"
          className="btn-secondary"
          onClick={() => {
            void copy(skillURL, { toastMessage: text.apiDocs.skillLinkCopied }).then((ok) => {
              if (ok) markSkillCopied();
            });
          }}
        >
          {skillCopied ? <Check size={15} /> : <Bot size={15} />}
          {skillCopied ? text.common.copied : text.apiDocs.copySkillLink}
        </button>
        <button
          type="button"
          className="btn-secondary"
          onClick={() => {
            void copy(prompt, { toastMessage: text.apiDocs.skillPromptCopied }).then((ok) => {
              if (ok) markPromptCopied();
            });
          }}
        >
          {promptCopied ? <Check size={15} /> : <Copy size={15} />}
          {promptCopied ? text.common.copied : text.apiDocs.copySkillPrompt}
        </button>
      </div>
    </section>
  );
}
