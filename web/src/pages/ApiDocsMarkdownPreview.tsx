import { useState } from 'react';
import { ChevronDown } from 'lucide-react';
import { simpleMarkdownToHTML } from '../lib/markdown';
import { API_DOCS_MD_PATH } from '../lib/apiDocs';
import { useText } from '../locales';

interface ApiDocsMarkdownPreviewProps {
  markdown: string;
  isError: boolean;
  markdownURL: string;
}

/** 收缩为可折叠的原始 Markdown 核对入口，不再占据半屏。 */
export function ApiDocsMarkdownPreview({ markdown, isError, markdownURL }: ApiDocsMarkdownPreviewProps) {
  const text = useText();
  const [open, setOpen] = useState(false);

  return (
    <section className="api-docs-preview api-docs-md-raw">
      <button
        type="button"
        className="api-docs-md-raw-toggle"
        aria-expanded={open}
        onClick={() => setOpen((value) => !value)}
      >
        <div>
          <h2>{text.apiDocs.previewTitle}</h2>
          <p>{isError ? `${markdownURL} local fallback` : API_DOCS_MD_PATH}</p>
        </div>
        <ChevronDown size={16} className={open ? 'open' : ''} />
      </button>
      {open && (
        <div
          className="api-docs-md-preview"
          dangerouslySetInnerHTML={{ __html: simpleMarkdownToHTML(markdown) }}
        />
      )}
    </section>
  );
}
