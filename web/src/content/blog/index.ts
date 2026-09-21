import { apiKeyCreateAndPoll } from './api-key-create-and-poll';
import { pointMxAtJovemail } from './point-mx-at-jovemail';
import { selfHostedInbox } from './self-hosted-inbox';
import type { BlogPost } from './types';

const POSTS: BlogPost[] = [selfHostedInbox, pointMxAtJovemail, apiKeyCreateAndPoll];

export type { BlogPost } from './types';

function isVisible(post: BlogPost) {
  return !post.draft || !import.meta.env.PROD;
}

function sortByDateDesc(posts: BlogPost[]) {
  return [...posts].sort((a, b) => (a.date < b.date ? 1 : a.date > b.date ? -1 : a.slug.localeCompare(b.slug)));
}

/** v1 正文仅中文；en-US 仍返回同一批中文文章，避免公共 /blog 在英文界面空列表。 */
export function listBlogPosts(locale: BlogPost['locale']): BlogPost[] {
  const visible = POSTS.filter(isVisible);
  const localized = visible.filter((post) => post.locale === locale);
  return sortByDateDesc(localized.length > 0 ? localized : visible.filter((post) => post.locale === 'zh-CN'));
}

export function getBlogPost(slug: string, locale: BlogPost['locale']): BlogPost | undefined {
  const needle = slug.trim().toLowerCase();
  if (!needle) return undefined;
  return listBlogPosts(locale).find((post) => post.slug === needle);
}
