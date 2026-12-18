export type PublicNavId = 'home' | 'pricing' | 'docs' | 'faq' | 'blog' | 'stats';

export const PUBLIC_NAV_ITEMS: Array<{ id: PublicNavId; href: string }> = [
  { id: 'home', href: '/' },
  { id: 'pricing', href: '/pricing' },
  { id: 'docs', href: '/docs' },
  { id: 'faq', href: '/faq' },
  { id: 'blog', href: '/blog' },
  { id: 'stats', href: '/stats' }
];

/** pushState 不会触发 popstate，App 靠这个事件同步 pathname 路由。 */
export const PUBLIC_NAV_EVENT = 'jovemail:public-nav';

/** pushState 改 hash 也不会触发 hashchange；目录高亮靠这个事件同步。 */
export const PUBLIC_HASH_EVENT = 'jovemail:public-hash';

const PUBLIC_SPA_PATHS = new Set([
  '/',
  '/home',
  '/pricing',
  '/docs',
  '/faq',
  '/blog',
  '/stats',
  '/terms',
  '/privacy',
  '/login',
  '/register'
]);

export function isPublicSpaPath(path: string): boolean {
  const normalized = path.replace(/\/+$/, '') || '/';
  if (PUBLIC_SPA_PATHS.has(normalized)) return true;
  return /^\/blog\/[^/]+$/.test(normalized);
}

export function sharedTokenFromLocation(routeKey: string) {
  if (typeof window === 'undefined') return '';
  const [pathAndSearch, hash = ''] = routeKey.split('#');
  const pathOnly = pathAndSearch.split('?')[0];
  const hashMatch = (`#${hash}`).match(/^#\/share\/([^?]+)/);
  const pathMatch = pathOnly.match(/^\/share\/([^/?]+)/);
  const raw = hashMatch?.[1] || pathMatch?.[1] || '';
  if (!raw) return '';
  try {
    return decodeURIComponent(raw);
  } catch {
    return raw;
  }
}

export function authRouteFromLocation(routeKey: string): 'login' | 'register' | null {
  if (typeof window === 'undefined') return null;
  const [pathAndSearch, hash = ''] = routeKey.split('#');
  const pathOnly = pathAndSearch.split('?')[0].replace(/\/+$/, '') || '/';
  const hashPath = (`#${hash}`).split('?')[0];
  if (pathOnly === '/login') return 'login';
  if (pathOnly === '/register') return 'register';
  if (hashPath === '#/login') return 'login';
  if (hashPath === '#/register') return 'register';
  return null;
}

export function legalRouteFromLocation(routeKey: string): 'terms' | 'privacy' | null {
  if (typeof window === 'undefined') return null;
  const [pathAndSearch, hash = ''] = routeKey.split('#');
  const pathOnly = pathAndSearch.split('?')[0].replace(/\/+$/, '') || '/';
  const hashPath = (`#${hash}`).split('?')[0];
  if (pathOnly === '/terms' || hashPath === '#/terms') return 'terms';
  if (pathOnly === '/privacy' || hashPath === '#/privacy') return 'privacy';
  return null;
}

export type PublicRoute = {
  kind: 'home' | 'pricing' | 'docs' | 'faq' | 'blog' | 'blog-article' | 'stats';
  slug?: string;
};

export function publicRouteFromLocation(routeKey: string): PublicRoute | null {
  if (typeof window === 'undefined') return null;
  const [pathAndSearch, hash = ''] = routeKey.split('#');
  const pathOnly = pathAndSearch.split('?')[0].replace(/\/+$/, '') || '/';
  const hashPath = (`#${hash}`).split('?')[0].replace(/\/+$/, '') || '#';
  // hash 别名只在站点根生效，避免 /login#/faq 盖过登录页。
  const hashAlias = pathOnly === '/';

  if (pathOnly === '/home' || (hashAlias && hashPath === '#/home')) return { kind: 'home' };
  if (pathOnly === '/pricing' || (hashAlias && hashPath === '#/plans')) return { kind: 'pricing' };
  if (pathOnly === '/docs' || (hashAlias && hashPath === '#/docs')) return { kind: 'docs' };
  if (pathOnly === '/faq' || (hashAlias && hashPath === '#/faq')) return { kind: 'faq' };
  if (pathOnly === '/stats' || (hashAlias && hashPath === '#/stats')) return { kind: 'stats' };

  const pathBlog = pathOnly.match(/^\/blog\/([^/]+)$/);
  const hashBlog = hashAlias ? hashPath.match(/^#\/blog\/([^/]+)$/) : null;
  const rawSlug = pathBlog?.[1] || hashBlog?.[1];
  if (rawSlug) {
    try {
      return { kind: 'blog-article', slug: decodeURIComponent(rawSlug) };
    } catch {
      return { kind: 'blog-article', slug: rawSlug };
    }
  }

  if (pathOnly === '/blog' || (hashAlias && hashPath === '#/blog')) return { kind: 'blog' };
  return null;
}

// 与 App 共用路由判定，公开目录锚点和旧分享地址不交给控制台纠正。
export function isPublicLocation({ pathname, search, hash }: Pick<Location, 'pathname' | 'search' | 'hash'>) {
  const route = pathname + search + hash;
  return Boolean(sharedTokenFromLocation(route) || legalRouteFromLocation(route) || publicRouteFromLocation(route)) ||
    hash === '#home-main' || hash === '#auth-panel';
}

export function requestPageChange(target: string) {
  return window.dispatchEvent(new CustomEvent('jovemail:before-page-change', { cancelable: true, detail: target }));
}

function currentLocationKey() {
  return `${window.location.pathname}${window.location.search}${window.location.hash}`;
}

export function hashTargetId(hash: string): string {
  const raw = hash.replace(/^#/, '');
  // `#/pricing` 这类是应用路由，不是 FAQ/文档目录 id。
  if (!raw || raw.startsWith('/')) return '';
  try {
    return decodeURIComponent(raw);
  } catch {
    return raw;
  }
}

function scrollToHash(hash: string) {
  const id = hashTargetId(hash);
  if (!id) {
    window.scrollTo(0, 0);
    return;
  }
  document.getElementById(id)?.scrollIntoView();
}

function notifyHash() {
  window.dispatchEvent(new Event(PUBLIC_HASH_EVENT));
}

export function navigatePublic(href: string, options?: { sessionEnded: boolean }) {
  const url = new URL(href, window.location.origin);
  const next = `${url.pathname}${url.search}${url.hash}`;
  const current = currentLocationKey();
  const prevHash = window.location.hash;
  const samePath = url.pathname === window.location.pathname && url.search === window.location.search;
  const crossesAppHash = prevHash.startsWith('#/') || url.hash.startsWith('#/');

  if (next === current) {
    if (url.hash) {
      scrollToHash(url.hash);
      notifyHash();
    } else {
      window.scrollTo(0, 0);
    }
    return true;
  }

  if (!options?.sessionEnded && !requestPageChange(next)) return false;
  // 新记录不能复用前一项的位置，否则取消后退时无法恢复原草稿页。
  window.history.pushState({ ...window.history.state, jovemailPosition: undefined }, '', next);

  if (samePath && !crossesAppHash) {
    scrollToHash(url.hash);
    notifyHash();
    return true;
  }

  window.dispatchEvent(new Event(PUBLIC_NAV_EVENT));
  if (url.hash && !url.hash.startsWith('#/')) {
    window.setTimeout(() => {
      scrollToHash(url.hash);
      notifyHash();
    }, 0);
  } else {
    window.scrollTo(0, 0);
  }
  return true;
}

export function handlePublicSpaClick(event: MouseEvent): boolean {
  if (event.defaultPrevented || event.button !== 0) return false;
  if (event.metaKey || event.ctrlKey || event.shiftKey || event.altKey) return false;
  const target = event.target;
  if (!(target instanceof Element)) return false;
  const anchor = target.closest('a');
  if (!(anchor instanceof HTMLAnchorElement)) return false;
  if (anchor.target && anchor.target !== '_self') return false;
  if (anchor.hasAttribute('download')) return false;
  const rawHref = anchor.getAttribute('href');
  if (!rawHref || rawHref.startsWith('#') || rawHref.startsWith('mailto:') || rawHref.startsWith('tel:')) {
    return false;
  }
  if (anchor.origin !== window.location.origin) return false;
  if (!isPublicSpaPath(anchor.pathname)) return false;
  event.preventDefault();
  navigatePublic(`${anchor.pathname}${anchor.search}${anchor.hash}`);
  return true;
}

export function bindPublicSpaClicks() {
  const onClick = (event: MouseEvent) => {
    handlePublicSpaClick(event);
  };
  document.addEventListener('click', onClick);
  return () => document.removeEventListener('click', onClick);
}
