import { toast } from 'sonner';
import { create } from 'zustand';
import {
  adminLegacyTabAliases,
  adminPageIds,
  defaultAdminPageId,
  isAdminConsolePage,
  type ConsoleMode
} from './features/admin/pageIds';
import { authRouteFromLocation, isPublicLocation, PUBLIC_HASH_EVENT, PUBLIC_NAV_EVENT, requestPageChange } from './lib/publicNav';
import enUS from './locales/en-US';
import zhCN from './locales/zh-CN';

const basePages = [
  'dashboard',
  'inbox',
  'advanced-mailboxes',
  'batch-review',
  'share-links',
  'domain-management',
  'external-accounts',
  'feedback',
  'api-keys',
  'webhooks',
  'api-docs',
  'extractor-rules',
  'dns-providers',
  'pricing',
  'billing',
  'redeem',
  'users',
  'admin-oauth',
  'announcements'
] as const;
const pages = [...basePages, ...adminPageIds] as const;

export type Page = (typeof pages)[number];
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
  logout: () => void;
};

const storageKey = (key: string) => `jovemail.${key}`;
const defaultPage: Page = 'dashboard';
const defaultModePages = { lastWorkspacePage: defaultPage, lastAdminPage: defaultAdminPageId };
const pageSet = new Set<Page>(pages);
const pageAliases: Record<string, Page> = {
  'domain-settings': 'domain-management',
  domains: 'domain-management',
  admin: defaultAdminPageId,
  'gmail-mailboxes': 'advanced-mailboxes',
  'outlook-mailboxes': 'advanced-mailboxes',
  'remote-connections': 'advanced-mailboxes',
  orders: 'billing'
};
const legacyAdminTabAliases: Record<string, Page> = adminLegacyTabAliases();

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

const isPage = (value: string): value is Page => pageSet.has(value as Page);

export function resolvePageFromHash(hash: string): { page: Page; unknown: boolean } {
  let value = hash.startsWith('#') ? hash.slice(1) : hash;
  value = value.startsWith('/') ? value.slice(1) : value;
  const queryIndex = value.indexOf('?');
  const hashPath = (queryIndex >= 0 ? value.slice(0, queryIndex) : value).trim();
  const hashSearch = queryIndex >= 0 ? value.slice(queryIndex + 1) : '';

  let decoded: string;
  try {
    decoded = decodeURIComponent(hashPath);
  } catch {
    return { page: defaultPage, unknown: hashPath.length > 0 };
  }

  if (!decoded) {
    return { page: defaultPage, unknown: false };
  }

  if (decoded === 'admin' && hashSearch) {
    const legacyTab = new URLSearchParams(hashSearch).get('tab');
    if (legacyTab && legacyAdminTabAliases[legacyTab]) {
      return { page: legacyAdminTabAliases[legacyTab], unknown: false };
    }
  }

  if (isPage(decoded)) return { page: decoded, unknown: false };
  if (pageAliases[decoded]) return { page: pageAliases[decoded], unknown: false };
  return { page: defaultPage, unknown: true };
}

export function consoleLocation(location: Pick<Location, 'pathname' | 'search' | 'hash'>) {
  if (isPublicLocation(location)) return null;
  const resolved = resolvePageFromHash(location.hash);
  // 登录地址可携带控制台目标。保留有效页和旧别名，登录页自身的片段则交给 App。
  if (authRouteFromLocation(location.pathname + location.search + location.hash) &&
    (resolved.unknown || !location.hash.startsWith('#/'))) return null;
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

const writePageHash = (page: Page) => {
  if (typeof window === 'undefined') return;

  const hash = `#/${page}`;
  if (window.location.hash !== hash) {
    trackHistoryPosition();
    window.location.hash = hash;
    trackHistoryPosition();
  }
};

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

// 仅更新目标视角的落点，页面和记忆在同一次状态变更中生效。
function pageState(page: Page) {
  return isAdminConsolePage(page) ? { page, lastAdminPage: page } : { page, lastWorkspacePage: page };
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
  setPage: (page) => {
    // 不能等异步 hashchange：同步切页会先卸载挂有草稿守卫的旧页面。
    if (typeof window !== 'undefined' && get().page !== page) {
      if (!requestPageChange(`#/${page}`)) return;
    }
    writePageHash(page);
    if (get().page !== page) set(pageState(page));
  },
  switchConsoleMode: (mode) => {
    const { setPage, lastWorkspacePage, lastAdminPage } = get();
    setPage(mode === 'admin' ? lastAdminPage : lastWorkspacePage);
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
    set((state) => {
      return {
        awayMailCount: state.awayMailCount + newMail,
        awayAnnouncementCount: state.awayAnnouncementCount + newAnnouncements
      };
    });
  },
  resetAwayCounts: () => {
    set({ awayMailCount: 0, awayAnnouncementCount: 0 });
  },
  applySidebarRoleDefault: () => {
    if (!hasStoredSidebarCollapsed() && get().sidebarCollapsed) set({ sidebarCollapsed: false });
  },
  logout: () => {
    removeStorage('email');
    clearStoredAPIKeys();
    set({
      ...defaultModePages,
      email: '',
      apiKey: '',
      mailNotifications: [],
      awayMailCount: 0,
      awayAnnouncementCount: 0
    });
  }
}));

let onHashChange: (() => void) | undefined;

function unknownPageCopy() {
  return useAppStore.getState().language === 'en-US' ? enUS : zhCN;
}

function syncPageFromLocation() {
  if (typeof window === 'undefined') return;
  trackHistoryPosition();
  const resolved = consoleLocation(window.location);
  if (!resolved) return;
  if (resolved.unknown) {
    toast.info(unknownPageCopy().common.unknownPage);
    // 未知地址已通过离页确认，原地纠正，避免再触发一次守卫或留下无效历史项。
    window.history.replaceState(window.history.state, '', `#/${defaultPage}`);
  }
  if (useAppStore.getState().page !== resolved.page) {
    useAppStore.setState(pageState(resolved.page));
  }
}

function ensureHashSync() {
  if (typeof window === 'undefined') return;
  if (onHashChange) return;
  clearStoredAPIKeys();
  onHashChange = () => {
    syncPageFromLocation();
  };
  window.addEventListener('hashchange', onHashChange);
  window.addEventListener('popstate', onHashChange);
  window.addEventListener(PUBLIC_NAV_EVENT, onHashChange);
  window.addEventListener(PUBLIC_HASH_EVENT, trackHistoryPosition);
  window.addEventListener('jovemail:hash-search-change', trackHistoryPosition);
  syncPageFromLocation();
}

export function destroyHashSync() {
  if (!onHashChange) return;
  window.removeEventListener('hashchange', onHashChange);
  window.removeEventListener('popstate', onHashChange);
  window.removeEventListener(PUBLIC_NAV_EVENT, onHashChange);
  window.removeEventListener(PUBLIC_HASH_EVENT, trackHistoryPosition);
  window.removeEventListener('jovemail:hash-search-change', trackHistoryPosition);
  onHashChange = undefined;
}

ensureHashSync();
