import { QueryClient, QueryClientProvider } from '@tanstack/react-query';
import { act } from 'react';
import { createRoot, type Root } from 'react-dom/client';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type { PlanDTO } from '../../../api';
import { queryKeys } from '../../../lib/queryKeys';
import { useAppStore } from '../../../store';
import { AdminCdkPage } from './AdminCdkPage';

const ok = (data: unknown) => Response.json({ success: true, data });

async function flush() {
  await act(async () => {
    await new Promise((resolve) => setTimeout(resolve, 0));
  });
}

function findButton(label: string, parent: ParentNode = document): HTMLButtonElement {
  const target = Array.from(parent.querySelectorAll('button')).find(
    (node) => node.textContent?.trim() === label
  );
  if (!target) throw new Error(`Missing button "${label}"`);
  return target;
}

describe('AdminCdkPage plan benefit lock', () => {
  let root: Root;
  let container: HTMLDivElement;
  let client: QueryClient;

  beforeEach(() => {
    vi.stubGlobal('IS_REACT_ACT_ENVIRONMENT', true);
    useAppStore.setState({ language: 'zh-CN' });
    container = document.createElement('div');
    document.body.appendChild(container);
    root = createRoot(container);
    client = new QueryClient({
      defaultOptions: { queries: { retry: false }, mutations: { retry: false } }
    });
  });

  afterEach(() => {
    act(() => root.unmount());
    container.remove();
    client.clear();
    vi.unstubAllGlobals();
  });

  it('excludes free plan from dropdown, locks submit while plans are refreshing after 409, and sends refreshed expected_benefit_id', async () => {
    let benefitId = 21;
    let versionNo = 2;
    let plansFetchCount = 0;
    let resolveDeferredPlans: ((res: Response) => void) | null = null;
    const submitted: Record<string, unknown>[] = [];

    const buildPlansResponse = () => {
      const freePlan: PlanDTO = {
        id: 1,
        code: 'free',
        name: 'Free',
        sort_order: 0,
        is_active: true,
        price_monthly_cents: 0,
        price_quarterly_cents: 0,
        price_yearly_cents: 0,
        quota_json: '{}',
        duration_days: 0,
        current_benefit_id: 1,
        current_benefit_version_no: 1
      };
      const proPlan: PlanDTO = {
        id: 3,
        code: 'pro',
        name: 'Pro',
        sort_order: 1,
        is_active: true,
        price_monthly_cents: 1990,
        price_quarterly_cents: 5373,
        price_yearly_cents: 16716,
        quota_json: '{}',
        duration_days: 30,
        current_benefit_id: benefitId,
        current_benefit_version_no: versionNo
      };
      return ok({ plans: [freePlan, proPlan] });
    };

    const fetcher = vi.fn(async (url: string, init?: RequestInit) => {
      if (url.startsWith('/api/admin/cdks?')) {
        return ok({ items: [], page: 1, per_page: 20, total: 0, total_pages: 1 });
      }
      if (url === '/api/admin/plans') {
        plansFetchCount += 1;
        if (plansFetchCount === 2) {
          return new Promise<Response>((resolve) => {
            resolveDeferredPlans = resolve;
          });
        }
        return buildPlansResponse();
      }
      if (url === '/api/admin/cdks' && init?.method === 'POST') {
        const body = JSON.parse(String(init.body || '{}'));
        submitted.push(body);
        if (body.expected_benefit_id === 21) {
          benefitId = 22;
          versionNo = 3;
          return Response.json(
            { success: false, error: 'benefit version conflict', code: 'VERSION_CONFLICT' },
            { status: 409 }
          );
        }
        return ok({
          items: [
            {
              id: 9,
              prefix: 'JM-CDK',
              code: 'JM-CDK-FULL-CODE',
              type: 'plan',
              status: 'active',
              redeem_count: 0,
              max_uses: 100,
              created_at: '2026-12-20T00:00:00Z'
            }
          ]
        });
      }
      throw new Error(`Unexpected ${url}`);
    });
    vi.stubGlobal('fetch', fetcher);

    const invalidateSpy = vi.spyOn(client, 'invalidateQueries');

    await act(async () => {
      root.render(
        <QueryClientProvider client={client}>
          <AdminCdkPage />
        </QueryClientProvider>
      );
    });
    await flush();

    // 打开签发弹窗，切换为「套餐」类型
    await act(async () => findButton('发放兑换码').click());
    await flush();

    const dialog = document.querySelector('[role="dialog"]')!;
    act(() => findButton('套餐', dialog).click());
    act(() => dialog.querySelector<HTMLButtonElement>('[aria-label="套餐"]')!.click());

    // 套餐下拉必须排除 code === 'free' 的免费档
    const options = Array.from(document.querySelectorAll<HTMLButtonElement>('[role="option"]'));
    expect(options.map((node) => node.textContent)).not.toContain('Free · V1');
    expect(options.some((node) => node.textContent?.toLowerCase().includes('free'))).toBe(false);
    act(() => options.find((node) => node.textContent?.includes('Pro · V2'))!.click());

    expect(dialog.textContent).toContain('待锁定权益版本：V2 · #21');

    // 第一次提交携带 expected_benefit_id=21 -> 遇 409 触发刷新，刷新期间提交按钮必须禁用
    const submitBtn = () => dialog.querySelector<HTMLButtonElement>('button[type="submit"]')!;
    await act(async () => submitBtn().click());
    await flush();

    expect(submitted).toHaveLength(1);
    expect(submitted[0]).toEqual({
      type: 'plan',
      payload: { plan_id: 3, duration_days: 30 },
      expected_benefit_id: 21,
      max_uses: 100,
      count: 1
    });
    expect(invalidateSpy).toHaveBeenCalledWith({ queryKey: queryKeys.plans });
    expect(invalidateSpy).toHaveBeenCalledWith({ queryKey: queryKeys.admin.plansRoot });
    expect(dialog.querySelector('[role="alert"]')?.textContent).toContain('套餐权益版本已更新');
    expect(submitBtn().disabled).toBe(true);

    // 刷新挂起期间连点提交不得发出旧 expected_benefit_id
    await act(async () => submitBtn().click());
    await flush();
    expect(submitted).toHaveLength(1);

    // 完成套餐列表刷新后按钮解锁，显示最新权益版本 V3 · #22
    expect(resolveDeferredPlans).not.toBeNull();
    await act(async () => {
      resolveDeferredPlans!(buildPlansResponse());
    });
    await flush();

    expect(submitBtn().disabled).toBe(false);
    expect(dialog.textContent).toContain('待锁定权益版本：V3 · #22');

    // 重新确认后使用刷新后的 expected_benefit_id=22 提交成功
    await act(async () => submitBtn().click());
    await flush();

    expect(submitted).toHaveLength(2);
    expect(submitted[1]).toMatchObject({
      type: 'plan',
      payload: { plan_id: 3, duration_days: 30 },
      expected_benefit_id: 22
    });
    expect(dialog.querySelector<HTMLInputElement>('.created-key-value')?.value).toBe('JM-CDK-FULL-CODE');
  });

  it('does not include expected_benefit_id when issuing balance CDKs', async () => {
    const submitted: Record<string, unknown>[] = [];
    vi.stubGlobal('fetch', vi.fn(async (url: string, init?: RequestInit) => {
      if (url.startsWith('/api/admin/cdks?')) {
        return ok({ items: [], page: 1, per_page: 20, total: 0, total_pages: 1 });
      }
      if (url === '/api/admin/plans') {
        return ok({ plans: [] });
      }
      if (url === '/api/admin/cdks' && init?.method === 'POST') {
        submitted.push(JSON.parse(String(init.body || '{}')));
        return ok({
          items: [
            {
              id: 10,
              prefix: 'JM-BAL',
              code: 'JM-BAL-FULL-CODE',
              type: 'balance',
              status: 'active',
              redeem_count: 0,
              max_uses: 100,
              created_at: '2026-12-20T00:00:00Z'
            }
          ]
        });
      }
      throw new Error(`Unexpected ${url}`);
    }));

    await act(async () => {
      root.render(
        <QueryClientProvider client={client}>
          <AdminCdkPage />
        </QueryClientProvider>
      );
    });
    await flush();

    await act(async () => findButton('发放兑换码').click());
    await flush();

    const dialog = document.querySelector('[role="dialog"]')!;
    await act(async () => dialog.querySelector<HTMLButtonElement>('button[type="submit"]')!.click());
    await flush();

    expect(submitted).toHaveLength(1);
    expect(submitted[0]).toEqual({
      type: 'balance',
      payload: { cents: 100 },
      max_uses: 100,
      count: 1
    });
    expect(submitted[0]).not.toHaveProperty('expected_benefit_id');
  });
});
