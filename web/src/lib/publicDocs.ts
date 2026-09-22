const PUBLIC_DOCS_INTRO_URL_LINE =
  /^\s*(API 基础 URL|Markdown 文档|OpenAPI JSON|OpenAPI YAML|API base URL|Markdown docs?)\s*:/i;

export type PublicDocsChapter = {
  id: string;
  title: string;
  label: string;
  index: number;
  html: string;
};

export function stripPublicDocsIntroUrls(markdown: string): string {
  return markdown
    .split('\n')
    .filter((line) => !PUBLIC_DOCS_INTRO_URL_LINE.test(line))
    .join('\n')
    .replace(/\n{3,}/g, '\n\n');
}

export function tocHeadingLabel(title: string): string {
  return title.replace(/^\d+[.、]\s*/, '').trim();
}

export function chapterIndexFromTitle(title: string, fallback: number): number {
  const match = title.trim().match(/^(\d+)[.、]/);
  return match ? Number(match[1]) : fallback;
}

export function isInlineTocTitle(title: string) {
  const normalized = title.trim().toLowerCase();
  return normalized === '目录' || normalized === 'contents' || normalized === 'table of contents';
}

export function slugifyDocsHeading(title: string, used: Set<string>) {
  const base =
    title
      .toLowerCase()
      .replace(/[^\p{L}\p{N}]+/gu, '-')
      .replace(/^-+|-+$/g, '') || 'section';
  let id = `docs-${base}`;
  let n = 2;
  while (used.has(id)) {
    id = `docs-${base}-${n}`;
    n += 1;
  }
  used.add(id);
  return id;
}

export function promoteFirstParagraph(html: string): string {
  return html.replace(/^\s*<p>/, '<p class="docs-chapter-lead">');
}

export function splitPublicDocsHtml(html: string): { introHtml: string; chapters: PublicDocsChapter[] } {
  const used = new Set<string>();
  const chapters: PublicDocsChapter[] = [];
  let introHtml = '';
  const parts = html.split(/(<h2\b[^>]*>[\s\S]*?<\/h2>)/i);

  for (let i = 0; i < parts.length; i += 1) {
    const part = parts[i];
    if (!part) continue;
    const heading = part.match(/^<h2\b([^>]*)>([\s\S]*?)<\/h2>$/i);
    if (!heading) {
      if (chapters.length === 0) introHtml += part;
      continue;
    }
    const title = heading[2].replace(/<[^>]+>/g, '').trim();
    if (isInlineTocTitle(title)) {
      const next = parts[i + 1];
      if (next && /^<(ul|ol)\b/i.test(next.trim())) {
        parts[i + 1] = '';
      }
      continue;
    }
    const idFromAttr = heading[1].match(/\sid="([^"]+)"/i)?.[1];
    const id = idFromAttr || slugifyDocsHeading(title, used);
    used.add(id);
    const body = parts[i + 1] && !/^<h2\b/i.test(parts[i + 1]) ? parts[i + 1] : '';
    if (body) parts[i + 1] = '';
    const index = chapterIndexFromTitle(title, chapters.length + 1);
    chapters.push({
      id,
      title,
      label: tocHeadingLabel(title),
      index,
      html: promoteFirstParagraph(body)
    });
  }

  return { introHtml, chapters };
}
