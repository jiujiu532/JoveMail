import { toast } from 'sonner';
import { create } from 'zustand';
import { adminLegacyTabAliases, adminPageIds, defaultAdminPageId } from './features/admin/pageIds';
import enUS from './locales/en-US';
import zhCN from './locales/zh-CN';

const basePages = [
  'dashboard',
  'inbox',
  'advanced-mailboxes',
  'public-mailboxes',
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

export const pageFromHash = (): Page => {
  if (typeof window === 'undefined') return defaultPage;
  return resolvePageFromHash(window.location.hash).page;
};

const writePageHash = (page: Page) => {
  if (typeof window === 'undefined') return;

  const hash = `#/${page}`;
  if (window.location.hash !== hash) {
    window.location.hash = hash;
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

export const useAppStore = create<AppState>((set, get) => ({
  page: pageFromHash(),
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
    writePageHash(page);
    if (get().page !== page) {
      set({ page });
    }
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
  applySidebarRoleDefault: (role) => {
    if (hasStoredSidebarCollapsed()) return;
    set({ sidebarCollapsed: role === 'admin' });
  },
  logout: () => {
    removeStorage('email');
    clearStoredAPIKeys();
    set({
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
  const resolved = resolvePageFromHash(window.location.hash);
  if (resolved.unknown) {
    toast.info(unknownPageCopy().common.unknownPage);
    writePageHash(defaultPage);
  }
  if (useAppStore.getState().page !== resolved.page) {
    useAppStore.setState({ page: resolved.page });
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
  syncPageFromLocation();
}

export function destroyHashSync() {
  if (!onHashChange) return;
  window.removeEventListener('hashchange', onHashChange);
  onHashChange = undefined;
}

ensureHashSync();
