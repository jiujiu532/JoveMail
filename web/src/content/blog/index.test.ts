import { describe, expect, it } from 'vitest';

import { getBlogPost, listBlogPosts } from './index';

const REQUIRED_SLUGS = ['self-hosted-inbox', 'point-mx-at-jovemail', 'api-key-create-and-poll'] as const;

describe('blog catalog', () => {
  it('lists the three v1 tutorials for zh-CN and en-US', () => {
    const zh = listBlogPosts('zh-CN');
    const en = listBlogPosts('en-US');

    expect(zh.map((post) => post.slug).sort()).toEqual([...REQUIRED_SLUGS].sort());
    expect(en.map((post) => post.slug).sort()).toEqual([...REQUIRED_SLUGS].sort());
    expect(zh.every((post) => post.locale === 'zh-CN')).toBe(true);
    expect(en.every((post) => post.locale === 'zh-CN')).toBe(true);
  });

  it('sorts by date descending', () => {
    const dates = listBlogPosts('zh-CN').map((post) => post.date);
    expect(dates).toEqual([...dates].sort((a, b) => (a < b ? 1 : a > b ? -1 : 0)));
  });

  it('resolves known slugs and misses unknown ones', () => {
    expect(getBlogPost('self-hosted-inbox', 'zh-CN')?.title).toContain('自托管');
    expect(getBlogPost('missing-post', 'zh-CN')).toBeUndefined();
    expect(getBlogPost('SELF-HOSTED-INBOX', 'en-US')?.slug).toBe('self-hosted-inbox');
  });

  it('does not embed competitor brands or live secrets', () => {
    const bodies = listBlogPosts('zh-CN')
      .map((post) => `${post.title}\n${post.excerpt}\n${post.markdown}`)
      .join('\n');
    expect(bodies).not.toMatch(/yyds|hlool|gptmail|temp-mail|guerrillamail|mailinator|10minutemail/i);
    expect(bodies).toContain('key-jovemail-');
    expect(bodies).not.toMatch(/key-jovemail-[A-Za-z0-9_-]{16,}/);
    expect(bodies).not.toMatch(/SECRET_ENCRYPTION_KEY|refresh_token|sk_live_/i);
  });
});
