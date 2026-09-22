import { describe, expect, it } from 'vitest';

import {
  chapterIndexFromTitle,
  isInlineTocTitle,
  promoteFirstParagraph,
  slugifyDocsHeading,
  splitChapterLeadHtml,
  splitPublicDocsHtml,
  stripPublicDocsIntroUrls,
  tocHeadingLabel
} from './publicDocs';

describe('public docs helpers', () => {
  it('strips local instance URL lines from the intro', () => {
    const markdown = [
      '# JoveMail API 助手指南',
      '',
      '本文档和 OpenAPI 文档来自同一份接口注册表。不要反向猜测服务、隐藏端点或未声明参数。',
      '',
      'API 基础 URL: `http://localhost:5173`',
      'Markdown 文档: `http://localhost:5173/api/docs.md`',
      'OpenAPI JSON: `http://localhost:5173/api/openapi.json`',
      'OpenAPI YAML: `http://localhost:5173/api/openapi.yaml`',
      '主自动化端点使用 `/api/` 前缀。',
      'JoveMail 是开源且可自部署的项目。',
      '',
      '## 1. 快速开始'
    ].join('\n');

    const stripped = stripPublicDocsIntroUrls(markdown);
    expect(stripped).toContain('## 1. 快速开始');
    expect(stripped).not.toContain('主自动化端点使用');
    expect(stripped).not.toContain('本文档和 OpenAPI 文档来自同一份接口注册表');
    expect(stripped).not.toContain('不要反向猜测');
    expect(stripped).not.toContain('开源且可自部署');
    expect(stripped).not.toContain('localhost');
    expect(stripped).not.toContain('API 基础 URL');
    expect(stripped).not.toContain('OpenAPI JSON');
  });

  it('strips English intro URL labels the same way', () => {
    const markdown = [
      'This document and the OpenAPI document share one registry.',
      'Do not reverse-engineer hidden endpoints.',
      'JoveMail is open-source and self-hostable.',
      'API base URL: `http://localhost:3000`',
      'Markdown docs: `http://localhost:3000/api/docs.md`',
      'OpenAPI JSON: `http://localhost:3000/api/openapi.json`',
      'Keep this sentence.'
    ].join('\n');

    const stripped = stripPublicDocsIntroUrls(markdown);
    expect(stripped).toBe('Keep this sentence.');
    expect(stripped).not.toContain('This document and the OpenAPI');
    expect(stripped).not.toContain('Do not reverse-engineer');
    expect(stripped).not.toContain('open-source');
  });

  it('drops leading chapter numbers from TOC labels', () => {
    expect(tocHeadingLabel('1. 快速开始')).toBe('快速开始');
    expect(tocHeadingLabel('8. 错误码与排查')).toBe('错误码与排查');
    expect(tocHeadingLabel('3、场景：接入已有 Gmail/Outlook')).toBe('场景：接入已有 Gmail/Outlook');
    expect(tocHeadingLabel('核心概念')).toBe('核心概念');
  });

  it('reads chapter indexes from numbered titles', () => {
    expect(chapterIndexFromTitle('1. 快速开始', 9)).toBe(1);
    expect(chapterIndexFromTitle('8、错误码与排查', 9)).toBe(8);
    expect(chapterIndexFromTitle('核心概念', 2)).toBe(2);
  });

  it('recognizes inline TOC headings', () => {
    expect(isInlineTocTitle('目录')).toBe(true);
    expect(isInlineTocTitle('Table of Contents')).toBe(true);
    expect(isInlineTocTitle('1. 快速开始')).toBe(false);
  });

  it('slugifies headings and de-duplicates', () => {
    const used = new Set<string>();
    expect(slugifyDocsHeading('1. 快速开始', used)).toBe('docs-1-快速开始');
    expect(slugifyDocsHeading('1. 快速开始', used)).toBe('docs-1-快速开始-2');
  });

  it('promotes the first paragraph into a chapter lead', () => {
    expect(promoteFirstParagraph('<p>开场。</p><p>后文。</p>')).toBe(
      '<p class="docs-chapter-lead">开场。</p><p>后文。</p>'
    );
    expect(promoteFirstParagraph('<h3>小节</h3><p>后文。</p>')).toBe('<h3>小节</h3><p>后文。</p>');
  });

  it('splits the first paragraph out of the boxed chapter body', () => {
    expect(splitChapterLeadHtml('<p>开场。</p><h3>准备</h3><p>后文。</p>')).toEqual({
      leadHtml: '<p class="docs-chapter-lead">开场。</p>',
      bodyHtml: '<h3>准备</h3><p>后文。</p>'
    });
    expect(splitChapterLeadHtml('<h3>准备</h3><p>后文。</p>')).toEqual({
      leadHtml: '',
      bodyHtml: '<h3>准备</h3><p>后文。</p>'
    });
  });

  it('splits markdown HTML into numbered chapters and skips the inline TOC', () => {
    const html = [
      '<p>导语。</p>',
      '<h2>目录</h2>',
      '<ul><li>快速开始</li></ul>',
      '<h2 id="docs-1-快速开始">1. 快速开始</h2>',
      '<p>五分钟内生成邮箱。</p><p>准备 API Key。</p>',
      '<h2 id="docs-2-核心概念">2. 核心概念</h2>',
      '<p>两个平面不要混用。</p>'
    ].join('');

    const { introHtml, chapters } = splitPublicDocsHtml(html);
    expect(introHtml).toContain('导语。');
    expect(chapters).toHaveLength(2);
    expect(chapters[0]).toMatchObject({
      id: 'docs-1-快速开始',
      title: '1. 快速开始',
      label: '快速开始',
      index: 1
    });
    expect(chapters[0].leadHtml).toContain('class="docs-chapter-lead"');
    expect(chapters[0].leadHtml).toContain('五分钟内生成邮箱。');
    expect(chapters[0].html).toContain('准备 API Key。');
    expect(chapters[0].html).not.toContain('class="docs-chapter-lead"');
    expect(chapters[0].html).not.toContain('<h2');
    expect(chapters[1].label).toBe('核心概念');
    expect(chapters[1].index).toBe(2);
  });

  it('keeps the chapter after an inline TOC even when the list is padded', () => {
    const html = [
      '<p>导语。</p>',
      '<h2>目录</h2>',
      '\n  <ol><li>快速开始</li></ol>\n',
      '<h2>1. 快速开始</h2>',
      '<h3>准备</h3><p>正文。</p>'
    ].join('');

    const { chapters } = splitPublicDocsHtml(html);
    expect(chapters).toHaveLength(1);
    expect(chapters[0].leadHtml).toBe('');
    expect(chapters[0].html).toContain('<h3>准备</h3>');
    expect(chapters[0].html).toContain('正文。');
    expect(chapters[0].html).not.toContain('class="docs-chapter-lead"');
  });
});
