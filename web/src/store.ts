import { toast } from 'sonner';
import { create } from 'zustand';
import {
  defaultAdminPageId,
  isAdminConsolePage,
  type AdminPageId,
  type ConsoleMode
} from './features/admin/pageIds';
import { resolveLegacyConsoleHash } from './lib/legacyRouteAdapter';
import {
  authRouteFromLocation,
  isPublicLocation,
  PUBLIC_HASH_EVENT,
  PUBLIC_NAV_EVENT,
  requestPageChange
} from './lib/publicNav';
import {
  isAdminStandardPathname,
  isDeliveredWorkspaceMainPath,
  normalizePathname,
  pageToStandardPath,
  standardPathToPage,
} from './lib/routeCatalog';
import { getAppRouterBridge, navigateViaRouter } from './lib/routerBridge';
import { clearPrivateSearchSlotsForUser } from './lib/searchPrivacy';
import enUS from './locales/en-US';
import zhCN from './locales/zh-CN';

type BasePage =
  | 'dashboard'
  | 'inbox'
  | 'advanced-mailboxes'
  | 'batch-review'
  | 'share-links'
  | 'domain-management'
  | 'external-accounts'
  | 'feedback'
  | 'api-keys'
  | 'webhooks'
  | 'api-docs'
  | 'extractor-rules'
  | 'dns-providers'
  | 'pricing'
  | 'billing'
  | 'redeem'
  | 'users'
  | 'admin-oauth'
  | 'announcements';

export type Page = BasePage | AdminPageId;
export type ThemeMode = 'system' | 'light' | 'dark';
export type Language = 'zh-CN' | 'en-US';

export type MailNotification = {
  id: string;
  from_address: string;
  from_name?: string;
  subject: string;
  mailbox_email: string;
  created_at: string;
};

export type AwaySummary = {
  newMail?: number | null;
  newAnnouncements?: number | null;
};

const MAX_MAIL_NOTIFICATIONS = 20;

type AppState = {
  page: Page;
  lastWorkspacePage: Page;
  lastAdminPage: Page;
  lastWorkspacePath: string;
  lastAdminPath: string;
  email: string;
  apiKey: string;
  theme: ThemeMode;
  language: Language;
  sidebarCollapsed: boolean;
  mobileSidebarOpen: boolean;
  mailNotifications: MailNotification[];
  awayMailCount: number;
  awayAnnouncementCount: number;
  setPage: (page: Page) => void;
  navigatePath: (
    path: string,
    options?: { updateLastPath?: boolean; fallbackPage?: Page }
  ) => boolean;
  switchConsoleMode: (mode: ConsoleMode) => void;
  setEmail: (email: string) => void;
  setAPIKey: (key: string) => void;
  setTheme: (theme: ThemeMode) => void;
  setLanguage: (language: Language) => void;
  toggleSidebar: () => void;
  openMobileSidebar: () => void;
  closeMobileSidebar: () => void;
  toggleMobileSidebar: () => void;
  addMailNotification: (notification: MailNotification) => void;
  clearMailNotifications: () => void;
  incrementAwayCounts: (summary?: AwaySummary | null) => void;
  resetAwayCounts: () => void;
  applySidebarRoleDefault: (role: 'user' | 'admin') => void;
  resetAccountScopedState: () => void;
  logout: () => void;
};

const storageKey = (key: string) => `jovemail.${key}`;
const defaultPage: Page = 'dashboard';
const defaultWorkspacePath = '/app/dashboard';
const defaultAdminPath = '/admin/overview';
const defaultModePages = {
  lastWorkspacePage: defaultPage,
  lastAdminPage: defaultAdminPageId,
  lastWorkspacePath: defaultWorkspacePath,
  lastAdminPath: defaultAdminPath,
};

function isAdminDetailPathname(pathname: string): boolean {
  const normalized = normalizePathname(pathname);
  return (
    /^\/admin\/dns-providers\/[^/]+$/.test(normalized) ||
    /^\/admin\/dns-providers\/[^/]+\/zones\/[^/]+\/records$/.test(normalized)
  );
}

/**
 * 统一解析已记住的个人工作台主路径真源：
 * 优先读取 `lastWorkspacePath`，兼容仅写入旧 `lastWorkspacePage` 的调用方与测试。
 */
export function resolveRememberedWorkspaceTarget(
  state: Pick<AppState, 'lastWorkspacePage' | 'lastWorkspacePath'>
): string {
  const normalized = normalizePathname(state.lastWorkspacePath);
  if (normalized === defaultWorkspacePath && state.lastWorkspacePage !== defaultPage) {
    return pageToStandardPath(state.lastWorkspacePage);
  }
  return normalized;
}

/**
 * 统一解析已记住的管理后台主路径真源：
 * 优先读取 `lastAdminPath`，兼容仅写入旧 `lastAdminPage` 的调用方与测试。
 */
export function resolveRememberedAdminTarget(
  state: Pick<AppState, 'lastAdminPage' | 'lastAdminPath'>
): string {
  const normalized = normalizePathname(state.lastAdminPath);
  if (normalized === defaultAdminPath && state.lastAdminPage !== defaultAdminPageId) {
    return pageToStandardPath(state.lastAdminPage);
  }
  return normalized;
}

const readStorage = (key: string) => {
  try { return localStorage.getItem(storageKey(key)); }
  catch { return null; }
};
const writeStorage = (key: string, value: string) => {
  try { localStorage.setItem(storageKey(key), value); }
  catch { /* storage unavailable or full */ }
};
const removeStorage = (key: string) => {
  try { localStorage.removeItem(storageKey(key)); }
  catch { /* storage unavailable */ }
};

const clearStoredAPIKeys = () => {
  try {
    removeStorage('apiKey');
    const legacyPrefix = `${storageKey('apiKeys')}.`;
    for (let index = localStorage.length - 1; index >= 0; index -= 1) {
      const key = localStorage.key(index);
      if (key?.startsWith(legacyPrefix)) localStorage.removeItem(key);
    }
  } catch {
    // Best effort migration for older builds that cached API keys locally.
  }
};

/**
 * 解析旧控制台 Hash 片段（单向委托给 `legacyRouteAdapter`，保持单一事实源）。
 */
export function resolvePageFromHash(hash: string): { page: Page; unknown: boolean } {
  const resolved = resolveLegacyConsoleHash(hash, { allowSlashlessKnown: true });
  if (!resolved) {
    const trimmed = hash.replace(/^#\/?/, '').split('?')[0].trim();
    if (!trimmed) return { page: defaultPage, unknown: false };
    return { page: defaultPage, unknown: true };
  }
  return { page: resolved.page, unknown: resolved.unknown };
}

/**
 * 解析控制台位置（优先识别标准路径 `/app/*`、`/admin/*`，其次兼容旧 Hash）。
 * 公开路径与普通页面锚点返回 null，不交由控制台处理。
 */
export function consoleLocation(location: Pick<Location, 'pathname' | 'search' | 'hash'>): { page: Page; unknown: boolean } | null {
  const standardPage = standardPathToPage(location.pathname);
  if (standardPage) {
    return { page: standardPage, unknown: false };
  }
  if (isPublicLocation(location)) return null;
  const resolved = resolvePageFromHash(location.hash);
  // 登录地址可携带控制台目标。保留有效页和旧别名，登录页自身的片段则交给认证页。
  if (
    authRouteFromLocation(location.pathname + location.search + location.hash) &&
    (resolved.unknown || !location.hash.startsWith('#/'))
  ) {
    return null;
  }
  // 根 `/` 无 Hash 或空 Hash 属于官网首页，不再映射为控制台页面
  if ((location.pathname === '/' || !location.pathname) && (!location.hash || location.hash === '#' || location.hash === '#/')) {
    return null;
  }
  return resolved;
}

export const pageFromHash = (): Page => {
  if (typeof window === 'undefined') return defaultPage;
  return consoleLocation(window.location)?.page ?? defaultPage;
};

// 旧浏览器的 popstate 不提供方向。给控制台历史项补位置，以便取消后按原路返回。
type BrowserNavigation = EventTarget & { currentEntry?: { index: number } | null };
export const browserNavigation = () => (window as Window & { navigation?: BrowserNavigation }).navigation;

let historyPosition = 0;
let historyLength = 0;
export function trackHistoryPosition(event?: Event): number {
  const index = browserNavigation()?.currentEntry?.index;
  if (index !== undefined) return index;

  const { history } = window;
  const position = history.state?.jovemailPosition;
  // 表格的 pushState 复用旧 state，replaceState 则应沿用当前位置。
  const pushed = event?.type === 'jovemail:hash-search-change' && history.length > historyLength;
  historyLength = history.length;
  if (typeof position === 'number' && !pushed) {
    historyPosition = position;
  } else {
    history.replaceState({ ...history.state, jovemailPosition: ++historyPosition }, '');
  }
  return historyPosition;
}

const storedTheme = (): ThemeMode => {
  const value = readStorage('theme');
  return value === 'dark' || value === 'light' || value === 'system' ? value : 'light';
};

const storedLanguage = (): Language => {
  const value = readStorage('language');
  return value === 'en-US' ? 'en-US' : 'zh-CN';
};

const storedSidebarCollapsed = () => {
  const value = readStorage('sidebarCollapsed');
  if (value === 'true' || value === 'false') return value === 'true';
  return false;
};

const hasStoredSidebarCollapsed = () => readStorage('sidebarCollapsed') !== null;

const safeAwayIncrement = (value: number | null | undefined) => {
  if (typeof value !== 'number' || !Number.isFinite(value) || value <= 0) return 0;
  return Math.floor(value);
};

// 仅更新目标视角的落点，页面和路径记忆在同一次状态变更中生效；updateLastPage=false 时仅更新当前投影页。
// 对于无独立旧 Page ID 的标准路径（如 /admin/tasks、/admin/billing/transactions、/app/tasks、/app/donations、/app/account），
// 仅更新 lastAdminPath / lastWorkspacePath，保留既有 lastAdminPage / lastWorkspacePage，避免回退投影页污染旧记忆。
function pageState(page: Page, updateLastPage = true, routePath?: string) {
  if (!updateLastPage) return { page };
  const resolvedPath = routePath ? normalizePathname(routePath) : pageToStandardPath(page);
  const hasCanonicalPage = pageToStandardPath(page) === resolvedPath;
  if (isAdminConsolePage(page) || isAdminStandardPathname(resolvedPath)) {
    return hasCanonicalPage
      ? { page, lastAdminPage: page, lastAdminPath: resolvedPath }
      : { page, lastAdminPath: resolvedPath };
  }
  return hasCanonicalPage
    ? { page, lastWorkspacePage: page, lastWorkspacePath: resolvedPath }
    : { page, lastWorkspacePath: resolvedPath };
}

/**
 * 供 TanStack Router 单向同步当前路由到 Zustand 投影状态。
 * 绝不反写浏览器 URL 或 Hash，确保位置所有权唯一归属路由器。
 */
export function syncProjectedPageFromRoute(
  page: Page,
  options?: { updateLastPage?: boolean; routePath?: string }
): void {
  const updateLastPage = options?.updateLastPage ?? true;
  const resolvedPath = options?.routePath
    ? normalizePathname(options.routePath)
    : pageToStandardPath(page);
  const current = useAppStore.getState();
  const isAdmin = isAdminConsolePage(page) || isAdminStandardPathname(resolvedPath);
  const lastPageKey = isAdmin ? 'lastAdminPage' : 'lastWorkspacePage';
  const lastPathKey = isAdmin ? 'lastAdminPath' : 'lastWorkspacePath';
  const hasCanonicalPage = pageToStandardPath(page) === resolvedPath;
  if (
    current.page !== page ||
    (updateLastPage &&
      (current[lastPathKey] !== resolvedPath ||
        (hasCanonicalPage && current[lastPageKey] !== page)))
  ) {
    useAppStore.setState(pageState(page, updateLastPage, resolvedPath));
  }
}

export const useAppStore = create<AppState>((set, get) => ({
  ...defaultModePages,
  ...pageState(pageFromHash()),
  email: readStorage('email') || '',
  apiKey: '',
  theme: storedTheme(),
  language: storedLanguage(),
  sidebarCollapsed: storedSidebarCollapsed(),
  mobileSidebarOpen: false,
  mailNotifications: [],
  awayMailCount: 0,
  awayAnnouncementCount: 0,
  navigatePath: (path, options) => {
    const targetPath = normalizePathname(path);
    const projectedPage = standardPathToPage(targetPath) ?? options?.fallbackPage ?? get().page;
    const routerBridge = typeof window !== 'undefined' ? getAppRouterBridge() : null;
    const currentPath =
      typeof window !== 'undefined'
        ? normalizePathname(
            routerBridge ? routerBridge.history.location.pathname : window.location.pathname
          )
        : targetPath;
    // 先走草稿离页守卫，取消时保持 URL、路由与 store 状态一致，严禁写旧 Hash
    const pathDiffers = typeof window !== 'undefined' && currentPath !== targetPath;
    if (typeof window !== 'undefined' && (get().page !== projectedPage || pathDiffers)) {
      if (!requestPageChange(targetPath)) return false;
    }
    const hasRouter = Boolean(routerBridge);
    if (typeof window !== 'undefined') {
      if (!hasRouter) trackHistoryPosition();
      navigateViaRouter(targetPath, { ignoreBlocker: true });
      if (!hasRouter) trackHistoryPosition();
    }
    // T02-M3/T04：真实路由器激活时，工作台与管理端均不抢写 lastWorkspacePath/lastAdminPath，
    // 统一交由通过权限与交付校验的 _workspace.tsx / _admin.tsx 经 syncProjectedPageFromRoute 写回；
    // 无路由器独立单测上下文中仅对已交付工作台主路径与非 D03/D04 管理主路径写记忆。
    const isAdminTarget = isAdminStandardPathname(targetPath) || isAdminConsolePage(projectedPage);
    const updateLastPage =
      options?.updateLastPath !== undefined
        ? options.updateLastPath
        : hasRouter
          ? false
          : isAdminTarget
            ? !isAdminDetailPathname(targetPath)
            : isDeliveredWorkspaceMainPath(targetPath);
    const lastPageKey = isAdminTarget ? 'lastAdminPage' : 'lastWorkspacePage';
    const lastPathKey = isAdminTarget ? 'lastAdminPath' : 'lastWorkspacePath';
    const hasCanonicalPage = pageToStandardPath(projectedPage) === targetPath;
    if (
      get().page !== projectedPage ||
      (updateLastPage &&
        (get()[lastPathKey] !== targetPath ||
          (hasCanonicalPage && get()[lastPageKey] !== projectedPage)))
    ) {
      set(pageState(projectedPage, updateLastPage, targetPath));
    }
    return true;
  },
  setPage: (page) => {
    get().navigatePath(pageToStandardPath(page), { fallbackPage: page });
  },
  switchConsoleMode: (mode) => {
    const state = get();
    if (mode === 'admin') {
      const targetPath = resolveRememberedAdminTarget(state);
      state.navigatePath(targetPath, { fallbackPage: state.lastAdminPage });
      return;
    }
    const targetPath = resolveRememberedWorkspaceTarget(state);
    state.navigatePath(targetPath, { fallbackPage: state.lastWorkspacePage });
  },
  setEmail: (email) => {
    writeStorage('email', email);
    set({ email });
  },
  setAPIKey: (apiKey) => {
    removeStorage('apiKey');
    set({ apiKey });
  },
  setTheme: (theme) => {
    writeStorage('theme', theme);
    set({ theme });
  },
  setLanguage: (language) => {
    writeStorage('language', language);
    set({ language });
  },
  toggleSidebar: () => {
    const next = !get().sidebarCollapsed;
    writeStorage('sidebarCollapsed', String(next));
    set({ sidebarCollapsed: next });
  },
  openMobileSidebar: () => {
    set({ mobileSidebarOpen: true });
  },
  closeMobileSidebar: () => {
    set({ mobileSidebarOpen: false });
  },
  toggleMobileSidebar: () => {
    set({ mobileSidebarOpen: !get().mobileSidebarOpen });
  },
  addMailNotification: (notification) => {
    const current = get().mailNotifications;
    const exists = current.some((n) => n.id === notification.id);
    if (exists) return;
    const updated = [notification, ...current].slice(0, MAX_MAIL_NOTIFICATIONS);
    const away = document.hidden ? get().awayMailCount + 1 : get().awayMailCount;
    set({ mailNotifications: updated, awayMailCount: away });
  },
  clearMailNotifications: () => {
    set({ mailNotifications: [] });
  },
  incrementAwayCounts: (summary) => {
    const newMail = safeAwayIncrement(summary?.newMail);
    const newAnnouncements = safeAwayIncrement(summary?.newAnnouncements);
    if (newMail === 0 && newAnnouncements === 0) return;
    set((state) => ({
      awayMailCount: state.awayMailCount + newMail,
      awayAnnouncementCount: state.awayAnnouncementCount + newAnnouncements
    }));
  },
  resetAwayCounts: () => {
    set({ awayMailCount: 0, awayAnnouncementCount: 0 });
  },
  applySidebarRoleDefault: () => {
    if (!hasStoredSidebarCollapsed() && get().sidebarCollapsed) set({ sidebarCollapsed: false });
  },
  resetAccountScopedState: () => {
    removeStorage('email');
    clearStoredAPIKeys();
    clearPrivateSearchSlotsForUser();
    set({
      ...defaultModePages,
      email: '',
      apiKey: '',
      mailNotifications: [],
      awayMailCount: 0,
      awayAnnouncementCount: 0,
    });
  },
  logout: () => {
    get().resetAccountScopedState();
  }
}));

let onStandaloneLocationChange: (() => void) | undefined;

function unknownPageCopy() {
  return useAppStore.getState().language === 'en-US' ? enUS : zhCN;
}

/**
 * 仅在未挂载 TanStack Router 的独立单测上下文中，将浏览器位置变化投影到 store。
 * 真实运行时 TanStack Router 唯一拥有位置主权，此投影不会二次写 Hash。
 */
function syncStandaloneStoreProjection() {
  if (typeof window === 'undefined') return;
  if (getAppRouterBridge()) return;
  trackHistoryPosition();
  const resolved = consoleLocation(window.location);
  if (!resolved) return;
  if (resolved.unknown) {
    toast.info(unknownPageCopy().common.unknownPage);
    window.history.replaceState(window.history.state, '', '/app/dashboard');
  }
  syncProjectedPageFromRoute(resolved.page);
}

function ensureStandaloneSync() {
  if (typeof window === 'undefined') return;
  if (onStandaloneLocationChange) return;
  clearStoredAPIKeys();
  onStandaloneLocationChange = () => {
    syncStandaloneStoreProjection();
  };
  window.addEventListener('hashchange', onStandaloneLocationChange);
  window.addEventListener('popstate', onStandaloneLocationChange);
  window.addEventListener(PUBLIC_NAV_EVENT, onStandaloneLocationChange);
  const trackIfStandalone = (event: Event) => {
    if (!getAppRouterBridge()) trackHistoryPosition(event);
  };
  onStandaloneTrack = trackIfStandalone;
  window.addEventListener(PUBLIC_HASH_EVENT, trackIfStandalone);
  window.addEventListener('jovemail:hash-search-change', trackIfStandalone);
  syncStandaloneStoreProjection();
}

let onStandaloneTrack: ((event: Event) => void) | undefined;

export function destroyHashSync() {
  if (!onStandaloneLocationChange) return;
  window.removeEventListener('hashchange', onStandaloneLocationChange);
  window.removeEventListener('popstate', onStandaloneLocationChange);
  window.removeEventListener(PUBLIC_NAV_EVENT, onStandaloneLocationChange);
  if (onStandaloneTrack) {
    window.removeEventListener(PUBLIC_HASH_EVENT, onStandaloneTrack);
    window.removeEventListener('jovemail:hash-search-change', onStandaloneTrack);
    onStandaloneTrack = undefined;
  }
  onStandaloneLocationChange = undefined;
}

ensureStandaloneSync();
