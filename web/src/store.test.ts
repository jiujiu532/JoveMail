import { beforeEach, describe, expect, it, vi } from 'vitest';

async function importFreshStore() {
  vi.resetModules();
  return import('./store');
}

describe('app store sidebar defaults', () => {
  beforeEach(() => {
    localStorage.clear();
    window.location.hash = '';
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
  });

  it('keeps legacy remote-connections as an explicit handoff page, not dashboard', async () => {
    window.location.hash = '#/remote-connections';
    const { pageFromHash } = await importFreshStore();
    expect(pageFromHash()).toBe('remote-connections');
  });

  it('routes the new provider family pages', async () => {
    window.location.hash = '#/gmail-mailboxes';
    const { pageFromHash: pageFromHashGmail } = await importFreshStore();
    expect(pageFromHashGmail()).toBe('gmail-mailboxes');

    window.location.hash = '#/outlook-mailboxes';
    const { pageFromHash: pageFromHashOutlook } = await importFreshStore();
    expect(pageFromHashOutlook()).toBe('outlook-mailboxes');
  });
});
