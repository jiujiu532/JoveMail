import type { ReactNode } from 'react';

type DocsChapterHeadProps = {
  index: number;
  title: string;
  meta?: string;
};

export function DocsChapterHead({ index, title, meta }: DocsChapterHeadProps) {
  return (
    <header className="docs-chapter-head">
      <span className="docs-chapter-index" aria-hidden="true">
        {String(index).padStart(2, '0')}
      </span>
      <h2>{title}</h2>
      {meta ? <span className="docs-chapter-meta">{meta}</span> : null}
    </header>
  );
}

type DocsChapterProps = {
  id: string;
  index: number;
  title: string;
  meta?: string;
  lead?: ReactNode;
  unboxed?: boolean;
  className?: string;
  children?: ReactNode;
};

export function DocsChapter({ id, index, title, meta, lead, unboxed, className, children }: DocsChapterProps) {
  const classes = ['docs-chapter', unboxed ? 'docs-chapter-unboxed' : '', className].filter(Boolean).join(' ');
  const leadNode =
    lead == null || lead === false
      ? null
      : typeof lead === 'string' || typeof lead === 'number'
        ? <p className="docs-chapter-lead">{lead}</p>
        : <div className="docs-chapter-lead">{lead}</div>;

  return (
    <section id={id} className={classes}>
      <DocsChapterHead index={index} title={title} meta={meta} />
      {leadNode}
      {children ? <div className="docs-chapter-body">{children}</div> : null}
    </section>
  );
}
