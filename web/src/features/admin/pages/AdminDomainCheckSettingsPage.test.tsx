import { QueryClient, QueryClientProvider } from '@tanstack/react-query';
import { act } from 'react';
import { createRoot, type Root } from 'react-dom/client';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { VERSION_CONFLICT_CODE } from '../../../lib/openapiClient';
import { useAppStore } from '../../../store';
import { AdminDomainCheckSettingsPage } from './AdminDomainCheckSettingsPage';

const success = (data: unknown) => Response.json({ success: true, data });

function setInputValue(input: HTMLInputElement, value: string) {
  act(() => {
    Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, 'value')!.set!.call(input, value);
    input.dispatchEvent(new Event('input', { bubbles: true }));
  });
}

async function settle() {
  await act(async () => {
    await new Promise((resolve) => setTimeout(resolve, 10));
  });
}

describe('AdminDomainCheckSettingsPage (A08)', () => {
  let root: Root;
  let container: HTMLDivElement;
  let client: QueryClient;

  beforeEach(() => {
    vi.stubGlobal('IS_REACT_ACT_ENVIRONMENT', true);
    useAppStore.setState({ language: 'zh-CN' });
    container = document.createElement('div');
    document.body.appendChild(container);
    root = createRoot(container);
    client = new QueryClient({ defaultOptions: { queries: { retry: false } } });
  });

  afterEach(() => {
    act(() => root.unmount());
    client.clear();
    container.remove();
    vi.restoreAllMocks();
    vi.unstubAllGlobals();
  });

  it('T12.1 & Q38: applies preset to draft only without saving, increments expected_version across saves, and omits config history', async () => {
    let liveSettings = {
      id: 1,
      version: 1,
      enabled: true,
      interval_minutes: 30,
      timeout_ms: 3500,
      max_concurrency: 5,
      resolver_list_json: '["1.1.1.1:53"]',
      resolvers: ['1.1.1.1:53'],
      check_inactive: false,
      failure_threshold: 2,
      recovery_threshold: 2,
    };
    const patchBodies: Array<Record<string, unknown>> = [];
    vi.stubGlobal(
      'fetch',
      vi.fn(async (path: string, init?: RequestInit) => {
        if (path === '/api/admin/domain-check-settings' && init?.method === 'PATCH') {
          const body = JSON.parse(String(init.body)) as Record<string, unknown>;
          patchBodies.push(body);
          liveSettings = {
            ...liveSettings,
            interval_minutes: Number(body.interval_minutes),
            version: liveSettings.version + 1,
          };
          return success(liveSettings);
        }
        if (path === '/api/admin/domain-check-settings') return success(liveSettings);
        throw new Error(`Unexpected request: ${path}`);
      })
    );

    await act(async () => {
      root.render(
        <QueryClientProvider client={client}>
          <AdminDomainCheckSettingsPage />
        </QueryClientProvider>
      );
    });
    await settle();

    // Q38：巡检配置不提供配置历史抽屉
    expect(container.textContent).not.toContain('版本历史');
    expect(container.querySelector('[data-settings-save-bar="true"]')).toBeNull();

    // T12.1：点击「高频严检」预设仅修改草稿、浮现保存栏，绝不自动写入线上策略
    const strictPreset = Array.from(container.querySelectorAll<HTMLButtonElement>('button')).find(
      (btn) => btn.textContent?.includes('高频严检')
    )!;
    expect(strictPreset).toBeTruthy();
    await act(async () => {
      strictPreset.click();
    });
    expect(patchBodies).toHaveLength(0);
    expect(container.querySelector('[data-settings-save-bar="true"]')).toBeTruthy();

    const intervalInput = container.querySelector<HTMLInputElement>(
      '[data-settings-field="interval_minutes"]'
    )!;
    expect(intervalInput.value).toBe('10');

    const findSaveBtn = () =>
      Array.from(container.querySelectorAll<HTMLButtonElement>('[data-settings-save-bar="true"] button')).find(
        (btn) => btn.textContent?.includes('保存')
      )!;

    // 第 1 次保存携带 expected_version=1 -> 返回 version=2
    await act(async () => {
      findSaveBtn().click();
    });
    await settle();

    // 第 2 次修改并保存携带 expected_version=2
    setInputValue(intervalInput, '15');
    await act(async () => {
      findSaveBtn().click();
    });
    await settle();

    expect(patchBodies.map((b) => b.expected_version)).toEqual([1, 2]);
    expect(patchBodies.map((b) => b.interval_minutes)).toEqual([10, 15]);
  });

  it('preserves draft on 409 VERSION_CONFLICT and retries with latest version after rebase', async () => {
    const initial = {
      id: 1,
      version: 2,
      enabled: true,
      interval_minutes: 30,
      timeout_ms: 3500,
      max_concurrency: 5,
      resolvers: ['1.1.1.1:53'],
      check_inactive: false,
      failure_threshold: 2,
      recovery_threshold: 1,
    };
    const latestV3 = { ...initial, version: 3, timeout_ms: 4200 };
    const patchBodies: Array<Record<string, unknown>> = [];
    let attempt = 0;

    vi.stubGlobal(
      'fetch',
      vi.fn(async (path: string, init?: RequestInit) => {
        if (path === '/api/admin/domain-check-settings' && init?.method === 'PATCH') {
          attempt += 1;
          const body = JSON.parse(String(init.body)) as Record<string, unknown>;
          patchBodies.push(body);
          if (attempt === 1) {
            return Response.json(
              {
                success: false,
                error: 'conflict',
                code: VERSION_CONFLICT_CODE,
                data: { current_version: 3, latest: latestV3 },
              },
              { status: 409 }
            );
          }
          return success({ ...latestV3, version: 4, interval_minutes: Number(body.interval_minutes) });
        }
        if (path === '/api/admin/domain-check-settings') return success(initial);
        throw new Error(`Unexpected request: ${path}`);
      })
    );

    await act(async () => {
      root.render(
        <QueryClientProvider client={client}>
          <AdminDomainCheckSettingsPage />
        </QueryClientProvider>
      );
    });
    await settle();

    const intervalInput = container.querySelector<HTMLInputElement>(
      '[data-settings-field="interval_minutes"]'
    )!;
    setInputValue(intervalInput, '22');

    const clickSave = async () => {
      const btn = Array.from(
        container.querySelectorAll<HTMLButtonElement>('[data-settings-save-bar="true"] button')
      ).find((b) => b.textContent?.includes('保存'))!;
      await act(async () => {
        btn.click();
      });
      await settle();
    };

    await clickSave();
    const conflictPanel = container.querySelector('[data-settings-conflict="true"]');
    expect(conflictPanel).toBeTruthy();
    expect(conflictPanel?.textContent).toContain('v3');
    expect(intervalInput.value).toBe('22');

    const rebaseBtn = Array.from(conflictPanel!.querySelectorAll<HTMLButtonElement>('button')).find(
      (b) => b.textContent?.includes('基于最新继续保存草稿')
    )!;
    await act(async () => {
      rebaseBtn.click();
    });
    expect(container.querySelector('[data-settings-conflict="true"]')).toBeNull();

    await clickSave();
    expect(patchBodies.map((b) => b.expected_version)).toEqual([2, 3]);
  });
});
