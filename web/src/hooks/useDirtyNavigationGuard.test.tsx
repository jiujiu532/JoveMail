import { createMemoryHistory } from '@tanstack/history';
import { act } from 'react';
import { createRoot, type Root } from 'react-dom/client';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { handlePublicSpaClick, navigatePublic, PUBLIC_NAV_EVENT, requestPageChange } from '../lib/publicNav';
import { registerAppRouterBridge } from '../lib/routerBridge';
import { useAppStore } from '../store';
import { useDirtyNavigationGuard } from './useDirtyNavigationGuard';

function Draft({ dirty = true }: { dirty?: boolean }) {
  useDirtyNavigationGuard(dirty, '放弃草稿？');
  return <input defaultValue="" />;
}

function RoutedDraft() {
  const page = useAppStore((state) => state.page);
  return page === 'admin-dns' ? <Draft /> : null;
}

describe('useDirtyNavigationGuard', () => {
  let root: Root;
  let container: HTMLElement;

  beforeEach(() => {
    vi.stubGlobal('IS_REACT_ACT_ENVIRONMENT', true);
    vi.spyOn(window, 'scrollTo').mockImplementation(() => {});
    container = document.createElement('div');
    root = createRoot(container);
    window.history.replaceState(null, '', '/#/admin-dns?page=2');
    useAppStore.setState({ page: 'admin-dns', lastAdminPage: 'admin-dns', lastWorkspacePage: 'billing' });
  });

  afterEach(() => {
    act(() => root.unmount());
    vi.restoreAllMocks();
    vi.unstubAllGlobals();
  });

  it('vetoes tab and mode changes before either the hash or the mounted page changes', () => {
    const confirm = vi.spyOn(window, 'confirm').mockReturnValue(false);
    act(() => root.render(<RoutedDraft />));
    const input = container.querySelector('input')!;
    input.value = '草稿';
    const original = useAppStore.getState();
    const notify = vi.fn();
    const unsubscribe = useAppStore.subscribe(notify);
    try {
      act(() => original.setPage('dns-providers'));
      act(() => original.switchConsoleMode('workspace'));
      expect(confirm).toHaveBeenCalledTimes(2);
      expect(confirm).toHaveBeenCalledWith('放弃草稿？');
      expect(window.location.hash).toBe('#/admin-dns?page=2');
      expect(notify).not.toHaveBeenCalled();
      expect(useAppStore.getState()).toBe(original);
      expect(container.querySelector('input')).toBe(input);
      expect(input.value).toBe('草稿');

      confirm.mockReturnValue(true);
      act(() => original.setPage('dns-providers'));
      expect(container.querySelector('input')).toBeNull();
      expect(notify).toHaveBeenCalledTimes(1);
      expect(useAppStore.getState()).toMatchObject({ page: 'dns-providers', lastAdminPage: 'dns-providers' });
    } finally {
      unsubscribe();
    }
  });

  it('vetoes a public link before pushState and accepts a retry exactly once', () => {
    const confirm = vi.spyOn(window, 'confirm').mockReturnValueOnce(false).mockReturnValueOnce(true);
    const notify = vi.fn();
    window.addEventListener(PUBLIC_NAV_EVENT, notify);
    act(() => root.render(<RoutedDraft />));
    const input = container.querySelector('input')!;
    input.value = '草稿';
    const original = useAppStore.getState();
    const { href } = window.location;
    const { length, state } = window.history;
    const link = document.createElement('a');
    link.href = '/faq';
    const click = () => {
      const event = new MouseEvent('click', { cancelable: true });
      Object.defineProperty(event, 'target', { value: link });
      expect(handlePublicSpaClick(event)).toBe(true);
      expect(event.defaultPrevented).toBe(true);
    };
    try {
      act(click);
      expect(confirm).toHaveBeenCalledTimes(1);
      expect(notify).not.toHaveBeenCalled();
      expect(window.history.length).toBe(length);
      expect(window.history.state).toEqual(state);
      expect(window.location.href).toBe(href);
      expect(useAppStore.getState()).toBe(original);
      expect(container.querySelector('input')?.value).toBe('草稿');
      act(click);
      expect(confirm).toHaveBeenCalledTimes(2);
      expect(notify).toHaveBeenCalledOnce();
      expect(window.location.pathname).toBe('/faq');
    } finally {
      window.removeEventListener(PUBLIC_NAV_EVENT, notify);
    }
  });

  it('restores a draft after rejecting Back to a public entry, retaining both entries', async () => {
    navigatePublic('/faq');
    navigatePublic('/#/admin-dns');
    const confirm = vi.spyOn(window, 'confirm').mockReturnValueOnce(false).mockReturnValueOnce(true);
    act(() => root.render(<Draft />));
    const length = window.history.length;
    window.history.back();
    await vi.waitFor(() => {
      expect(confirm).toHaveBeenCalledTimes(1);
      expect(window.location.pathname).toBe('/admin/domains/inspections');
    });
    expect(window.history.length).toBe(length);
    expect(useAppStore.getState().page).toBe('admin-dns');
    window.history.back();
    await vi.waitFor(() => expect(window.location.pathname).toBe('/faq'));
    expect(confirm).toHaveBeenCalledTimes(2);
    act(() => root.render(null));
    window.history.forward();
    await vi.waitFor(() => expect(window.location.pathname).toBe('/admin/domains/inspections'));
    expect(useAppStore.getState().page).toBe('admin-dns');
  });

  it('asks only once even when the hook stays mounted through the hash events', () => {
    const confirm = vi.spyOn(window, 'confirm').mockReturnValue(true);
    act(() => root.render(<Draft />));
    act(() => useAppStore.getState().switchConsoleMode('workspace'));
    window.dispatchEvent(new PopStateEvent('popstate'));
    window.dispatchEvent(new HashChangeEvent('hashchange'));
    expect(confirm).toHaveBeenCalledTimes(1);
    expect(window.location.pathname).toBe('/app/billing');
    expect(window.location.hash).toBe('');
    expect(useAppStore.getState()).toMatchObject({ page: 'billing', lastAdminPage: 'admin-dns' });
  });

  it.each(['hashchange', 'popstate'])('restores the latest filter before other %s listeners run', (type) => {
    const confirm = vi.spyOn(window, 'confirm').mockReturnValue(false);
    act(() => root.render(<RoutedDraft />));
    window.history.replaceState(null, '', '#/admin-dns?page=3');
    window.dispatchEvent(new HashChangeEvent('hashchange'));
    window.history.pushState(null, '', '#/admin-dns?page=4');
    window.dispatchEvent(new Event('jovemail:hash-search-change'));
    expect(confirm).not.toHaveBeenCalled();

    const original = useAppStore.getState();
    window.history.replaceState(null, '', type === 'popstate' ? '/login#/pricing' : '#/pricing');
    act(() => { window.dispatchEvent(new Event(type)); });
    expect(window.location.pathname).toBe('/');
    expect(window.location.hash).toBe('#/admin-dns?page=4');
    expect(useAppStore.getState()).toBe(original);
    expect(container.querySelector('input')).not.toBeNull();
    expect(confirm).toHaveBeenCalledTimes(1);
  });

  it('guards direct hash writes without requiring a component subscribed to the store', async () => {
    const confirm = vi.spyOn(window, 'confirm').mockReturnValueOnce(false).mockReturnValueOnce(true);
    act(() => root.render(<Draft />));
    window.location.hash = '#/pricing';
    await vi.waitFor(() => expect(window.location.hash).toBe('#/admin-dns?page=2'));
    expect(useAppStore.getState()).toMatchObject({ page: 'admin-dns', lastWorkspacePage: 'billing' });
    window.location.hash = '#/pricing';
    await vi.waitFor(() => expect(useAppStore.getState().page).toBe('pricing'));
    expect(useAppStore.getState().lastWorkspacePage).toBe('pricing');
    expect(confirm).toHaveBeenCalledTimes(2);
  });

  it('does not prompt again while normalizing an approved unknown destination', async () => {
    const confirm = vi.spyOn(window, 'confirm').mockReturnValue(true);
    act(() => root.render(<Draft />));
    window.location.hash = '#/no-such-page';
    await vi.waitFor(() => expect(window.location.pathname).toBe('/app/dashboard'));
    expect(window.location.hash).toBe('');
    expect(useAppStore.getState().lastWorkspacePage).toBe('dashboard');
    expect(confirm).toHaveBeenCalledTimes(1);
  });

  it('guards a legacy tab containing another question mark using the store parser', () => {
    const confirm = vi.spyOn(window, 'confirm').mockReturnValueOnce(false).mockReturnValueOnce(true);
    window.history.replaceState(null, '', '#/admin?tab=dns');
    act(() => root.render(<RoutedDraft />));
    const input = container.querySelector('input');
    const navigate = () => {
      window.history.replaceState(null, '', '#/admin?tab=dns?x=1');
      act(() => { window.dispatchEvent(new HashChangeEvent('hashchange')); });
    };
    navigate();
    expect(confirm).toHaveBeenCalledTimes(1);
    expect(window.location.hash).toBe('#/admin?tab=dns');
    expect(container.querySelector('input')).toBe(input);
    expect(useAppStore.getState().lastAdminPage).toBe('admin-dns');
    navigate();
    expect(confirm).toHaveBeenCalledTimes(2);
    expect(useAppStore.getState().page).toBe('admin-overview');
  });

  it.each(['back', 'forward'] as const)('preserves the %s target when a traversal is rejected then retried', async (direction) => {
    const { setPage } = useAppStore.getState();
    const confirm = vi.spyOn(window, 'confirm').mockReturnValueOnce(false).mockReturnValueOnce(true);
    setPage('billing');
    setPage('admin-dns');
    if (direction === 'forward') {
      setPage('billing');
      window.history.back();
      await vi.waitFor(() => expect(useAppStore.getState().page).toBe('admin-dns'));
    }
    const length = window.history.length;
    act(() => root.render(<RoutedDraft />));
    const input = container.querySelector('input')!;
    input.value = '草稿';
    const original = useAppStore.getState();
    window.history[direction]();
    await vi.waitFor(() => {
      expect(confirm).toHaveBeenCalledTimes(1);
      expect(window.location.pathname).toBe('/admin/domains/inspections');
    });
    expect(window.history.length).toBe(length);
    expect(useAppStore.getState()).toBe(original);
    expect(container.querySelector('input')).toBe(input);
    expect(input.value).toBe('草稿');
    await act(async () => {
      window.history[direction]();
      await vi.waitFor(() => expect(useAppStore.getState().page).toBe('billing'));
    });
    expect(window.location.pathname).toBe('/app/billing');
    expect(window.location.hash).toBe('');
    expect(confirm).toHaveBeenCalledTimes(2);
    expect(container.querySelector('input')).toBeNull();
  });

  it('keeps filter entries and their state across a rejected traversal', async () => {
    const confirm = vi.spyOn(window, 'confirm').mockReturnValue(false);
    const { setPage } = useAppStore.getState();
    setPage('billing');
    setPage('admin-dns');
    act(() => root.render(<Draft />));
    window.history.pushState({ ...window.history.state, filter: 'active' }, '', '/admin/domains/inspections?page=2');
    window.dispatchEvent(new Event('jovemail:hash-search-change'));
    window.history.back();
    await vi.waitFor(() => expect(window.location.pathname + window.location.search).toBe('/admin/domains/inspections'));
    expect(confirm).not.toHaveBeenCalled();
    window.history.back();
    await vi.waitFor(() => {
      expect(confirm).toHaveBeenCalledTimes(1);
      expect(window.location.pathname).toBe('/admin/domains/inspections');
    });
    window.history.forward();
    await vi.waitFor(() => expect(window.location.pathname + window.location.search).toBe('/admin/domains/inspections?page=2'));
    expect(window.history.state.filter).toBe('active');
    expect(useAppStore.getState().page).toBe('admin-dns');
    expect(confirm).toHaveBeenCalledTimes(1);
  });

  it('retains an unmarked history destination for a retry without the Navigation API', async () => {
    window.history.replaceState(null, '', '#/billing');
    window.history.pushState(null, '', '#/admin-dns');
    const confirm = vi.spyOn(window, 'confirm').mockReturnValueOnce(false).mockReturnValueOnce(true);
    act(() => root.render(<Draft />));
    window.history.back();
    await vi.waitFor(() => {
      expect(confirm).toHaveBeenCalledTimes(1);
      expect(window.location.hash).toBe('#/admin-dns');
    });
    window.history.back();
    await vi.waitFor(() => expect(useAppStore.getState().page).toBe('billing'));
    expect(confirm).toHaveBeenCalledTimes(2);
  });

  it('cancels a supported traverse before commit and accepts a retry only once', () => {
    const navigation = Object.assign(new EventTarget(), { currentEntry: { index: 1 } });
    vi.stubGlobal('navigation', navigation);
    const confirm = vi.spyOn(window, 'confirm').mockReturnValueOnce(false).mockReturnValueOnce(true);
    act(() => root.render(<Draft />));
    const traverse = () => navigation.dispatchEvent(Object.assign(new Event('navigate', { cancelable: true }), {
      navigationType: 'traverse', destination: { sameDocument: true, url: new URL('#/billing', location.href).href }
    }));
    expect(traverse()).toBe(false);
    expect(window.location.hash).toBe('#/admin-dns?page=2');
    expect(traverse()).toBe(true);
    navigation.currentEntry.index = 0;
    window.history.replaceState(null, '', '#/billing');
    window.dispatchEvent(new PopStateEvent('popstate'));
    window.dispatchEvent(new HashChangeEvent('hashchange'));
    expect(useAppStore.getState().page).toBe('billing');
    expect(confirm).toHaveBeenCalledTimes(2);
  });

  it('distinguishes legacy admin tab changes from same-page parameters', () => {
    const confirm = vi.spyOn(window, 'confirm').mockReturnValueOnce(false).mockReturnValueOnce(true);
    window.history.replaceState(null, '', '#/admin?tab=dns');
    act(() => root.render(<Draft />));
    window.history.replaceState(null, '', '#/admin?tab=plans');
    window.dispatchEvent(new HashChangeEvent('hashchange'));
    expect(window.location.hash).toBe('#/admin?tab=dns');
    expect(useAppStore.getState().page).toBe('admin-dns');
    window.history.replaceState(null, '', '#/admin?tab=plans');
    window.dispatchEvent(new PopStateEvent('popstate'));
    window.dispatchEvent(new HashChangeEvent('hashchange'));
    expect(confirm).toHaveBeenCalledTimes(2);
    expect(useAppStore.getState().lastAdminPage).toBe('admin-plans');
  });

  it('releases the unload and navigation guards when the draft becomes clean', () => {
    const confirm = vi.spyOn(window, 'confirm').mockReturnValue(false);
    const unload = () => window.dispatchEvent(new Event('beforeunload', { cancelable: true }));
    act(() => root.render(<Draft />));
    expect(unload()).toBe(false);
    act(() => root.render(<Draft dirty={false} />));
    expect(unload()).toBe(true);
    useAppStore.getState().setPage('announcements');
    expect(confirm).not.toHaveBeenCalled();
    expect(useAppStore.getState().page).toBe('announcements');
  });

  it('T02-M4: expires approvedIdentity when an approved navigation fails to complete (e.g. failed logout)', () => {
    vi.useFakeTimers();
    const memoryHistory = createMemoryHistory({ initialEntries: ['/app/api-keys'] });
    registerAppRouterBridge({
      history: memoryHistory,
      navigateHref: (href, opts) => {
        if (opts?.replace) memoryHistory.replace(href, opts.state, { ignoreBlocker: opts.ignoreBlocker });
        else memoryHistory.push(href, opts?.state, { ignoreBlocker: opts?.ignoreBlocker });
      },
    });
    const confirm = vi.spyOn(window, 'confirm').mockReturnValueOnce(true).mockReturnValueOnce(false);
    try {
      act(() => root.render(<Draft />));

      // 首次点击登出并确认，但模拟后端登出接口失败——页面未跳转也未卸载
      expect(requestPageChange('/login')).toBe(true);
      expect(confirm).toHaveBeenCalledTimes(1);

      // 超过 500ms 过期窗口后，approvedIdentity 自动清空，后续同目标离开必须重新弹窗确认
      act(() => {
        vi.advanceTimersByTime(600);
      });
      expect(requestPageChange('/login')).toBe(false);
      expect(confirm).toHaveBeenCalledTimes(2);
    } finally {
      registerAppRouterBridge(null);
      vi.useRealTimers();
    }
  });
});
