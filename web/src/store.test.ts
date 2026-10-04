import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import enUS from './locales/en-US';
import zhCN from './locales/zh-CN';

const { toastInfo } = vi.hoisted(() => ({
  toastInfo: vi.fn()
}));

vi.mock('sonner', () => ({
  toast: {
    info: toastInfo
  }
}));

let destroyCurrentSync: (() => void) | undefined;

async function importFreshStore() {
  destroyCurrentSync?.();
  destroyCurrentSync = undefined;
  vi.resetModules();
  const mod = await import('./store');
  destroyCurrentSync = mod.destroyHashSync;
  return mod;
}

describe('app store sidebar defaults', () => {
  beforeEach(() => {
    localStorage.clear();
    window.location.hash = '';
    toastInfo.mockClear();
  });

  afterEach(() => {
    destroyCurrentSync?.();
    destroyCurrentSync = undefined;
  });

  it('defaults the sidebar to collapsed for admins without a saved preference', async () => {
    const { useAppStore } = await importFreshStore();

    expect(useAppStore.getState().sidebarCollapsed).toBe(false);

    useAppStore.getState().applySidebarRoleDefault('admin');

    expect(useAppStore.getState().sidebarCollapsed).toBe(true);
    expect(localStorage.getItem('jovemail.sidebarCollapsed')).toBeNull();
  });

  it('keeps an explicit saved sidebar preference', async () => {
    localStorage.setItem('jovemail.sidebarCollapsed', 'false');
    const { useAppStore } = await importFreshStore();

    useAppStore.getState().applySidebarRoleDefault('admin');

    expect(useAppStore.getState().sidebarCollapsed).toBe(false);
  });
});

describe('page hash routing for mailbox modules', () => {
  beforeEach(() => {
    localStorage.clear();
    window.location.hash = '';
    toastInfo.mockClear();
  });

  afterEach(() => {
    destroyCurrentSync?.();
    destroyCurrentSync = undefined;
  });

  it('aliases legacy remote-connections to advanced-mailboxes', async () => {
    window.location.hash = '#/remote-connections';
    const { pageFromHash } = await importFreshStore();
    expect(pageFromHash()).toBe('advanced-mailboxes');
    expect(toastInfo).not.toHaveBeenCalled();
  });

  it('aliases legacy Gmail and Outlook hashes to advanced-mailboxes', async () => {
    window.location.hash = '#/gmail-mailboxes';
    const { pageFromHash: pageFromHashGmail } = await importFreshStore();
    expect(pageFromHashGmail()).toBe('advanced-mailboxes');
    expect(toastInfo).not.toHaveBeenCalled();

    window.location.hash = '#/outlook-mailboxes';
    const { pageFromHash: pageFromHashOutlook } = await importFreshStore();
    expect(pageFromHashOutlook()).toBe('advanced-mailboxes');
    expect(toastInfo).not.toHaveBeenCalled();
  });

  it('keeps inbox as the domain-mail plane', async () => {
    window.location.hash = '#/inbox';
    const { pageFromHash } = await importFreshStore();
    expect(pageFromHash()).toBe('inbox');
    expect(toastInfo).not.toHaveBeenCalled();
  });

  it('aliases #/orders to billing instead of silently falling to dashboard', async () => {
    window.location.hash = '#/orders';
    const { pageFromHash } = await importFreshStore();
    expect(pageFromHash()).toBe('billing');
    expect(toastInfo).not.toHaveBeenCalled();
  });

  it('treats #/not-a-page as unknown dashboard', async () => {
    const { resolvePageFromHash } = await importFreshStore();
    expect(resolvePageFromHash('#/not-a-page')).toEqual({ page: 'dashboard', unknown: true });
  });

  it('rewrites an unknown hash to #/dashboard and toasts in zh-CN', async () => {
    window.location.hash = '#/not-a-page';
    const { pageFromHash, useAppStore } = await importFreshStore();

    expect(pageFromHash()).toBe('dashboard');
    expect(useAppStore.getState().page).toBe('dashboard');
    expect(window.location.hash).toBe('#/dashboard');
    expect(toastInfo).toHaveBeenCalledTimes(1);
    expect(toastInfo).toHaveBeenCalledWith(zhCN.common.unknownPage);
  });

  it('toasts the en-US unknown page copy when that language is stored', async () => {
    localStorage.setItem('jovemail.language', 'en-US');
    window.location.hash = '#/not-a-page';
    await importFreshStore();

    expect(window.location.hash).toBe('#/dashboard');
    expect(toastInfo).toHaveBeenCalledTimes(1);
    expect(toastInfo).toHaveBeenCalledWith(enUS.common.unknownPage);
  });

  it('does not toast empty hash or #/ landing', async () => {
    const { resolvePageFromHash, pageFromHash } = await importFreshStore();

    expect(resolvePageFromHash('')).toEqual({ page: 'dashboard', unknown: false });
    expect(resolvePageFromHash('#')).toEqual({ page: 'dashboard', unknown: false });
    expect(resolvePageFromHash('#/')).toEqual({ page: 'dashboard', unknown: false });
    expect(pageFromHash()).toBe('dashboard');
    expect(toastInfo).not.toHaveBeenCalled();
  });

  it('toasts once on later hashchange then ignores the dashboard rewrite', async () => {
    window.location.hash = '#/inbox';
    const { useAppStore } = await importFreshStore();
    toastInfo.mockClear();

    window.location.hash = '#/no-such-page';
    window.dispatchEvent(new HashChangeEvent('hashchange'));

    expect(useAppStore.getState().page).toBe('dashboard');
    expect(window.location.hash).toBe('#/dashboard');
    expect(toastInfo).toHaveBeenCalledTimes(1);
    expect(toastInfo).toHaveBeenCalledWith(zhCN.common.unknownPage);
  });
});
