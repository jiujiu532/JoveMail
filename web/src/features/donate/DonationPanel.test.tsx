import { QueryClient, QueryClientProvider } from '@tanstack/react-query';
import { act } from 'react';
import { createRoot, type Root } from 'react-dom/client';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { useAppStore } from '../../store';
import { drawDonateReward } from './api';
import { DonationPanel } from './DonationPanel';
import type { DonateMe } from './types';

const ME_FIXTURE: DonateMe = {
  account: {
    stage: 'junior',
    factor_bps: 10000,
    growth_days: 5,
    bonus_days: 0,
    draws_available: 3,
    growing: true
  },
  donate_blocked: false,
  donate_exit_count: 0,
  min_stay_days: 7,
  commitment_days: 30,
  repair_days: 7,
  violation_days: 90,
  exit_limit: 3,
  machine_json: JSON.stringify({
    levels: [{ days: 0, name: '初级', factor_bps: 10000 }],
    prizes: [{ id: 'p1', kind: 'balance', weight: 1, cents: 100 }]
  }),
  dns: {
    mx: { priority: 10, value: 'mail.example.test.' }
  },
  violations: [],
  ledgers: [],
  history: [],
  last_draw: undefined
};

describe('DonationPanel draw request_id idempotency', () => {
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
    vi.useRealTimers();
    vi.unstubAllGlobals();
  });

  it('drawDonateReward sends { request_id } in POST /api/donate-rewards/draws body', async () => {
    const fetcher = vi.fn(async () =>
      Response.json({
        success: true,
        data: { prize: { id: 'p1', kind: 'balance', weight: 1 }, prize_kind: 'balance', granted: true, draws_available: 2 }
      })
    );
    vi.stubGlobal('fetch', fetcher);

    await drawDonateReward('0123456789abcdef0123456789abcdef');
    expect(fetcher).toHaveBeenCalledOnce();
    const [url, init] = fetcher.mock.calls[0] as unknown as [string, RequestInit];
    expect(url).toBe('/api/donate-rewards/draws');
    expect(init.method).toBe('POST');
    expect(JSON.parse(String(init.body))).toEqual({
      request_id: '0123456789abcdef0123456789abcdef'
    });
  });

  it('keeps the same request_id when retrying a failed draw click, and rotates request_id after success', async () => {
    vi.useFakeTimers();
    const drawBodies: Array<{ request_id?: string }> = [];
    let attempt = 0;

    const fetcher = vi.fn(async (url: string, init?: RequestInit) => {
      if (url === '/api/donate-rewards/draws') {
        attempt += 1;
        drawBodies.push(JSON.parse(String(init?.body || '{}')));
        if (attempt === 1) {
          return Response.json({ success: false, error: 'upstream timeout' }, { status: 502 });
        }
        return Response.json({
          success: true,
          data: {
            prize: { id: 'p1', kind: 'balance', weight: 1, cents: 100 },
            prize_kind: 'balance',
            granted: true,
            draws_available: Math.max(0, 3 - (attempt - 1))
          }
        });
      }
      throw new Error(`Unexpected ${url}`);
    });
    vi.stubGlobal('fetch', fetcher);

    await act(async () => {
      root.render(
        <QueryClientProvider client={client}>
          <DonationPanel me={ME_FIXTURE} onLeave={vi.fn()} />
        </QueryClientProvider>
      );
    });

    const lever = () => container.querySelector<HTMLButtonElement>('.donate-slot-lever')!;

    // 第 1 次点击失败（502）
    await act(async () => {
      lever().click();
      await Promise.resolve();
    });
    await act(async () => {
      vi.advanceTimersByTime(800);
    });

    // 同一次意图的重试复用相同的 request_id（防重复发奖）
    await act(async () => {
      lever().click();
      await Promise.resolve();
    });
    await act(async () => {
      vi.advanceTimersByTime(800);
    });

    // 成功后开启新一轮抽奖，生成新的 request_id
    await act(async () => {
      lever().click();
      await Promise.resolve();
    });
    await act(async () => {
      vi.advanceTimersByTime(800);
    });

    expect(drawBodies).toHaveLength(3);
    expect(drawBodies[0].request_id).toMatch(/^[a-f0-9]{32}$/);
    expect(drawBodies[1].request_id).toBe(drawBodies[0].request_id);
    expect(drawBodies[2].request_id).toMatch(/^[a-f0-9]{32}$/);
    expect(drawBodies[2].request_id).not.toBe(drawBodies[0].request_id);
  });

  it('preserves the second draw request_id when a stale donate.me refetch from the first draw arrives mid-flight', async () => {
    vi.useFakeTimers();
    const drawBodies: Array<{ request_id?: string }> = [];
    let attempt = 0;
    let rejectSecondDraw: ((reason?: unknown) => void) | null = null;

    const fetcher = vi.fn(async (url: string, init?: RequestInit) => {
      if (url === '/api/donate-rewards/draws') {
        attempt += 1;
        drawBodies.push(JSON.parse(String(init?.body || '{}')));
        if (attempt === 1) {
          return Response.json({
            success: true,
            data: {
              draw_id: 101,
              prize_id: 'p1',
              prize: { id: 'p1', kind: 'balance', weight: 1, cents: 100 },
              prize_kind: 'balance',
              granted: true,
              draws_available: 2,
              stage: 'junior',
              growth_days: 5
            }
          });
        }
        if (attempt === 2) {
          return new Promise<Response>((_resolve, reject) => {
            rejectSecondDraw = reject;
          });
        }
        return Response.json({
          success: true,
          data: {
            draw_id: 102,
            prize_id: 'p1',
            prize: { id: 'p1', kind: 'balance', weight: 1, cents: 100 },
            prize_kind: 'balance',
            granted: true,
            draws_available: 1,
            stage: 'junior',
            growth_days: 5
          }
        });
      }
      throw new Error(`Unexpected ${url}`);
    });
    vi.stubGlobal('fetch', fetcher);

    const onLeave = vi.fn();
    const renderPanel = async (me: DonateMe) => {
      await act(async () => {
        root.render(
          <QueryClientProvider client={client}>
            <DonationPanel me={me} onLeave={onLeave} />
          </QueryClientProvider>
        );
      });
    };

    await renderPanel(ME_FIXTURE);
    const lever = () => container.querySelector<HTMLButtonElement>('.donate-slot-lever')!;

    // 1. 第 1 次抽奖成功返回 draw_id=101，但 donate.me 刷新尚未到达（props 仍无 last_draw）
    await act(async () => {
      lever().click();
      await Promise.resolve();
    });
    await act(async () => {
      vi.advanceTimersByTime(800);
    });

    // 2. 在 donate.me 返回前立即发起第 2 次抽奖，此时第 2 次请求正在飞行中
    await act(async () => {
      lever().click();
      await Promise.resolve();
    });
    expect(drawBodies).toHaveLength(2);
    expect(drawBodies[1].request_id).toMatch(/^[a-f0-9]{32}$/);
    expect(drawBodies[1].request_id).not.toBe(drawBodies[0].request_id);

    // 3. 第 1 次抽奖触发的 donate.me 迟到返回（draw_id=101）
    await renderPanel({
      ...ME_FIXTURE,
      account: { ...ME_FIXTURE.account, draws_available: 2 },
      last_draw: {
        draw_id: 101,
        payload_json: JSON.stringify({ id: 'p1', kind: 'balance', weight: 1, cents: 100 }),
        created_at: '2026-12-20T00:00:00Z'
      }
    });

    // 4. 第 2 次抽奖网络超时失败
    expect(rejectSecondDraw).not.toBeNull();
    await act(async () => {
      rejectSecondDraw!(new TypeError('network timeout'));
      await Promise.resolve();
    });
    await act(async () => {
      vi.advanceTimersByTime(800);
    });

    // 5. 重试第 2 次抽奖：必须沿用第 2 次的 request_id，绝不可被迟到的 draw_id=101 清空
    await act(async () => {
      lever().click();
      await Promise.resolve();
    });
    await act(async () => {
      vi.advanceTimersByTime(800);
    });

    expect(drawBodies).toHaveLength(3);
    expect(drawBodies[2].request_id).toBe(drawBodies[1].request_id);
  });
});
