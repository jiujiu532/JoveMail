const PUBLIC_DOCS_INTRO_URL_LINE =
  /^\s*(API 基础 URL|Markdown 文档|OpenAPI JSON|OpenAPI YAML|API base URL|Markdown docs?)\s*:/i;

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
