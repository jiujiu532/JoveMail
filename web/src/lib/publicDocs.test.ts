import { describe, expect, it } from 'vitest';

import { stripPublicDocsIntroUrls, tocHeadingLabel } from './publicDocs';

describe('public docs helpers', () => {
  it('strips local instance URL lines from the intro', () => {
    const markdown = [
      '# JoveMail API 助手指南',
      '',
      '本文档和 OpenAPI 文档来自同一份接口注册表。',
      '',
      'API 基础 URL: `http://localhost:5173`',
      'Markdown 文档: `http://localhost:5173/api/docs.md`',
      'OpenAPI JSON: `http://localhost:5173/api/openapi.json`',
      'OpenAPI YAML: `http://localhost:5173/api/openapi.yaml`',
      '主自动化端点使用 `/api/` 前缀。',
      '',
      '## 1. 快速开始'
    ].join('\n');

    const stripped = stripPublicDocsIntroUrls(markdown);
    expect(stripped).toContain('主自动化端点使用 `/api/` 前缀。');
    expect(stripped).toContain('## 1. 快速开始');
    expect(stripped).not.toContain('localhost');
    expect(stripped).not.toContain('API 基础 URL');
    expect(stripped).not.toContain('OpenAPI JSON');
  });

  it('strips English intro URL labels the same way', () => {
    const markdown = [
      'API base URL: `http://localhost:3000`',
      'Markdown docs: `http://localhost:3000/api/docs.md`',
      'OpenAPI JSON: `http://localhost:3000/api/openapi.json`',
      'Keep this sentence.'
    ].join('\n');

    expect(stripPublicDocsIntroUrls(markdown)).toBe('Keep this sentence.');
  });

  it('drops leading chapter numbers from TOC labels', () => {
    expect(tocHeadingLabel('1. 快速开始')).toBe('快速开始');
    expect(tocHeadingLabel('8. 错误码与排查')).toBe('错误码与排查');
    expect(tocHeadingLabel('3、场景：接入已有 Gmail/Outlook')).toBe('场景：接入已有 Gmail/Outlook');
    expect(tocHeadingLabel('核心概念')).toBe('核心概念');
  });
});
