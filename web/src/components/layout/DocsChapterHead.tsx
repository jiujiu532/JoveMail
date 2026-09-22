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
