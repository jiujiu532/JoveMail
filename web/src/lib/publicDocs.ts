const PUBLIC_DOCS_INTRO_URL_LINE =
  /^\s*(API 基础 URL|Markdown 文档|OpenAPI JSON|OpenAPI YAML|API base URL|Markdown docs?)\s*:/i;

const PUBLIC_DOCS_INTRO_NOISE = [
  /^\s*本文档和 OpenAPI 文档来自同一份接口注册表/,
  /^\s*不要反向猜测/,
  /^\s*主自动化端点使用/,
  /^\s*JoveMail 是开源且可自部署/,
  /^\s*This document and the OpenAPI/,
  /^\s*JoveMail is open-source/,
  /^\s*Do not reverse-engineer/
];

export type PublicDocsChapter = {
  id: string;
  title: string;
  label: string;
  index: number;
  leadHtml: string;
  html: string;
};

export function stripPublicDocsIntroUrls(markdown: string): string {
  return markdown
    .split('\n')
    .filter((line) => !PUBLIC_DOCS_INTRO_URL_LINE.test(line) && !PUBLIC_DOCS_INTRO_NOISE.some((pattern) => pattern.test(line)))
    .join('\n')
    .replace(/\n{3,}/g, '\n\n');
}

type MarkdownSection = {
  title: string;
  headingLine: string;
  body: string;
};

function normalizeMarkdownNewlines(markdown: string): string {
  return markdown.replace(/\r\n?/g, '\n');
}

function collapseMarkdownBlanks(markdown: string): string {
  return markdown.replace(/\n{3,}/g, '\n\n').replace(/^\n+/, '').replace(/\n+$/, '');
}

function splitMarkdownByHeading(markdown: string, level: number): { prelude: string; sections: MarkdownSection[] } {
  const headingRe = new RegExp(`^#{${level}}\\s+(?!#)(.+)$`);
  const lines = normalizeMarkdownNewlines(markdown).split('\n');
  const sections: MarkdownSection[] = [];
  const prelude: string[] = [];
  let current: { title: string; headingLine: string; bodyLines: string[] } | null = null;
  let inFence = false;

  for (const line of lines) {
    if (/^```/.test(line.trim())) inFence = !inFence;
    const match = !inFence ? line.match(headingRe) : null;
    if (match) {
      if (current) {
        sections.push({ title: current.title, headingLine: current.headingLine, body: current.bodyLines.join('\n') });
      }
      current = { title: match[1].trim(), headingLine: line, bodyLines: [] };
      continue;
    }
    if (current) current.bodyLines.push(line);
    else prelude.push(line);
  }
  if (current) {
    sections.push({ title: current.title, headingLine: current.headingLine, body: current.bodyLines.join('\n') });
  }

  return { prelude: prelude.join('\n'), sections };
}

function joinMarkdownSections(prelude: string, sections: MarkdownSection[]): string {
  const chunks = [prelude, ...sections.map((section) => `${section.headingLine}\n${section.body}`)];
  return collapseMarkdownBlanks(chunks.join('\n'));
}

function keepHeadingSections(markdown: string, level: number, keepTitle: (title: string) => boolean): string {
  const { prelude, sections } = splitMarkdownByHeading(markdown, level);
  return joinMarkdownSections(prelude, sections.filter((section) => keepTitle(section.title)));
}

function isAdminDomainHeading(title: string) {
  return /域名：?\s*公共\s*vs\s*私有/.test(title);
}

function isSessionEndpointHeading(title: string) {
  return /Web 会话/.test(title);
}

function isRemoteAdminStatusHeading(title: string) {
  return /远程连接状态/.test(title);
}

function isSessionSampleHeading(title: string) {
  return /^A[.．]/.test(title) || (/Web 会话/.test(title) && !/不要|不能|不是/.test(title));
}

function stripSessionWarningTail(body: string): string {
  return collapseMarkdownBlanks(
    body.replace(/\n---\s*\n+(?:\*\*[^\n]*警示[^\n]*\*\*\s*\n*)?/g, '\n')
  );
}

function dropSessionExampleBlocks(body: string): string {
  return collapseMarkdownBlanks(
    body.replace(/\*\*\d+\)[^\n]*Web 会话[^\n]*\*\*[\s\S]*?(?=\*\*\d+\)|$)/g, '')
  );
}

function isSessionManagementLine(line: string) {
  if (/不要|不能|不是|禁止/.test(line)) return false;
  return (
    /\*\*会话侧\*\*/.test(line) ||
    /\/api\/remote-connections\b/.test(line) ||
    /\/api\/remote-connection-groups\b/.test(line) ||
    /\/api\/remote-connection-tags\b/.test(line)
  );
}

function dropSessionManagementLines(body: string): string {
  const lines = normalizeMarkdownNewlines(body).split('\n');
  let inFence = false;
  const kept: string[] = [];
  for (const line of lines) {
    if (/^```/.test(line.trim())) {
      inFence = !inFence;
      kept.push(line);
      continue;
    }
    if (!inFence && isSessionManagementLine(line)) continue;
    kept.push(line);
  }
  return collapseMarkdownBlanks(kept.join('\n'));
}

function dropSessionParamBlocks(body: string): string {
  const blocks = body.split(/\n(?=\*\*`)/);
  return collapseMarkdownBlanks(
    blocks
      .filter(
        (block) =>
          !/\/api\/remote-connections\b/.test(block) &&
          !/\/api\/remote-connection-groups\b/.test(block) &&
          !/\/api\/remote-connection-tags\b/.test(block)
      )
      .join('\n')
  );
}

function slimPublicDocsChapter(body: string): string {
  let next = keepHeadingSections(
    body,
    3,
    (heading) => !isAdminDomainHeading(heading) && !isSessionEndpointHeading(heading) && !isRemoteAdminStatusHeading(heading)
  );
  next = keepHeadingSections(next, 4, (heading) => !isSessionSampleHeading(heading));
  next = next.replace(/^####\s+B[.．]\s+/gm, '#### ');
  next = stripSessionWarningTail(next);
  next = dropSessionExampleBlocks(next);
  next = dropSessionManagementLines(next);

  const { prelude, sections } = splitMarkdownByHeading(next, 3);
  const slimmedSections = sections.map((section) =>
    /关键参数/.test(section.title) ? { ...section, body: dropSessionParamBlocks(section.body) } : section
  );
  return joinMarkdownSections(prelude, slimmedSections);
}

function retitlePublicDocsChapters(markdown: string): string {
  let index = 0;
  return markdown.replace(/^##\s+(.+)$/gm, (_match, rawTitle: string) => {
    const title = String(rawTitle).trim();
    if (isInlineTocTitle(title)) return `## ${title}`;
    index += 1;
    return `## ${index}. ${tocHeadingLabel(title)}`;
  });
}

export function slimPublicDocsMarkdown(markdown: string): string {
  const stripped = stripPublicDocsIntroUrls(normalizeMarkdownNewlines(markdown));
  const { prelude, sections } = splitMarkdownByHeading(stripped, 2);
  const kept = sections
    .filter((section) => !isInlineTocTitle(section.title))
    .map((section) => ({
      ...section,
      body: slimPublicDocsChapter(section.body)
    }))
    .filter((section) => collapseMarkdownBlanks(section.body) !== '' || tocHeadingLabel(section.title) !== '');

  return retitlePublicDocsChapters(joinMarkdownSections(prelude, kept));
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
  return html.replace(/^\s*<p(\s[^>]*)?>/i, '<p class="docs-chapter-lead">');
}

export function splitChapterLeadHtml(html: string): { leadHtml: string; bodyHtml: string } {
  const match = html.match(/^\s*(<p(?:\s[^>]*)?>[\s\S]*?<\/p>)/i);
  if (!match) return { leadHtml: '', bodyHtml: html };
  return {
    leadHtml: match[1].replace(/^<p(\s[^>]*)?>/i, '<p class="docs-chapter-lead">'),
    bodyHtml: html.slice(match[0].length)
  };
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
    const { leadHtml, bodyHtml } = splitChapterLeadHtml(body);
    chapters.push({
      id,
      title,
      label: tocHeadingLabel(title),
      index,
      leadHtml,
      html: bodyHtml
    });
  }

  chapters.forEach((chapter, offset) => {
    chapter.index = offset + 1;
  });

  return { introHtml, chapters };
}
