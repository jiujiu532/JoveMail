import {
  locationHasPlaintextSearch,
  resolveLegacyLocation,
  resolveShareLocation,
} from './legacyRouteAdapter';
import {
  isKnownStandardPathname,
  isValidSingleSegmentParam,
  normalizePathname,
} from './routeCatalog';
import { navigateViaRouter } from './routerBridge';
import {
  createHistoryEntryKey,
  getSearchPrivacyUserId,
  hasSearchMarker,
  nextPushedHistoryState,
  savePrivateSearchKeyword,
  stripPrivateSearchParams,
} from './searchPrivacy';

export type PublicNavId = 'home' | 'pricing' | 'docs' | 'faq' | 'blog' | 'stats';

export const PUBLIC_NAV_ITEMS: Array<{ id: PublicNavId; href: string }> = [
  { id: 'home', href: '/' },
  { id: 'pricing', href: '/pricing' },
  { id: 'docs', href: '/docs' },
  { id: 'faq', href: '/faq' },
  { id: 'blog', href: '/blog' },
  { id: 'stats', href: '/stats' }
];

/** 兼容事件：通知订阅方（如测试或旧监听器）pathname 已切换。 */
export const PUBLIC_NAV_EVENT = 'jovemail:public-nav';

/** pushState 改 hash 不会触发 hashchange；目录高亮靠这个事件同步。 */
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
  '/register',
  '/install'
]);

export function isPublicSpaPath(path: string): boolean {
  const normalized = normalizePathname(path);
  if (PUBLIC_SPA_PATHS.has(normalized)) return true;
  const blogMatch = normalized.match(/^\/blog\/([^/]+)$/);
  return Boolean(blogMatch && isValidSingleSegmentParam(blogMatch[1]));
}

export function sharedTokenFromLocation(routeKey: string) {
  if (typeof window === 'undefined') return '';
  const url = new URL(routeKey, window.location.origin);
  const resolved = resolveShareLocation({
    pathname: url.pathname,
    search: url.search,
    hash: url.hash
  });
  return resolved.kind === 'valid' ? resolved.token : '';
}

export function authRouteFromLocation(routeKey: string): 'login' | 'register' | null {
  if (typeof window === 'undefined') return null;
  const [pathAndSearch, hash = ''] = routeKey.split('#');
  const pathOnly = normalizePathname(pathAndSearch.split('?')[0]);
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
  const pathOnly = normalizePathname(pathAndSearch.split('?')[0]);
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
  const pathOnly = normalizePathname(pathAndSearch.split('?')[0]);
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
  if (rawSlug && isValidSingleSegmentParam(rawSlug)) {
    try {
      return { kind: 'blog-article', slug: decodeURIComponent(rawSlug) };
    } catch {
      return { kind: 'blog-article', slug: rawSlug };
    }
  }

  if (pathOnly === '/blog' || (hashAlias && hashPath === '#/blog')) return { kind: 'blog' };
  return null;
}

// 与路由系统共用判定，公开目录锚点和分享地址不交给控制台纠正。
export function isPublicLocation({ pathname, search, hash }: Pick<Location, 'pathname' | 'search' | 'hash'>) {
  const route = pathname + search + hash;
  return (
    Boolean(sharedTokenFromLocation(route) || legalRouteFromLocation(route) || publicRouteFromLocation(route)) ||
    hash === '#home-main' ||
    hash === '#auth-panel'
  );
}

export function requestPageChange(target: string) {
  return window.dispatchEvent(new CustomEvent('jovemail:before-page-change', { cancelable: true, detail: target }));
}

function currentLocationKey() {
  return `${window.location.pathname}${window.location.search}${window.location.hash}`;
}

export function hashTargetId(hash: string): string {
  const raw = hash.replace(/^#/, '');
  // `#/pricing` 这类是旧应用路由，不是 FAQ/文档目录 id。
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

export function navigatePublic(href: string, options?: { sessionEnded?: boolean; replace?: boolean }) {
  const rawUrl = new URL(href, window.location.origin);
  // 若入参是旧 `/home` 或旧控制台 Hash（如 `/#/pricing`、`/login#/billing`），前置规范化到标准路径；
  // 先以无副作用模式计算规范目标，待草稿守卫放行后仅在已登录态按 replace/push 对应槽位吸收搜索词。
  let resolvedHref = `${rawUrl.pathname}${rawUrl.search}${rawUrl.hash}`;
  let normalizedLegacyHash = false;
  if (normalizePathname(rawUrl.pathname) === '/home') {
    const cleanHash = rawUrl.hash && !rawUrl.hash.startsWith('#/') ? rawUrl.hash : '';
    resolvedHref = `/${rawUrl.search}${cleanHash}`;
  } else if (rawUrl.hash.startsWith('#/')) {
    const legacy = resolveLegacyLocation(
      { pathname: rawUrl.pathname, search: rawUrl.search, hash: rawUrl.hash },
      { absorbSearchToStorage: false }
    );
    if (legacy.kind === 'normalize') {
      resolvedHref = legacy.href;
      normalizedLegacyHash = true;
    }
  }

  const url = new URL(resolvedHref, window.location.origin);
  const next = `${url.pathname}${url.search}${url.hash}`;
  const current = currentLocationKey();
  const prevHash = window.location.hash;
  const samePath = url.pathname === window.location.pathname && url.search === window.location.search;
  const crossesAppHash = prevHash.startsWith('#/') || url.hash.startsWith('#/');
  const canAbsorb = getSearchPrivacyUserId() !== null;
  // 已登录态 push 携带待吸收明文搜索词的旧 Hash 时，即便规范化后 URL 同为 `?has_q=1`，
  // 仍须分配新 entryKey 写入新搜索词并压栈，避免被 next === current 短路吞掉新词。
  const shouldPushNewSearchEntry =
    normalizedLegacyHash &&
    canAbsorb &&
    !options?.replace &&
    hasSearchMarker(url.searchParams) &&
    (url.pathname.startsWith('/app/') || url.pathname.startsWith('/admin/')) &&
    locationHasPlaintextSearch({ search: rawUrl.search, hash: rawUrl.hash });

  if (next === current && !shouldPushNewSearchEntry) {
    if (url.hash) {
      scrollToHash(url.hash);
      notifyHash();
    } else {
      window.scrollTo(0, 0);
    }
    return true;
  }

  if (!options?.sessionEnded && !requestPageChange(next)) return false;

  let preserveEntryKey: string | undefined;
  let pushedState: Record<string, unknown> | undefined;
  if (normalizedLegacyHash && canAbsorb) {
    if (options?.replace) {
      const legacy = resolveLegacyLocation(
        { pathname: rawUrl.pathname, search: rawUrl.search, hash: rawUrl.hash },
        { absorbSearchToStorage: true }
      );
      if (legacy.kind === 'normalize') {
        preserveEntryKey = legacy.preservedEntryKey;
      }
    } else if (shouldPushNewSearchEntry) {
      // push 新历史项时必须先分配独立 entryKey，将搜索词写入新槽再随 state 压栈，避免错槽与孤儿键
      const mergedRawParams = new URLSearchParams(rawUrl.search);
      const hashQIdx = rawUrl.hash.indexOf('?');
      if (hashQIdx >= 0) {
        new URLSearchParams(rawUrl.hash.slice(hashQIdx + 1)).forEach((value, key) => {
          mergedRawParams.set(key, value);
        });
      }
      const { stripped, hadKeyword } = stripPrivateSearchParams(mergedRawParams);
      if (hadKeyword) {
        const newEntryKey = createHistoryEntryKey();
        for (const item of stripped) {
          savePrivateSearchKeyword(url.pathname, item.name, item.value, newEntryKey);
        }
        pushedState = nextPushedHistoryState(undefined, newEntryKey).state;
      }
    }
  }

  navigateViaRouter(next, {
    replace: options?.replace,
    ignoreBlocker: true,
    preserveEntryKey,
    state: pushedState,
  });

  if (samePath && !crossesAppHash && !shouldPushNewSearchEntry) {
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
  const isRootLegacyHashLink = anchor.pathname === '/' && anchor.hash.startsWith('#/');
  if (!isPublicSpaPath(anchor.pathname) && !isKnownStandardPathname(anchor.pathname) && !isRootLegacyHashLink) {
    return false;
  }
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
