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

describe('public nav', () => {
  afterEach(() => {
    window.history.replaceState(null, '', '/');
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
});
