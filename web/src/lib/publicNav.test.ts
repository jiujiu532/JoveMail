import { afterEach, describe, expect, it, vi } from 'vitest';

import {
  PUBLIC_HASH_EVENT,
  PUBLIC_NAV_EVENT,
  PUBLIC_NAV_ITEMS,
  handlePublicSpaClick,
  hashTargetId,
  isPublicSpaPath,
  navigatePublic
} from './publicNav';
import {
  clearPrivateSearchSlotsForUser,
  readCurrentHistoryEntryKey,
  readPrivateSearchKeyword,
  setSearchPrivacyUserId,
} from './searchPrivacy';

describe('public nav', () => {
  afterEach(() => {
    window.history.replaceState(null, '', '/');
    sessionStorage.clear();
    clearPrivateSearchSlotsForUser();
    setSearchPrivacyUserId(null);
    vi.restoreAllMocks();
  });

  it('lists home first then the five public pages', () => {
    expect(PUBLIC_NAV_ITEMS.map((item) => item.id)).toEqual([
      'home',
      'pricing',
      'docs',
      'faq',
      'blog',
      'stats'
    ]);
    expect(PUBLIC_NAV_ITEMS[0]?.href).toBe('/');
  });

  it('accepts marketing and legal pathnames, not api or console hashes', () => {
    expect(isPublicSpaPath('/')).toBe(true);
    expect(isPublicSpaPath('/pricing')).toBe(true);
    expect(isPublicSpaPath('/blog/mx-setup')).toBe(true);
    expect(isPublicSpaPath('/terms')).toBe(true);
    expect(isPublicSpaPath('/login')).toBe(true);
    expect(isPublicSpaPath('/blog/a/b')).toBe(false);
    expect(isPublicSpaPath('/api/docs.md')).toBe(false);
    expect(isPublicSpaPath('/api/public-stats')).toBe(false);
  });

  it('decodes hash targets for TOC ids', () => {
    expect(hashTargetId('#troubleshooting')).toBe('troubleshooting');
    expect(hashTargetId('#docs-%E6%8E%92%E6%9F%A5')).toBe('docs-排查');
    expect(hashTargetId('#')).toBe('');
    expect(hashTargetId('#/pricing')).toBe('');
    expect(hashTargetId('#/api-docs')).toBe('');
  });

  it('pushState-navigates without dispatching when only the hash changes', () => {
    window.history.replaceState(null, '', '/faq');
    const pushed = vi.spyOn(window.history, 'pushState');
    const dispatched: string[] = [];
    const onNav = (event: Event) => dispatched.push(event.type);
    const onHash = (event: Event) => dispatched.push(event.type);
    window.addEventListener(PUBLIC_NAV_EVENT, onNav);
    window.addEventListener(PUBLIC_HASH_EVENT, onHash);

    navigatePublic('/faq#getting-started');

    expect(pushed).toHaveBeenCalled();
    expect(window.location.pathname).toBe('/faq');
    expect(window.location.hash).toBe('#getting-started');
    expect(dispatched).toEqual([PUBLIC_HASH_EVENT]);
    window.removeEventListener(PUBLIC_NAV_EVENT, onNav);
    window.removeEventListener(PUBLIC_HASH_EVENT, onHash);
  });

  it('re-notifies hash listeners when the same TOC link is clicked again', () => {
    window.history.replaceState(null, '', '/faq#troubleshooting');
    const dispatched: string[] = [];
    const onHash = (event: Event) => dispatched.push(event.type);
    window.addEventListener(PUBLIC_HASH_EVENT, onHash);

    navigatePublic('/faq#troubleshooting');

    expect(dispatched).toEqual([PUBLIC_HASH_EVENT]);
    window.removeEventListener(PUBLIC_HASH_EVENT, onHash);
  });

  it('notifies hash listeners when a TOC hash is cleared on the same path', () => {
    window.history.replaceState(null, '', '/faq#troubleshooting');
    const dispatched: string[] = [];
    const onHash = (event: Event) => dispatched.push(event.type);
    window.addEventListener(PUBLIC_HASH_EVENT, onHash);

    navigatePublic('/faq');

    expect(window.location.hash).toBe('');
    expect(dispatched).toEqual([PUBLIC_HASH_EVENT]);
    window.removeEventListener(PUBLIC_HASH_EVENT, onHash);
  });

  it('notifies App when the pathname changes', () => {
    window.history.replaceState(null, '', '/');
    const dispatched: string[] = [];
    const onNav = (event: Event) => dispatched.push(event.type);
    window.addEventListener(PUBLIC_NAV_EVENT, onNav);

    navigatePublic('/pricing');

    expect(window.location.pathname).toBe('/pricing');
    expect(dispatched).toEqual([PUBLIC_NAV_EVENT]);
    window.removeEventListener(PUBLIC_NAV_EVENT, onNav);
  });

  it('notifies App when leaving or entering a console #/ hash on the same pathname', () => {
    window.history.replaceState(null, '', '/#/dashboard');
    const dispatched: string[] = [];
    const onNav = (event: Event) => dispatched.push(event.type);
    window.addEventListener(PUBLIC_NAV_EVENT, onNav);

    navigatePublic('/');

    expect(window.location.pathname).toBe('/');
    expect(window.location.hash).toBe('');
    expect(dispatched).toEqual([PUBLIC_NAV_EVENT]);
    window.removeEventListener(PUBLIC_NAV_EVENT, onNav);
  });

  it('intercepts same-origin public links but leaves modified clicks and hashes alone', () => {
    const link = document.createElement('a');
    link.href = '/docs';
    document.body.appendChild(link);

    const click = new MouseEvent('click', { bubbles: true, cancelable: true, button: 0 });
    Object.defineProperty(click, 'target', { value: link });
    expect(handlePublicSpaClick(click)).toBe(true);
    expect(click.defaultPrevented).toBe(true);

    const modified = new MouseEvent('click', { bubbles: true, cancelable: true, button: 0, ctrlKey: true });
    Object.defineProperty(modified, 'target', { value: link });
    expect(handlePublicSpaClick(modified)).toBe(false);
    expect(modified.defaultPrevented).toBe(false);

    const hashLink = document.createElement('a');
    hashLink.setAttribute('href', '#/login');
    document.body.appendChild(hashLink);
    const hashClick = new MouseEvent('click', { bubbles: true, cancelable: true, button: 0 });
    Object.defineProperty(hashClick, 'target', { value: hashLink });
    expect(handlePublicSpaClick(hashClick)).toBe(false);

    const loginLink = document.createElement('a');
    loginLink.href = '/login';
    document.body.appendChild(loginLink);
    const loginClick = new MouseEvent('click', { bubbles: true, cancelable: true, button: 0 });
    Object.defineProperty(loginClick, 'target', { value: loginLink });
    expect(handlePublicSpaClick(loginClick)).toBe(true);
    expect(loginClick.defaultPrevented).toBe(true);
    expect(window.location.pathname).toBe('/login');

    const homeLink = document.createElement('a');
    homeLink.href = '/';
    document.body.appendChild(homeLink);
    const homeClick = new MouseEvent('click', { bubbles: true, cancelable: true, button: 0 });
    Object.defineProperty(homeClick, 'target', { value: homeLink });
    expect(handlePublicSpaClick(homeClick)).toBe(true);
    expect(homeClick.defaultPrevented).toBe(true);
    expect(window.location.pathname).toBe('/');

    const apiLink = document.createElement('a');
    apiLink.href = '/api/docs.md';
    document.body.appendChild(apiLink);
    const apiClick = new MouseEvent('click', { bubbles: true, cancelable: true, button: 0 });
    Object.defineProperty(apiClick, 'target', { value: apiLink });
    expect(handlePublicSpaClick(apiClick)).toBe(false);

    link.remove();
    hashLink.remove();
    loginLink.remove();
    homeLink.remove();
    apiLink.remove();
  });

  it('T02-M2: never writes anon: slots while logged out, clears stale anon: slots on login, and binds absorbed search terms to exact replace/push entry keys', () => {
    vi.spyOn(window, 'scrollTo').mockImplementation(() => {});

    // 1. 未登录态规范化旧 Hash 搜索链接：严禁写 anon: 槽，仅剥离明文保留 has_q=1
    setSearchPrivacyUserId(null);
    navigatePublic('/#/users?search=anon-secret');
    expect(window.location.pathname).toBe('/admin/users');
    expect(window.location.search).toBe('?has_q=1');
    expect(window.location.href).not.toContain('anon-secret');
    expect(Object.keys(sessionStorage).some((k) => k.includes(':anon:'))).toBe(false);

    // 2. 登录确认有效账号时，自动清理任何历史残留的 anon: 槽
    sessionStorage.setItem('jovemail.q7.search:anon:legacy-slot:/admin/users:search', 'stale-anon');
    setSearchPrivacyUserId(88);
    expect(Object.keys(sessionStorage).some((k) => k.includes(':anon:'))).toBe(false);

    // 3. 已登录 push 模式：为新压栈历史项分配独立 entryKey 并写入对应槽位，避免错槽与孤儿键
    window.history.replaceState({ jovemailEntryKey: 'origin-entry' }, '', '/app/dashboard');
    navigatePublic('/#/users?search=pushed-secret');
    const pushedKey = readCurrentHistoryEntryKey();
    expect(pushedKey).toBeTruthy();
    expect(pushedKey).not.toBe('origin-entry');
    expect(window.location.pathname).toBe('/admin/users');
    expect(window.location.search).toBe('?has_q=1');
    expect(readPrivateSearchKeyword('/admin/users', 'search', pushedKey, 88)).toBe('pushed-secret');
    expect(readPrivateSearchKeyword('/admin/users', 'search', 'origin-entry', 88)).toBeNull();
    expect(Object.keys(sessionStorage)).toHaveLength(1);

    // 4. 已登录 replace 模式：保留当前 entryKey 并将搜索词绑定到该槽
    sessionStorage.clear();
    window.history.replaceState({ jovemailEntryKey: 'replace-entry' }, '', '/app/dashboard');
    navigatePublic('/#/users?search=replaced-secret', { replace: true });
    expect(readCurrentHistoryEntryKey()).toBe('replace-entry');
    expect(window.location.pathname).toBe('/admin/users');
    expect(window.location.search).toBe('?has_q=1');
    expect(readPrivateSearchKeyword('/admin/users', 'search', 'replace-entry', 88)).toBe('replaced-secret');

    // 5. 已在 /admin/users?has_q=1 时再次 push 新明文搜索旧 Hash：即便 next === current 也不短路，
    //    分配全新 entryKey 写入新搜索词并压栈，保留原历史项旧词且派发导航事件
    const dispatched: string[] = [];
    const onNav = (event: Event) => dispatched.push(event.type);
    window.addEventListener(PUBLIC_NAV_EVENT, onNav);
    const historyLengthBefore = window.history.length;
    try {
      expect(navigatePublic('/#/users?search=second-secret')).toBe(true);
      const secondKey = readCurrentHistoryEntryKey();
      expect(secondKey).toBeTruthy();
      expect(secondKey).not.toBe('replace-entry');
      expect(window.location.pathname).toBe('/admin/users');
      expect(window.location.search).toBe('?has_q=1');
      expect(window.history.length).toBeGreaterThanOrEqual(historyLengthBefore);
      expect(readPrivateSearchKeyword('/admin/users', 'search', secondKey, 88)).toBe('second-secret');
      expect(readPrivateSearchKeyword('/admin/users', 'search', 'replace-entry', 88)).toBe('replaced-secret');
      expect(dispatched).toEqual([PUBLIC_NAV_EVENT]);
    } finally {
      window.removeEventListener(PUBLIC_NAV_EVENT, onNav);
    }
  });
});
