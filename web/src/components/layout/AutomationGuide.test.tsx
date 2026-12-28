import { QueryClient, QueryClientProvider } from '@tanstack/react-query';
import { act, type ReactNode } from 'react';
import { createRoot, type Root } from 'react-dom/client';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { AUTOMATION_GUIDE_KEY } from '../../lib/automationHelp';
import { queryKeys } from '../../lib/queryKeys';

async function importFresh() {
  vi.resetModules();
  const [{ AutomationGuide }, { useAppStore }] = await Promise.all([
    import('./AutomationGuide'),
    import('../../store')
  ]);
  return { AutomationGuide, useAppStore };
}

describe('AutomationGuide', () => {
  let container: HTMLDivElement;
  let root: Root;
  let client: QueryClient;

  beforeEach(() => {
    (globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;
    localStorage.clear();
    window.location.hash = '#/inbox';
    client = new QueryClient({ defaultOptions: { queries: { retry: false, staleTime: Infinity } } });
    client.setQueryData(queryKeys.mailPlanes, {
      domain_enabled: true,
      advanced_enabled: true
    });
    container = document.createElement('div');
    document.body.appendChild(container);
    root = createRoot(container);
  });

  afterEach(() => {
    act(() => {
      root.unmount();
    });
    client.clear();
    container.remove();
  });

  function renderWithClient(node: ReactNode) {
    root.render(<QueryClientProvider client={client}>{node}</QueryClientProvider>);
  }

  async function flush() {
    await act(async () => {
      await Promise.resolve();
      await Promise.resolve();
    });
  }

  it('does not retry a cancelled replay or redirect the next accepted navigation', async () => {
    const { AutomationGuide, useAppStore } = await importFresh();
    useAppStore.setState({ page: 'admin-dns' });
    const block = vi.fn((event: Event) => event.preventDefault());
    window.addEventListener('jovemail:before-page-change', block);
    try {
      await act(async () => renderWithClient(<AutomationGuide enabled replayKey={1} />));
      await flush();
      expect(block).toHaveBeenCalledTimes(1);
      expect(useAppStore.getState().page).toBe('admin-dns');
      expect(container.querySelector('[role="dialog"]')).toBeNull();
    } finally {
      window.removeEventListener('jovemail:before-page-change', block);
    }
    await act(async () => useAppStore.getState().setPage('billing'));
    await flush();
    expect(useAppStore.getState().page).toBe('billing');
  });

  it('keeps replay open when the current page is not the first step', async () => {
    const { AutomationGuide, useAppStore } = await importFresh();
    useAppStore.setState({ page: 'inbox' });

    await act(async () => {
      renderWithClient(<AutomationGuide enabled replayKey={1} />);
    });
    await flush();

    const dialog = container.querySelector('[role="dialog"]');
    expect(dialog).not.toBeNull();
    expect(dialog?.textContent).toContain('提取规则：自动抓验证码');
    expect(useAppStore.getState().page).toBe('extractor-rules');
    expect(localStorage.getItem(AUTOMATION_GUIDE_KEY)).not.toBe('done');
  });

  it('closes when the user leaves via sidebar navigation', async () => {
    const { AutomationGuide, useAppStore } = await importFresh();
    useAppStore.setState({ page: 'inbox' });

    await act(async () => {
      renderWithClient(<AutomationGuide enabled replayKey={1} />);
    });
    await flush();
    expect(container.querySelector('[role="dialog"]')).not.toBeNull();

    act(() => {
      useAppStore.getState().setPage('dashboard');
    });
    await flush();

    expect(container.querySelector('[role="dialog"]')).toBeNull();
    expect(localStorage.getItem(AUTOMATION_GUIDE_KEY)).toBe('done');
  });

  it('does not auto-dismiss first-run when landing on another page', async () => {
    window.location.hash = '#/dashboard';
    const { AutomationGuide, useAppStore } = await importFresh();
    useAppStore.setState({ page: 'dashboard' });

    await act(async () => {
      renderWithClient(<AutomationGuide enabled replayKey={0} />);
    });
    await flush();

    const dialog = container.querySelector('[role="dialog"]');
    expect(dialog).not.toBeNull();
    expect(dialog?.textContent).toContain('提取规则：自动抓验证码');
    expect(useAppStore.getState().page).toBe('dashboard');
    expect(localStorage.getItem(AUTOMATION_GUIDE_KEY)).not.toBe('done');
  });

  it('keeps the landing page after skipping first-run', async () => {
    window.location.hash = '#/dashboard';
    const { AutomationGuide, useAppStore } = await importFresh();
    useAppStore.setState({ page: 'dashboard' });

    await act(async () => {
      renderWithClient(<AutomationGuide enabled replayKey={0} />);
    });
    await flush();

    const skip = Array.from(container.querySelectorAll('button')).find((button) =>
      button.textContent?.includes('跳过引导')
    );
    expect(skip).toBeTruthy();
    await act(async () => {
      skip?.click();
    });
    await flush();

    expect(container.querySelector('[role="dialog"]')).toBeNull();
    expect(useAppStore.getState().page).toBe('dashboard');
    expect(localStorage.getItem(AUTOMATION_GUIDE_KEY)).toBe('done');
  });

  it('starts following pages only after the first next click', async () => {
    window.location.hash = '#/dashboard';
    const { AutomationGuide, useAppStore } = await importFresh();
    useAppStore.setState({ page: 'dashboard' });

    await act(async () => {
      renderWithClient(<AutomationGuide enabled replayKey={0} />);
    });
    await flush();
    expect(useAppStore.getState().page).toBe('dashboard');

    const next = Array.from(container.querySelectorAll('button')).find((button) =>
      button.textContent?.includes('下一步')
    );
    expect(next).toBeTruthy();
    await act(async () => {
      next?.click();
    });
    await flush();

    expect(container.querySelector('[role="dialog"]')).not.toBeNull();
    expect(useAppStore.getState().page).toBe('extractor-rules');
    expect(localStorage.getItem(AUTOMATION_GUIDE_KEY)).not.toBe('done');
  });

  it('does not send the last step to DNS management', async () => {
    const { automationGuideSteps } = await import('../../lib/automationHelp');
    expect(automationGuideSteps.map((step) => step.page)).not.toContain('dns-providers');
    expect(automationGuideSteps.at(-1)?.page).toBe('api-keys');
  });

  it('skips steps pointing to disabled mail planes', async () => {
    client.setQueryData(queryKeys.mailPlanes, {
      domain_enabled: true,
      advanced_enabled: false
    });
    const { AutomationGuide, useAppStore } = await importFresh();
    useAppStore.setState({ page: 'dashboard' });

    await act(async () => {
      renderWithClient(<AutomationGuide enabled replayKey={1} />);
    });
    await flush();

    // 共 4 步中关闭 advanced-mailboxes 后应剩余 3 步
    expect(container.textContent).toContain('1/3');
    const visited: string[] = [useAppStore.getState().page];
    for (let i = 0; i < 2; i += 1) {
      const next = Array.from(container.querySelectorAll('button')).find((btn) =>
        btn.textContent?.includes('下一步')
      );
      expect(next).toBeTruthy();
      await act(async () => {
        next?.click();
      });
      await flush();
      visited.push(useAppStore.getState().page);
    }
    expect(visited).toEqual(['extractor-rules', 'external-accounts', 'api-keys']);
  });

  it('does not auto-open on batch-review or admin pages when not replaying', async () => {
    window.location.hash = '#/admin-overview';
    const { AutomationGuide, useAppStore } = await importFresh();
    useAppStore.setState({ page: 'admin-overview' });

    // 管理员先停留在管理后台，再切到批量测活表单页使 enabled 由 false 变为 true
    await act(async () => {
      renderWithClient(<AutomationGuide enabled={false} replayKey={0} />);
    });
    await flush();
    expect(container.querySelector('[role="dialog"]')).toBeNull();

    await act(async () => {
      useAppStore.setState({ page: 'batch-review' });
      renderWithClient(<AutomationGuide enabled replayKey={0} />);
    });
    await flush();

    expect(container.querySelector('[role="dialog"]')).toBeNull();
    expect(useAppStore.getState().page).toBe('batch-review');
    expect(localStorage.getItem(AUTOMATION_GUIDE_KEY)).not.toBe('done');

    // 直接在管理页启用也不应自动弹出遮挡
    await act(async () => {
      useAppStore.setState({ page: 'admin-dns' });
      renderWithClient(<AutomationGuide enabled={false} replayKey={0} />);
    });
    await act(async () => {
      renderWithClient(<AutomationGuide enabled replayKey={0} />);
    });
    await flush();

    expect(container.querySelector('[role="dialog"]')).toBeNull();
    expect(useAppStore.getState().page).toBe('admin-dns');

    // 手动点击重播后仍可正常打开并跳转到第一步
    await act(async () => {
      renderWithClient(<AutomationGuide enabled replayKey={1} />);
    });
    await flush();

    expect(container.querySelector('[role="dialog"]')).not.toBeNull();
    expect(useAppStore.getState().page).toBe('extractor-rules');
  });

  it('auto-opens first-run when landing on a guide target page', async () => {
    window.location.hash = '#/extractor-rules';
    const { AutomationGuide, useAppStore } = await importFresh();
    useAppStore.setState({ page: 'extractor-rules' });

    await act(async () => {
      renderWithClient(<AutomationGuide enabled replayKey={0} />);
    });
    await flush();

    const dialog = container.querySelector('[role="dialog"]');
    expect(dialog).not.toBeNull();
    expect(dialog?.textContent).toContain('提取规则：自动抓验证码');
    expect(useAppStore.getState().page).toBe('extractor-rules');
  });
});
