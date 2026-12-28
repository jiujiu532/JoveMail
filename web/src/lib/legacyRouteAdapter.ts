import {
  isKnownStandardPathname,
  isValidSingleSegmentParam,
  LEGACY_ADMIN_TAB_ALIASES,
  LEGACY_CONSOLE_ALIASES,
  normalizePathname,
  PAGE_TO_STANDARD_PATH,
} from './routeCatalog';
import {
  absorbLegacySearchParams,
  HAS_SEARCH_MARKER_PARAM,
  HAS_SEARCH_MARKER_VALUE,
  hasPlaintextSearchParams,
  stripPrivateSearchParams,
} from './searchPrivacy';
import type { Page } from '../store';

/**
 * 登录回跳与支付回跳中必须剥离的敏感/临时参数。
 * 注意：非敏感的 Q7 标记 `has_q` 不在此剥离列表内，登录后必须保留以触发缺词警示与范围暂停。
 */
const SENSITIVE_REDIRECT_PARAMS = new Set<string>([
  'key',
  'api_key',
  'token',
  'code',
  'cdk',
  'secret',
  'password',
  'sign',
  'sign_type',
  'trade_no',
  'out_trade_no',
  'trade_status',
  'money',
  'pid',
  'name',
  'param',
  'oauth_error',
  'oauth_provider',
  'oauth_bound',
  'oauth_register',
  'redirect',
]);

/** 支付网关返回 `/#/billing` 或 `/app/billing` 时一律剥离的回跳附参，绝不作为支付成功凭据。 */
const PAYMENT_RETURN_PARAMS = new Set<string>([
  'pid',
  'trade_no',
  'out_trade_no',
  'type',
  'name',
  'money',
  'trade_status',
  'param',
  'sign',
  'sign_type',
  'status',
  'code',
  'token',
  'key',
]);

const KNOWN_PAGE_SET = new Set<string>(Object.keys(PAGE_TO_STANDARD_PATH));

const PUBLIC_HASH_ALIASES: Record<string, string> = {
  home: '/',
  plans: '/pricing',
  docs: '/docs',
  faq: '/faq',
  blog: '/blog',
  stats: '/stats',
  terms: '/terms',
  privacy: '/privacy',
  login: '/login',
  register: '/register',
};

export type LegacyShareResolution =
  | { kind: 'none' }
  | { kind: 'valid'; token: string; canonicalHref: string; needsNormalize: boolean }
  | { kind: 'invalid'; reason: 'conflicting-tokens' | 'malformed-token' };

export type LegacyRouteResolution =
  | { kind: 'noop' }
  | {
      kind: 'normalize';
      href: string;
      unknownLegacyHash?: boolean;
      preservedEntryKey?: string;
    }
  | { kind: 'invalid-share'; reason: 'conflicting-tokens' | 'malformed-token' }
  | { kind: 'invalid-public'; pathname: string };

export type LegacyConsoleTarget = {
  page: Page;
  path: string;
  params: URLSearchParams;
  unknown: boolean;
};

/**
 * 判断当前地址（含 query 或旧 hash query）是否携带待吸收的明文自由搜索词。
 * 冷加载时用于在 `/api/auth/me` 尚未返回前延后吸收，避免错写入 `anon:` 槽。
 */
export function locationHasPlaintextSearch(
  location: Pick<Location, 'search' | 'hash'>
): boolean {
  if (location.search && hasPlaintextSearchParams(new URLSearchParams(location.search))) {
    return true;
  }
  const hash = location.hash || '';
  const qIdx = hash.indexOf('?');
  if (qIdx >= 0 && hasPlaintextSearchParams(new URLSearchParams(hash.slice(qIdx + 1)))) {
    return true;
  }
  return false;
}

/**
 * 一次性解析旧控制台 Hash（含 34 个 Page ID、7 个固定别名、8 个区分大小写 admin?tab=）。
 * 仅解码一次，严格按清单匹配；不吞普通公开目录锚点。
 */
export function resolveLegacyConsoleHash(
  rawHash: string,
  options: { allowSlashlessKnown?: boolean } = {}
): LegacyConsoleTarget | null {
  const hash = rawHash.startsWith('#') ? rawHash.slice(1) : rawHash;
  const hasLeadingSlash = hash.startsWith('/');
  if (!hasLeadingSlash && !options.allowSlashlessKnown) return null;

  const trimmed = hasLeadingSlash ? hash.slice(1) : hash;
  const queryIndex = trimmed.indexOf('?');
  const rawPath = (queryIndex >= 0 ? trimmed.slice(0, queryIndex) : trimmed).trim();
  const rawSearch = queryIndex >= 0 ? trimmed.slice(queryIndex + 1) : '';

  let decoded: string;
  try {
    decoded = decodeURIComponent(rawPath);
  } catch {
    return hasLeadingSlash && rawPath.length > 0
      ? { page: 'dashboard', path: '/app/dashboard', params: new URLSearchParams(), unknown: true }
      : null;
  }

  // 空 Hash 或 `#/` 不制造控制台目标
  if (!decoded) return null;

  const normalizedKey = decoded.replace(/\/+$/, '');
  const params = new URLSearchParams(rawSearch);

  // 1. 先处理 `#/admin?tab=...`（区分大小写 8 项，未知 tab 兜底 A01 并剥离 tab）
  if (normalizedKey === 'admin') {
    const legacyTab = params.get('tab');
    params.delete('tab');
    if (legacyTab && Object.prototype.hasOwnProperty.call(LEGACY_ADMIN_TAB_ALIASES, legacyTab)) {
      const target = LEGACY_ADMIN_TAB_ALIASES[legacyTab];
      return { page: target.page, path: target.path, params, unknown: false };
    }
    return { page: 'admin-overview', path: '/admin/overview', params, unknown: false };
  }

  // 2. 再匹配 34 个既有 Page ID
  if (KNOWN_PAGE_SET.has(normalizedKey)) {
    const page = normalizedKey as Page;
    return { page, path: PAGE_TO_STANDARD_PATH[page], params, unknown: false };
  }

  // 3. 再匹配 7 个固定旧别名
  if (Object.prototype.hasOwnProperty.call(LEGACY_CONSOLE_ALIASES, normalizedKey)) {
    const alias = LEGACY_CONSOLE_ALIASES[normalizedKey];
    return { page: alias.page, path: alias.path, params, unknown: false };
  }

  // 4. 无斜线片段（如 #home-main、#how）未命中清单时视为页面锚点，不交给控制台
  if (!hasLeadingSlash) return null;

  return { page: 'dashboard', path: '/app/dashboard', params: new URLSearchParams(), unknown: true };
}

/**
 * 解析并校验 `/share/<token>` 单段：
 * - 允许单尾斜杠 `/share/tok/`（标记需规范化）
 * - 严格拒绝多斜杠 `/share///tok`、双尾斜杠 `/share/tok//`、多段 `/share/a/b`、空段 `/share/`
 */
function parseStrictShareSegment(
  rawPath: string
): { token: string; hadTrailingSlash: boolean } | null {
  if (!rawPath.startsWith('/share/')) return null;
  const afterPrefix = rawPath.slice('/share/'.length);
  if (!afterPrefix || afterPrefix.startsWith('/')) return null;
  const hadTrailingSlash = afterPrefix.endsWith('/');
  const tokenRaw = hadTrailingSlash ? afterPrefix.slice(0, -1) : afterPrefix;
  if (!tokenRaw || tokenRaw.includes('/') || !isValidSingleSegmentParam(tokenRaw)) {
    return null;
  }
  return { token: decodeURIComponent(tokenRaw), hadTrailingSlash };
}

/**
 * 解析并校验分享地址（最高优先级）。
 * 兼容 `/share/:token`、`/share/:token/`、`/share/:token#key=...`、`/share/:token?key=...`、`/#/share/:token?key=...`。
 * 拒绝冲突双 token（如 `/share/a#/share/b`）、多斜杠（`/share///tok`）以及畸形多段（`/share/a/b`）。
 */
export function resolveShareLocation(
  location: Pick<Location, 'pathname' | 'search' | 'hash'>
): LegacyShareResolution {
  const pathname = location.pathname || '/';
  const search = location.search || '';
  const hash = location.hash || '';

  const pathStartsShare = pathname === '/share' || pathname.startsWith('/share/');
  const hashPathPart = hash.startsWith('#/') ? hash.slice(1).split('?')[0] : '';
  const hashStartsShare = hashPathPart === '/share' || hashPathPart.startsWith('/share/');

  if (!pathStartsShare && !hashStartsShare) {
    return { kind: 'none' };
  }

  let pathToken: string | null = null;
  let pathTrailingSlash = false;
  if (pathStartsShare) {
    const parsed = parseStrictShareSegment(pathname);
    if (!parsed) {
      return { kind: 'invalid', reason: 'malformed-token' };
    }
    pathToken = parsed.token;
    pathTrailingSlash = parsed.hadTrailingSlash;
  }

  let hashToken: string | null = null;
  let hashKey = '';
  if (hashStartsShare) {
    const parsed = parseStrictShareSegment(hashPathPart);
    if (!parsed) {
      return { kind: 'invalid', reason: 'malformed-token' };
    }
    hashToken = parsed.token;
    const queryIdx = hash.indexOf('?');
    if (queryIdx >= 0) {
      hashKey = new URLSearchParams(hash.slice(queryIdx + 1)).get('key') || '';
    }
  }

  // 两个 token 同时存在且不一致 → 明确拒绝，严禁交叉拼接凭据
  if (pathToken && hashToken && pathToken !== hashToken) {
    return { kind: 'invalid', reason: 'conflicting-tokens' };
  }

  const token = pathToken || hashToken;
  if (!token) {
    return { kind: 'invalid', reason: 'malformed-token' };
  }

  const encodedToken = encodeURIComponent(token);
  const canonicalPath = `/share/${encodedToken}`;

  if (hashStartsShare) {
    const searchParams = new URLSearchParams(search);
    const searchKey = searchParams.get('key') || '';
    const effectiveKey = hashKey || searchKey;
    const nextHash = effectiveKey ? `#key=${encodeURIComponent(effectiveKey)}` : '';
    return {
      kind: 'valid',
      token,
      canonicalHref: `${canonicalPath}${nextHash}`,
      needsNormalize: true,
    };
  }

  if (pathTrailingSlash) {
    return {
      kind: 'valid',
      token,
      canonicalHref: `${canonicalPath}${search}${hash}`,
      needsNormalize: true,
    };
  }

  return {
    kind: 'valid',
    token,
    canonicalHref: `${pathname}${search}${hash}`,
    needsNormalize: false,
  };
}

/**
 * 校验并净化登录回跳目标（支持全部主表与对象子页，拒绝站外、协议相对、嵌套及未知路径）。
 * 剥离自由搜索词原文、提取码、密钥与支付附参；保留非敏感 `has_q=1` 标记以触发登录后缺词警示与范围暂停。
 */
export function sanitizeLoginRedirect(raw: string | null | undefined): string | null {
  if (!raw) return null;
  const trimmed = raw.trim();
  if (!trimmed || trimmed.length > 1024) return null;

  // 拒绝控制字符、反斜杠、协议相对 URL 与绝对外部 URL
  // eslint-disable-next-line no-control-regex
  if (/[\u0000-\u001f\u007f\\]/.test(trimmed)) return null;
  if (trimmed.startsWith('//') || /^[a-zA-Z][a-zA-Z\d+\-.]*:/.test(trimmed)) return null;

  // 兼容传入旧控制台 Hash（如 `#/pricing` 或 `/#/billing`）
  if (trimmed.startsWith('#/') || trimmed.startsWith('/#/')) {
    const hashValue = trimmed.startsWith('/#/') ? trimmed.slice(1) : trimmed;
    const legacy = resolveLegacyConsoleHash(hashValue);
    if (!legacy || legacy.unknown) return null;
    return finalizeSafeRedirect(legacy.path, legacy.params);
  }

  if (!trimmed.startsWith('/')) return null;

  let parsed: URL;
  try {
    parsed = new URL(trimmed, 'https://jovemail.invalid');
  } catch {
    return null;
  }
  if (parsed.origin !== 'https://jovemail.invalid') return null;

  const pathname = normalizePathname(parsed.pathname);

  // 禁止嵌套回跳登录/注册/安装/分享或 API 路径
  if (
    pathname === '/login' ||
    pathname === '/register' ||
    pathname === '/install' ||
    pathname === '/share' ||
    pathname.startsWith('/share/') ||
    pathname.startsWith('/api/')
  ) {
    return null;
  }

  // 仅接受已注册的受保护标准路径（工作台主表、管理主表、对象子页及 /app /admin 跳转器）
  if (
    !(
      pathname === '/app' ||
      pathname.startsWith('/app/') ||
      pathname === '/admin' ||
      pathname.startsWith('/admin/')
    )
  ) {
    return null;
  }
  if (!isKnownStandardPathname(pathname)) return null;

  return finalizeSafeRedirect(pathname, new URLSearchParams(parsed.search));
}

function finalizeSafeRedirect(pathname: string, params: URLSearchParams): string {
  const { hadKeyword } = stripPrivateSearchParams(params);
  for (const forbidden of SENSITIVE_REDIRECT_PARAMS) {
    params.delete(forbidden);
  }
  if (pathname === '/app/billing') {
    for (const paymentParam of PAYMENT_RETURN_PARAMS) {
      params.delete(paymentParam);
    }
  }
  // 原本携带明文搜索词（已被剥离）或已带 has_q=1 时，显式保留非敏感标记 has_q=1
  if (hadKeyword) {
    params.set(HAS_SEARCH_MARKER_PARAM, HAS_SEARCH_MARKER_VALUE);
  } else if (params.has(HAS_SEARCH_MARKER_PARAM)) {
    if (params.get(HAS_SEARCH_MARKER_PARAM) === HAS_SEARCH_MARKER_VALUE) {
      params.set(HAS_SEARCH_MARKER_PARAM, HAS_SEARCH_MARKER_VALUE);
    } else {
      params.delete(HAS_SEARCH_MARKER_PARAM);
    }
  }
  const query = params.toString();
  return query ? `${pathname}?${query}` : pathname;
}

/**
 * 一次性单向解析浏览器当前地址：
 * - 分享优先
 * - `/home`、根级公开 Hash 别名（含所有 `#/blog/*` 交由公开 404 处理）、`/#/share/:token`、`/login#/...`、`/register#/...`
 * - 根 `/` 下旧控制台 Hash（含 34 ID、7 别名、8 admin?tab=、支付返回 `/#/billing?...`、无斜线已知片段 `/#orders`）
 * - 标准路径 `/app/billing` 的支付附参剥离与明文搜索词吸收
 * - 运行时动态 `hashchange` 触发的遗留 Hash（如 `api.ts:956` 写入 `#/pricing`）
 * - 冷加载时若 pathname 已是已知标准路径且携带无关冲突 Hash，保持标准路径优先（target-routes.md §5.3）。
 */
export function resolveLegacyLocation(
  location: Pick<Location, 'pathname' | 'search' | 'hash'>,
  options: { runtimeHashChange?: boolean; absorbSearchToStorage?: boolean } = {}
): LegacyRouteResolution {
  const pathname = normalizePathname(location.pathname || '/');
  const rawSearch = location.search || '';
  const rawHash = location.hash || '';

  // 1. 分享最高优先级校验与规范化
  const share = resolveShareLocation(location);
  if (share.kind === 'invalid') {
    return { kind: 'invalid-share', reason: share.reason };
  }
  if (share.kind === 'valid') {
    return share.needsNormalize ? { kind: 'normalize', href: share.canonicalHref } : { kind: 'noop' };
  }

  // 2. 旧 `/home` 原位规范化到 `/`
  if (pathname === '/home') {
    const nextSearch = rawSearch;
    const nextHash = rawHash && !rawHash.startsWith('#/') ? rawHash : '';
    return { kind: 'normalize', href: `/${nextSearch}${nextHash}` };
  }

  // 3. 登录 / 注册页携带旧控制台目标（如 `/login#/pricing`、`/login#/billing`、`/register#/pricing`）
  if (pathname === '/login' || pathname === '/register') {
    if (rawHash.startsWith('#/')) {
      const legacy = resolveLegacyConsoleHash(rawHash);
      const nextParams = new URLSearchParams(rawSearch);
      // 保留失败提示参数，拒绝把公开页（如 `/login#/faq`）当成登录后目标
      if (legacy && !legacy.unknown) {
        const sanitized = finalizeSafeRedirect(legacy.path, legacy.params);
        nextParams.set('redirect', sanitized);
      }
      const query = nextParams.toString();
      return { kind: 'normalize', href: `${pathname}${query ? `?${query}` : ''}` };
    }
    return { kind: 'noop' };
  }

  // 4. 运行时动态 hashchange（例如 `web/src/api.ts:956` 在任意页面直接写 `window.location.hash = '#/pricing'`）
  if (options.runtimeHashChange && rawHash.startsWith('#/')) {
    const resolved = normalizeLegacyHashTarget(rawHash, new URLSearchParams(), options.absorbSearchToStorage);
    if (resolved) return resolved;
  }

  // 5. 冷加载：已知标准非根路径优先，不被无关 Hash 覆盖（§5.3）
  if (pathname !== '/') {
    if (rawSearch) {
      const params = new URLSearchParams(rawSearch);
      let mutated = false;
      let preservedEntryKey: string | undefined;

      // M4：标准 `/app/billing` 同样剥离支付网关回跳附参
      if (pathname === '/app/billing') {
        for (const paymentParam of PAYMENT_RETURN_PARAMS) {
          if (params.has(paymentParam)) {
            params.delete(paymentParam);
            mutated = true;
          }
        }
      }

      const isConsolePath = pathname.startsWith('/app/') || pathname.startsWith('/admin/');
      if (isConsolePath) {
        if (options.absorbSearchToStorage) {
          const res = absorbLegacySearchParams(pathname, params);
          if (res.absorbed) {
            mutated = true;
            preservedEntryKey = res.entryKey;
          }
        } else {
          const { hadKeyword } = stripPrivateSearchParams(params);
          if (hadKeyword) {
            params.set(HAS_SEARCH_MARKER_PARAM, HAS_SEARCH_MARKER_VALUE);
            mutated = true;
          }
        }
      }

      if (mutated) {
        const nextQuery = params.toString();
        return {
          kind: 'normalize',
          href: `${pathname}${nextQuery ? `?${nextQuery}` : ''}${rawHash}`,
          preservedEntryKey,
        };
      }
    }
    return { kind: 'noop' };
  }

  // 6. 站点根 `/`：无 Hash、空 `#`、`#/` 或普通锚点（如 `#home-main`、`#how`）始终保留首页 `/`（Q5）
  if (!rawHash || rawHash === '#' || rawHash === '#/') {
    return { kind: 'noop' };
  }

  const rootSearchParams = new URLSearchParams(rawSearch);

  // 6a. 根级公开 Hash 别名（含全部 `#/blog/*`，避免多段/非法 blog 片段落入控制台）
  if (rawHash.startsWith('#/')) {
    const withoutPrefix = rawHash.slice(2);
    const qIdx = withoutPrefix.indexOf('?');
    const hashPathRaw = (qIdx >= 0 ? withoutPrefix.slice(0, qIdx) : withoutPrefix).replace(/\/+$/, '');
    const hashQueryRaw = qIdx >= 0 ? withoutPrefix.slice(qIdx + 1) : '';

    if (hashPathRaw === 'blog' || hashPathRaw.startsWith('blog/')) {
      if (hashPathRaw === 'blog') {
        return { kind: 'normalize', href: '/blog' };
      }
      const rest = hashPathRaw.slice('blog/'.length);
      if (rest && !rest.includes('/') && isValidSingleSegmentParam(rest)) {
        return {
          kind: 'normalize',
          href: `/blog/${encodeURIComponent(decodeURIComponent(rest))}`,
        };
      }
      // 非法或多段 `#/blog/..`、`#/blog/.`、`#/blog/%2e%2e`、`#/blog/a/b` 直接返回 invalid-public，
      // 严禁交给 new URL 折叠成 `/` 或 `/blog/`，由 __root.tsx 原地渲染公开 404 且不落控制台。
      return { kind: 'invalid-public', pathname: `/blog/${rest}` };
    }

    if (Object.prototype.hasOwnProperty.call(PUBLIC_HASH_ALIASES, hashPathRaw)) {
      const targetPath = PUBLIC_HASH_ALIASES[hashPathRaw];
      const merged = mergeParams(rootSearchParams, new URLSearchParams(hashQueryRaw));
      if (targetPath === '/login' || targetPath === '/register') {
        const redirectRaw = merged.get('redirect');
        if (redirectRaw !== null) {
          const safe = sanitizeLoginRedirect(redirectRaw);
          if (safe) merged.set('redirect', safe);
          else merged.delete('redirect');
        }
      }
      const query = merged.toString();
      return { kind: 'normalize', href: `${targetPath}${query ? `?${query}` : ''}` };
    }
  }

  // 6b. 根级旧控制台 Hash（支持 `#/...` 以及无斜线已知控制台片段如 `/#orders`）
  const consoleResolved = normalizeLegacyHashTarget(
    rawHash,
    rootSearchParams,
    options.absorbSearchToStorage,
    true
  );
  if (consoleResolved) return consoleResolved;

  // 普通首页锚点（如 `/#home-main`、`/#how`）原样保留
  return { kind: 'noop' };
}

function normalizeLegacyHashTarget(
  rawHash: string,
  baseSearchParams: URLSearchParams,
  absorbSearchToStorage?: boolean,
  allowSlashlessKnown = false
): LegacyRouteResolution | null {
  const legacy = resolveLegacyConsoleHash(rawHash, { allowSlashlessKnown });
  if (!legacy) return null;

  if (legacy.unknown) {
    return {
      kind: 'normalize',
      href: '/app/dashboard',
      unknownLegacyHash: true,
    };
  }

  const merged = mergeParams(baseSearchParams, legacy.params);

  // 支付返回 `/#/billing?...` 剥离所有网关回跳附参，绝不作为成功凭据
  if (legacy.path === '/app/billing') {
    for (const paymentParam of PAYMENT_RETURN_PARAMS) {
      merged.delete(paymentParam);
    }
  }

  // Q7：旧路由里的自由搜索词仅在已确认登录态时写入本标签页私密槽；未确认/未登录仅剥离明文并保留 has_q=1
  let preservedEntryKey: string | undefined;
  if (absorbSearchToStorage) {
    const res = absorbLegacySearchParams(legacy.path, merged);
    preservedEntryKey = res.entryKey;
  } else {
    const { hadKeyword } = stripPrivateSearchParams(merged);
    if (hadKeyword) {
      merged.set(HAS_SEARCH_MARKER_PARAM, HAS_SEARCH_MARKER_VALUE);
    }
  }

  const query = merged.toString();
  return {
    kind: 'normalize',
    href: `${legacy.path}${query ? `?${query}` : ''}`,
    preservedEntryKey,
  };
}

function mergeParams(base: URLSearchParams, extra: URLSearchParams): URLSearchParams {
  const merged = new URLSearchParams(base.toString());
  extra.forEach((value, key) => {
    merged.set(key, value);
  });
  return merged;
}

/** 构造带有合法净化回跳参数的登录路径。 */
export function buildLoginRedirectHref(targetHref: string, mode: 'login' | 'register' = 'login'): string {
  const base = mode === 'register' ? '/register' : '/login';
  const safe = sanitizeLoginRedirect(targetHref);
  if (!safe) return base;
  return `${base}?redirect=${encodeURIComponent(safe)}`;
}

/** 构造带有合法净化回跳参数的安装路径（未安装时从受保护路径跳转 `/install` 保留目标）。 */
export function buildInstallRedirectHref(targetHref: string): string {
  const safe = sanitizeLoginRedirect(targetHref);
  if (!safe) return '/install';
  return `/install?redirect=${encodeURIComponent(safe)}`;
}
