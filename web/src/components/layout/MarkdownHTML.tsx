import { useEffect, useRef } from 'react';
import { copy } from '../../lib/clipboard';
import { currentText, useText } from '../../locales';
import '../../styles/docs-read.css';

type MarkdownHTMLProps = {
  html: string;
  className?: string;
};

export function MarkdownHTML({ html, className }: MarkdownHTMLProps) {
  const text = useText();
  const copyLabel = text.docsPublic.copyCode;
  const ref = useRef<HTMLDivElement>(null);

  useEffect(() => {
    const root = ref.current;
    if (!root) return;

    const cleanups: Array<() => void> = [];
    root.querySelectorAll<HTMLElement>('.docs-code-panel').forEach((panel) => {
      const head = panel.querySelector('.docs-code-panel-head');
      const code = panel.querySelector('pre code');
      if (!head || !code || head.querySelector('.docs-code-copy')) return;

      const button = document.createElement('button');
      button.type = 'button';
      button.className = 'docs-code-copy';
      const label = () => currentText().docsPublic.copyCode;
      button.textContent = label();
      button.setAttribute('aria-label', label());

      let copiedTimer: ReturnType<typeof window.setTimeout> | undefined;
      const onClick = () => {
        const t = currentText();
        void copy(code.textContent || '', { toastMessage: t.common.copied }).then((ok) => {
          if (!ok) return;
          button.textContent = t.common.copied;
          if (copiedTimer) window.clearTimeout(copiedTimer);
          copiedTimer = window.setTimeout(() => {
            button.textContent = label();
          }, 1500);
        });
      };

      button.addEventListener('click', onClick);
      head.appendChild(button);
      cleanups.push(() => {
        if (copiedTimer) window.clearTimeout(copiedTimer);
        button.removeEventListener('click', onClick);
        button.remove();
      });
    });

    return () => cleanups.forEach((fn) => fn());
  }, [html, copyLabel]);

  return <div ref={ref} className={className} dangerouslySetInnerHTML={{ __html: html }} />;
}
