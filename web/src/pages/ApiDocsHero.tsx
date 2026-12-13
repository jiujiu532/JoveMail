import { Bot, Braces, Check, Copy, Download, FileText, Link2, Sparkles } from 'lucide-react';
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
        <p className="docs-chapter-lead api-docs-hero-lead">{text.apiDocs.desc}</p>
      </div>

      <div className="api-docs-hero-toolbar">
        <div className="public-page-chips docs-meta-links api-docs-hero-formats">
          <a href={markdownURL} className="api-docs-format-link">
            <FileText size={13} aria-hidden="true" />
            <span>{text.docsPublic.markdown}</span>
          </a>
          <a href={skillURL} className="api-docs-format-link">
            <Sparkles size={13} aria-hidden="true" />
            <span>{text.docsPublic.skill}</span>
          </a>
          <a href={openapiURL} className="api-docs-format-link">
            <Braces size={13} aria-hidden="true" />
            <span>{text.docsPublic.openapi}</span>
          </a>
        </div>

        <div className="docs-ai-actions api-docs-hero-actions">
          <CopyPlainTextChip value={markdown} />
          <button
            type="button"
            className="api-docs-toolbar-btn"
            onClick={() => downloadMarkdown('jovemail-api-docs.md', markdown)}
          >
            <Download size={13} aria-hidden="true" />
            <span>{text.common.exportMd}</span>
          </button>
          <button
            type="button"
            className={`api-docs-toolbar-btn ${docsCopied ? 'is-copied' : ''}`}
            onClick={() => {
              void copy(markdownURL, { toastMessage: text.apiDocs.docsLinkCopied }).then((ok) => {
                if (ok) markDocsCopied();
              });
            }}
          >
            {docsCopied ? <Check size={13} aria-hidden="true" /> : <Link2 size={13} aria-hidden="true" />}
            <span>{docsCopied ? text.common.copied : text.common.copyMdLink}</span>
          </button>
          <button
            type="button"
            className={`api-docs-toolbar-btn ${skillCopied ? 'is-copied' : ''}`}
            onClick={() => {
              void copy(skillURL, { toastMessage: text.apiDocs.skillLinkCopied }).then((ok) => {
                if (ok) markSkillCopied();
              });
            }}
          >
            {skillCopied ? <Check size={13} aria-hidden="true" /> : <Bot size={13} aria-hidden="true" />}
            <span>{skillCopied ? text.common.copied : text.apiDocs.copySkillLink}</span>
          </button>
          <button
            type="button"
            className={`api-docs-toolbar-btn ${promptCopied ? 'is-copied' : ''}`}
            onClick={() => {
              void copy(prompt, { toastMessage: text.apiDocs.skillPromptCopied }).then((ok) => {
                if (ok) markPromptCopied();
              });
            }}
          >
            {promptCopied ? <Check size={13} aria-hidden="true" /> : <Copy size={13} aria-hidden="true" />}
            <span>{promptCopied ? text.common.copied : text.apiDocs.copySkillPrompt}</span>
          </button>
        </div>
      </div>
    </section>
  );
}
