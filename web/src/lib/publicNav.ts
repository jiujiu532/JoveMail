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

export function navigatePublic(href: string) {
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
    return;
  }

  window.history.pushState(window.history.state, '', next);

  if (samePath && !crossesAppHash) {
    scrollToHash(url.hash);
    notifyHash();
    return;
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
