import { act } from 'react';
import { createRoot, type Root } from 'react-dom/client';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { AUTOMATION_GUIDE_KEY } from '../../lib/automationHelp';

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

  beforeEach(() => {
    (globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;
    localStorage.clear();
    window.location.hash = '#/inbox';
    container = document.createElement('div');
    document.body.appendChild(container);
    root = createRoot(container);
  });

  afterEach(() => {
    act(() => {
      root.unmount();
    });
    container.remove();
  });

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
      await act(async () => root.render(<AutomationGuide enabled replayKey={1} />));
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
      root.render(<AutomationGuide enabled replayKey={1} />);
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
      root.render(<AutomationGuide enabled replayKey={1} />);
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
      root.render(<AutomationGuide enabled replayKey={0} />);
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
      root.render(<AutomationGuide enabled replayKey={0} />);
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
      root.render(<AutomationGuide enabled replayKey={0} />);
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
});
