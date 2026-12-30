import { QueryClient, QueryClientProvider } from '@tanstack/react-query';
import { createMemoryHistory } from '@tanstack/history';
import { act } from 'react';
import { createRoot, type Root } from 'react-dom/client';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { DraftForm } from '../features/batch-review/DraftForm';
import { TaskDetail } from '../features/batch-review/TaskDetail';
import {
  readBatchReviewReturnSearch,
  sanitizeBatchReviewReturnSearch,
} from '../features/batch-review/returnNavigation';
import { registerAppRouterBridge } from '../lib/routerBridge';
import { queryKeys } from '../lib/queryKeys';
import { resolvePageFromHash, useAppStore } from '../store';
import { BatchReviewPage } from './BatchReviewPage';

const base = '/api/batch-tasks';
const appBase = '/api/app/batch-tasks';
const a = 'a@example.test';
const b = 'b@example.test';
const date = '2026-12-18T10:00:00Z';
const first = { id: 11, revision: 3, email: a, expected: 'P-1', status: 'pending', problem: '' };
const second = {
  id: 12,
  revision: 5,
  email: b,
  expected: '',
  status: 'pending',
  problem: 'missing_expected',
};
const draft = {
  id: 1,
  name: '发货',
  mode: 'precise',
  status: 'draft',
  duration_minutes: 15,
  created_at: date,
  sender: '',
  subject: '',
  contains: '',
  total: 2,
  confirmed: 0,
  pending: 2,
  targets: [first, second],
};
const round = {
  id: 8,
  started_at: date,
  deadline: '2026-12-18T10:15:00Z',
  status: 'completed',
  total: 1,
  confirmed: 1,
};
const partial = {
  ...draft,
  status: 'partial',
  confirmed: 1,
  pending: 1,
  first_started_at: date,
  rounds: [round],
  targets: [{ ...first, status: 'confirmed', round_id: 8 }, second],
};
const done = {
  ...partial,
  status: 'completed',
  pending: 0,
  targets: [
    { ...first, status: 'confirmed', round_id: 8, message_available: false },
    { ...second, status: 'review', round_id: 9, problem: '' },
  ],
  rounds: [round, { ...round, id: 9, confirmed: 0 }],
};
const other = {
  ...done,
  id: 2,
  name: '第二份',
  mode: 'quick',
  targets: [{ ...first, email: 'other@example.test', status: 'missed', round_id: 10 }],
  total: 1,
  confirmed: 0,
};
const ok = (data: unknown) => Response.json({ success: true, data });
const fail = (error: string, status = 409) => Response.json({ success: false, error }, { status });
const summary = ({
  id,
  name,
  status,
  total,
  confirmed,
  pending,
  mode,
  created_at,
  duration_minutes,
}: typeof draft) => ({
  id,
  name,
  status,
  total,
  confirmed,
  pending,
  mode,
  created_at,
  duration_minutes,
});

const pageTasks = (
  items: ReturnType<typeof summary>[],
  opts?: { page?: number; per_page?: number; total?: number; total_pages?: number }
) => ({
  items,
  page: opts?.page ?? 1,
  per_page: opts?.per_page ?? 50,
  total: opts?.total ?? items.length,
  total_pages: opts?.total_pages ?? 1,
  summary: {
    total: opts?.total ?? items.length,
    draft: items.filter((item) => item.status === 'draft').length,
    partial: items.filter((item) => item.status === 'partial').length,
    running: items.filter((item) => item.status === 'running').length,
    checking: items.filter((item) => item.status === 'checking').length,
    completed: items.filter((item) => item.status === 'completed').length,
    stopped: items.filter((item) => item.status === 'stopped').length,
  },
});

const pageItems = (
  targets: Array<Record<string, unknown>>,
  opts?: { page?: number; per_page?: number; total?: number; total_pages?: number }
) => ({
  items: targets,
  page: opts?.page ?? 1,
  per_page: opts?.per_page ?? 50,
  total: opts?.total ?? targets.length,
  total_pages: opts?.total_pages ?? 1,
  summary: {
    total: opts?.total ?? targets.length,
    pending: targets.filter((t) => t.status === 'pending').length,
    waiting: targets.filter((t) => t.status === 'waiting').length,
    review: targets.filter((t) => t.status === 'review').length,
    confirmed: targets.filter((t) => t.status === 'confirmed').length,
    missed: targets.filter((t) => t.status === 'missed').length,
    incomplete: targets.filter((t) => t.status === 'incomplete').length,
    stopped: targets.filter((t) => t.status === 'stopped').length,
    corrected: targets.filter((t) => Boolean(t.corrected)).length,
  },
});

const isAppListUrl = (url: string) => url === appBase || url.startsWith(`${appBase}?`);
const isAppItemsUrl = (url: string) => /^\/api\/app\/batch-tasks\/\d+\/items(?:\?|$)/.test(url);

describe('batch review workspace', () => {
  let client: QueryClient;
  let root: Root;
  let container: HTMLElement;
  const calls: { url: string; method: string; body?: unknown; key: string | null }[] = [];
  let handle: (url: string, method: string) => Response | Promise<Response>;
  const writes = () => calls.filter((call) => call.method !== 'GET');
  const field = (name: string) =>
    document.querySelector<HTMLInputElement | HTMLTextAreaElement>(`[aria-label="${name}"]`)!;
  const button = (label: string, parent: ParentNode = document.body) =>
    Array.from(parent.querySelectorAll('button')).find(
      (el) => el.getAttribute('aria-label') === label || el.textContent?.trim() === label
    );
  async function until(check: () => boolean) {
    const deadline = Date.now() + 1800;
    while (!check() && Date.now() < deadline) {
      await act(async () => {
        await new Promise((resolve) => setTimeout(resolve, 8));
      });
    }
    expect(check()).toBe(true);
  }
  async function click(label: string, parent?: ParentNode) {
    await until(() => !!button(label, parent));
    const el = button(label, parent)!;
    expect(el.disabled, label).toBe(false);
    await act(async () => el.click());
  }
  async function fill(label: string, value: string) {
    const el = field(label);
    expect(el, label).toBeTruthy();
    await act(async () => {
      Object.getOwnPropertyDescriptor(Object.getPrototypeOf(el), 'value')!.set!.call(el, value);
      el.dispatchEvent(new Event('input', { bubbles: true }));
    });
  }
  async function render(emails?: string[], userId = 7) {
    await act(async () =>
      root.render(
        <QueryClientProvider client={client}>
          <BatchReviewPage userId={userId} initialEmails={emails} />
        </QueryClientProvider>
      )
    );
  }
  async function open(id = 1) {
    await click(`打开任务 #${id}`);
    await until(() => !!button('返回任务列表'));
  }
  async function confirm() {
    const dialog = document.querySelector('[role="alertdialog"]')!;
    expect(dialog).toBeTruthy();
    await click('确认', dialog);
  }

  beforeEach(() => {
    calls.length = 0;
    registerAppRouterBridge(null);
    sessionStorage.clear();
    localStorage.clear();
    vi.stubGlobal('IS_REACT_ACT_ENVIRONMENT', true);
    vi.stubGlobal('fetch', (url: string, init: RequestInit) => {
      const method = init.method ?? 'GET';
      calls.push({
        url,
        method,
        body: init.body ? JSON.parse(String(init.body)) : undefined,
        key: new Headers(init.headers).get('X-API-Key'),
      });
      return handle(url, method);
    });
    handle = (url) => {
      if (isAppListUrl(url)) return ok(pageTasks([summary(done), summary(other)]));
      if (isAppItemsUrl(url)) {
        const taskObj = url.includes('/2/items') ? other : done;
        return ok(pageItems(taskObj.targets));
      }
      return ok(url.endsWith('/2') ? other : done);
    };
    window.history.replaceState(null, '', '/app/batch-review');
    useAppStore.setState({ ...useAppStore.getInitialState(), language: 'zh-CN' });
    client = new QueryClient({
      defaultOptions: { queries: { retry: false }, mutations: { retry: false } },
    });
    container = document.createElement('div');
    document.body.appendChild(container);
    root = createRoot(container);
  });

  afterEach(() => {
    act(() => root.unmount());
    registerAppRouterBridge(null);
    client.clear();
    container.remove();
    sessionStorage.clear();
    window.history.replaceState(null, '', '/');
    vi.restoreAllMocks();
    vi.unstubAllGlobals();
  });

  it('routes to the workspace, blocks conflicting pasted values and previews without starting', async () => {
    expect(resolvePageFromHash('#/batch-review')).toEqual({ page: 'batch-review', unknown: false });
    let currentTask: typeof draft | typeof partial | typeof done = draft;
    handle = (url, method) => {
      if (isAppListUrl(url) && method === 'GET') return ok(pageTasks([]));
      if (isAppItemsUrl(url)) return ok(pageItems(currentTask.targets));
      return ok(currentTask);
    };
    await render();
    await click('新建任务');
    await fill('任务名称', ' 发货 ');
    await fill('时长（分钟）', '15');
    await fill('粘贴清单', `${a}\tP-1\n${a} P-2`);
    expect(container.textContent).toContain('地址重复');
    expect(button('保存并预览')?.disabled).toBe(true);
    expect(writes()).toHaveLength(0);
    await fill('粘贴清单', `${a}\tP-1\n${b}`);
    expect(container.textContent).toContain('人工确认');
    expect(container.textContent).toContain('未填预期值的地址不能启动');
    expect(container.textContent).toContain('完整发件地址');
    expect(container.textContent).toContain('纯文本正文');
    await click('保存并预览');
    await until(() => !!container.textContent?.includes('缺少预期值'));
    expect(writes()).toEqual([
      {
        url: base,
        method: 'POST',
        key: null,
        body: {
          name: '发货',
          mode: 'precise',
          duration_minutes: 15,
          targets: [{ email: a, expected: 'P-1' }, { email: b }],
        },
      },
    ]);
    expect(button('启动整批')?.disabled).toBe(true);
    await click('仅启动就绪项');
    expect(document.querySelector('[role="alertdialog"]')?.textContent).toContain('1');
    await click('取消', document.querySelector('[role="alertdialog"]')!);
    expect(writes()).toHaveLength(1);
    currentTask = partial;
    await click('仅启动就绪项');
    await confirm();
    await until(() => !!button('启动补充轮'));
    expect(writes()[1]).toMatchObject({ url: `${base}/1/start`, body: { split: true } });
    await until(() => field(`预期值 ${a}`) === null);
    await fill(`预期值 ${b}`, 'P-2');
    currentTask = done;
    await click('启动补充轮');
    await until(() => !!container.textContent?.includes('待人工核对'));
    expect(writes()[2]).toMatchObject({
      url: `${base}/1/start`,
      body: { split: false, targets: [{ email: b, expected: 'P-2' }] },
    });
    expect(writes()).toHaveLength(3);
  });

  it('selects across owner-only mailbox pages and does not silently expand the selection', async () => {
    handle = (url, method) => {
      if (url.startsWith('/api/mailboxes?')) {
        const params = new URL(url, location.origin).searchParams;
        const page = Number(params.get('page'));
        return ok({
          items: [{ id: page, email: page === 1 ? a : b }],
          page,
          total: 2,
          per_page: 1,
          total_pages: 2,
        });
      }
      if (isAppListUrl(url)) return ok(pageTasks([]));
      return method === 'POST' ? fail('duration is outside the allowed range', 400) : ok([]);
    };
    await render();
    await click('新建任务');
    await click('快速收信');
    await fill('任务名称', '核对');
    await fill('时长（分钟）', '5');
    await fill('主题', '出库');
    await click('选择已有邮箱');
    await until(() => !!field(`选择 ${a}`));
    await act(async () => field(`选择 ${a}`).click());
    await act(async () =>
      container.querySelector<HTMLButtonElement>('.pagination-btn:last-child')!.click()
    );
    await until(() => !!field(`选择 ${b}`));
    await fill('粘贴清单', `${b} B`);
    expect(button('保存并预览')?.disabled).toBe(true);
    expect(container.textContent).toContain('不在已选范围');
    await act(async () => field(`选择 ${b}`).click());
    await fill('粘贴清单', `${b} B\n${a} A`);
    await click('保存并预览');
    await until(() => !!container.textContent?.includes('duration is outside'));
    expect(field('粘贴清单').value).toBe(`${b} B\n${a} A`);
    expect(writes()[0].body).toEqual({
      name: '核对',
      mode: 'quick',
      duration_minutes: 5,
      subject: '出库',
      targets: [
        { email: a, expected: 'A' },
        { email: b, expected: 'B' },
      ],
    });
    expect(
      calls
        .filter(({ url }) => url.includes('mailboxes'))
        .every(({ url }) => url.includes('scope=own'))
    ).toBe(true);
    expect(
      calls.every(
        ({ url, key }) =>
          key === null &&
          (url.startsWith('/api/mailboxes?') || url === base || isAppListUrl(url))
      )
    ).toBe(true);
  });

  it('localizes validation and processing outcomes and keeps active rounds read-only', async () => {
    const problems = [
      'mailbox_unavailable',
      'missing_expected',
      'processing',
      'ambiguous',
      'evidence_unavailable',
      'check_timeout',
    ];
    const detailedTask = {
      ...done,
      status: 'running',
      total: 6,
      rounds: [round, { ...round, id: 9, status: 'checking' }],
      targets: problems.map((problem, index) => ({
        ...first,
        id: index + 1,
        problem,
        email: `row${index}@example.test`,
        status: 'review',
        round_id: index === 3 ? 8 : 9,
      })),
    };
    handle = (url) => {
      if (isAppListUrl(url)) return ok(pageTasks([summary(done)]));
      if (isAppItemsUrl(url)) return ok(pageItems(detailedTask.targets));
      return ok(detailedTask);
    };
    await render();
    await open();
    await until(() => !!container.textContent?.includes('row5@'));
    for (const message of [
      '邮箱不可用',
      '缺少预期值',
      '来信处理中',
      '需人工判定',
      '证据不可用',
      '补核超时',
    ]) {
      expect(container.textContent).toContain(message);
    }
    expect(button('核对 row0@example.test')).toBeUndefined();
    expect(button('核对 row3@example.test')).toBeTruthy();
    act(() => useAppStore.setState({ language: 'en-US' }));
    for (const message of [
      'Mailbox unavailable',
      'Missing expected value',
      'Processing mail',
      'Needs manual review',
      'Evidence unavailable',
      'Check timed out',
    ]) {
      expect(container.textContent).toContain(message);
    }
    expect(writes()).toHaveLength(0);
  });

  it('T14.1: DraftForm refresh/remount does not auto-submit and restores a blank form without resurrecting unsaved draft', async () => {
    const onBack = vi.fn();
    const onCreated = vi.fn();
    await act(async () => {
      root.render(
        <QueryClientProvider client={client}>
          <DraftForm userId={7} initialEmails={[]} onBack={onBack} onCreated={onCreated} />
        </QueryClientProvider>
      );
    });
    await fill('任务名称', '未保存草稿');
    await fill('时长（分钟）', '20');
    await fill('粘贴清单', `${a}\tCODE-1`);
    expect(writes()).toHaveLength(0);
    // 模拟刷新（卸载并重新挂载空白新建页）
    await act(async () => {
      root.render(null);
    });
    await act(async () => {
      root.render(
        <QueryClientProvider client={client}>
          <DraftForm userId={7} initialEmails={[]} onBack={onBack} onCreated={onCreated} />
        </QueryClientProvider>
      );
    });
    expect(field('任务名称').value).toBe('');
    expect(field('时长（分钟）').value).toBe('');
    expect(field('粘贴清单').value).toBe('');
    expect(writes()).toHaveLength(0);
    expect(onCreated).not.toHaveBeenCalled();
  });

  it('preselects receipt addresses, never submits on entry and clears the draft on identity change', async () => {
    await render([a, b]);
    expect(container.textContent).toContain(a);
    expect(container.textContent).toContain(b);
    expect(writes()).toHaveLength(0);
    await fill('任务名称', '未提交');
    await render(undefined, 8);
    expect(field('任务名称')).toBeNull();
    expect(container.textContent).not.toContain(a);
  });

  it('polls running and checking to completion, stops polling, and never starts again on its own', async () => {
    vi.useFakeTimers();
    try {
      let reads = 0;
      const ready = { ...draft, targets: [first, { ...second, expected: 'P-2', problem: '' }] };
      let currentDetail: typeof ready | typeof done = ready;
      handle = (url) => {
        if (isAppListUrl(url)) return ok(pageTasks([summary(ready)]));
        if (url.endsWith('/start')) {
          currentDetail = { ...ready, status: 'running' };
          return ok(currentDetail);
        }
        if (isAppItemsUrl(url)) return ok(pageItems(currentDetail.targets));
        reads += 1;
        currentDetail =
          reads === 1 ? ready : reads === 2 ? { ...ready, status: 'checking' } : done;
        return ok(currentDetail);
      };
      const advance = async (ms: number) =>
        act(async () => {
          await vi.advanceTimersByTimeAsync(ms);
        });
      await render();
      await advance(20);
      await act(async () => button('打开任务 #1')!.click());
      await advance(20);
      await act(async () => button('启动整批')!.click());
      await advance(20);
      expect(writes()[0]).toMatchObject({ url: `${base}/1/start`, body: { split: false } });
      await advance(15000);
      await advance(15000);
      expect(container.textContent).toContain('待人工核对');
      const completedReads = reads;
      await advance(30000);
      expect(completedReads).toBe(3);
      expect(reads).toBe(completedReads);
      expect(writes()).toHaveLength(1);
    } finally {
      vi.useRealTimers();
    }
  });

  it('rechecks an unavailable mailbox without creating it, then permits an all-blank manual round', async () => {
    let available = false;
    let currentTargets = [
      { ...first, expected: '' },
      { ...second, problem: 'mailbox_unavailable' },
    ];
    handle = (url, method) => {
      if (isAppListUrl(url)) return ok(pageTasks([summary(draft)]));
      if (method === 'POST') {
        currentTargets = done.targets;
        return ok(done);
      }
      if (isAppItemsUrl(url)) return ok(pageItems(currentTargets));
      currentTargets = [
        { ...first, expected: '' },
        { ...second, problem: available ? '' : 'mailbox_unavailable' },
      ];
      return ok({ ...draft, targets: currentTargets });
    };
    await render();
    await open();
    await until(() => !!button('启动整批'));
    expect(button('启动整批')?.disabled).toBe(true);
    available = true;
    await click('刷新');
    await until(() => button('启动整批')?.disabled === false);
    expect(writes()).toHaveLength(0);
    await click('启动整批');
    await until(() => !!container.textContent?.includes('已结束'));
    expect(writes()).toEqual([
      { url: `${base}/1/start`, method: 'POST', body: { split: false }, key: null },
    ]);
  });

  it('does not replay a start when the reply is lost and re-reads the original task', async () => {
    let started = false;
    const readyTask = { ...draft, targets: [first, { ...second, expected: 'P-2', problem: '' }] };
    handle = (url, method) => {
      if (isAppListUrl(url)) return ok(pageTasks([summary(draft)]));
      if (method === 'POST') {
        started = true;
        throw new TypeError('network');
      }
      if (isAppItemsUrl(url)) return ok(pageItems((started ? done : readyTask).targets));
      return ok(started ? done : readyTask);
    };
    await render();
    await open();
    await click('启动整批');
    await until(() => !!container.textContent?.includes('操作结果未确认'));
    expect(button('启动整批')?.disabled).toBe(true);
    await click('刷新');
    await until(() => !!container.textContent?.includes('待人工核对'));
    expect(writes()).toHaveLength(1);
    expect(calls.some((c) => c.url === `${base}/1`)).toBe(true);
  });

  it('shows incomplete and stopped separately and sends one stop only on confirmation', async () => {
    let stoppedTask: typeof done | null = null;
    const checkingTask = {
      ...done,
      status: 'checking',
      rounds: [round, { ...round, id: 9, status: 'checking' }],
    };
    handle = (url) => {
      if (isAppListUrl(url)) return ok(pageTasks([summary(draft)]));
      if (url.endsWith('/stop')) {
        stoppedTask = {
          ...done,
          status: 'stopped',
          targets: [
            { ...first, status: 'stopped', round_id: 8 },
            { ...second, status: 'incomplete', round_id: 8 },
          ],
        };
        return ok(stoppedTask);
      }
      if (isAppItemsUrl(url)) return ok(pageItems((stoppedTask ?? checkingTask).targets));
      return ok(stoppedTask ?? checkingTask);
    };
    await render();
    await open();
    await click('终止本轮');
    expect(writes()).toHaveLength(0);
    await confirm();
    await until(() => !!container.textContent?.includes('核对不完整'));
    expect(container.textContent).toContain('已终止');
    expect(writes()).toEqual([
      { url: `${base}/1/stop`, method: 'POST', body: { round_id: 9 }, key: null },
    ]);
  });

  it('binds confirmation to the round shown before a new round arrives', async () => {
    const running = { ...done, status: 'running', rounds: [{ ...round, status: 'running' }] };
    handle = (url, method) => {
      if (isAppListUrl(url)) return ok(pageTasks([summary(running)]));
      if (isAppItemsUrl(url)) return ok(pageItems(running.targets));
      return method === 'POST' ? fail('batch state changed') : ok(running);
    };
    await render();
    await open();
    await click('终止本轮');
    await act(async () => {
      client.setQueryData(['batch-tasks', 7, 1], {
        ...running,
        rounds: [round, { ...round, id: 9, status: 'running' }],
      });
    });
    await until(() => !!container.textContent?.includes('#9'));
    await confirm();
    await until(() => writes().length === 1);
    expect(writes()[0].body).toEqual({ round_id: 8 });
    await until(() => !!document.querySelector('[role="alert"]'));
  });

  it('does not adopt a newer target revision while editing a correction', async () => {
    handle = (url, method) => {
      if (isAppListUrl(url)) return ok(pageTasks([summary(done)]));
      if (isAppItemsUrl(url)) return ok(pageItems(done.targets));
      if (url.includes('/candidates')) return ok([]);
      return method === 'POST' ? fail('version conflict') : ok(done);
    };
    await render();
    await open();
    await click(`核对 ${a}`);
    await fill('更正原因', '误判');
    await act(async () => {
      client.setQueryData(['batch-tasks', 7, 1], {
        ...done,
        name: '新快照',
        targets: [{ ...done.targets[0], revision: 4 }, done.targets[1]],
      });
    });
    await until(() => !!container.textContent?.includes('新快照'));
    await click('撤回确认');
    await until(() => writes().length === 1);
    expect(writes()[0].body).toEqual({ target_id: 11, revision: 3, message_id: '', reason: '误判' });
    await until(() => !!document.querySelector('[role="alert"]'));
    expect(button('撤回确认')?.disabled).toBe(true);
    expect(document.body.textContent).toContain('核对状态已变化，请刷新后重新核对。');
  });

  it('uses only session candidates and preserves the original result after confirmation and withdrawal', async () => {
    let corrected = false;
    const currentSnapshot = () => ({
      ...done,
      confirmed: corrected ? 2 : 1,
      targets: [
        done.targets[0],
        {
          ...done.targets[1],
          revision: corrected ? 6 : 5,
          status: corrected ? 'confirmed' : 'review',
          original_status: 'review',
          corrected,
        },
      ],
      corrections: corrected
        ? [{ target_id: 12, reason: '编号相符', action: 'confirm', created_at: date }]
        : [],
    });
    handle = (url, method) => {
      if (isAppListUrl(url)) return ok(pageTasks([summary(done)]));
      if (url.includes('/candidates'))
        return ok([
          { id: 'm2', subject: '包裹通知', from_address: 'sender@example.test', accepted_at: date },
        ]);
      if (method === 'POST') corrected = !corrected;
      const snap = currentSnapshot();
      if (isAppItemsUrl(url)) return ok(pageItems(snap.targets));
      return ok(snap);
    };
    await render();
    await open();
    await click(`核对 ${b}`);
    await until(() => !!document.body.textContent?.includes('包裹通知'));
    expect(calls.some((c) => c.url === `${base}/1/candidates?target_id=12`)).toBe(true);
    await act(async () => document.querySelector<HTMLInputElement>('input[type="radio"]')!.click());
    expect(button('确认此信')?.disabled).toBe(true);
    await fill('更正原因', '编号相符');
    await click('确认此信');
    await until(() => !!container.textContent?.includes('已更正'));
    expect(container.textContent).toContain('原信已不可用');
    expect(container.textContent).toContain('编号相符');
    expect(container.textContent).toContain('原结论');
    await click(`核对 ${b}`);
    await fill('更正原因', '撤销误判');
    await click('撤回确认');
    await until(() => writes().length === 2);
    expect(writes().map(({ url, body }) => [url, body])).toEqual([
      [`${base}/1/correct`, { target_id: 12, revision: 5, message_id: 'm2', reason: '编号相符' }],
      [`${base}/1/correct`, { target_id: 12, revision: 6, message_id: '', reason: '撤销误判' }],
    ]);
    expect(calls.some(({ url }) => /\/emails|\/results/.test(url))).toBe(false);
  });

  it('replaces evidence directly without first withdrawing the old result', async () => {
    handle = (url) => {
      if (isAppListUrl(url)) return ok(pageTasks([summary(done)]));
      if (isAppItemsUrl(url)) return ok(pageItems(done.targets));
      if (url.includes('/candidates'))
        return ok([
          {
            id: 'replacement',
            subject: '更正通知',
            from_address: 'shop@example.test',
            accepted_at: date,
          },
        ]);
      return ok(done);
    };
    await render();
    await open();
    await click(`核对 ${a}`);
    await until(() => !!document.querySelector('input[type="radio"]'));
    await act(async () => document.querySelector<HTMLInputElement>('input[type="radio"]')!.click());
    await fill('更正原因', '复核');
    await click('替换证据');
    await until(() => !document.querySelector('[role="dialog"]'));
    expect(writes()).toEqual([
      {
        url: `${base}/1/correct`,
        method: 'POST',
        key: null,
        body: { target_id: 11, revision: 3, message_id: 'replacement', reason: '复核' },
      },
    ]);
  });

  it('discards a late task response, does not offer quick corrections, and reuses only addresses', async () => {
    let resolve!: (data: Response) => void;
    const delayed = new Promise<Response>((doneResolve) => {
      resolve = doneResolve;
    });
    handle = (url) => {
      if (isAppListUrl(url)) return ok(pageTasks([summary(done), summary(other)]));
      if (isAppItemsUrl(url)) {
        return ok(pageItems(url.includes('/2/items') ? other.targets : done.targets));
      }
      return url.endsWith('/1') ? delayed : ok(other);
    };
    await render();
    await open();
    await click('返回任务列表');
    await open(2);
    await until(() => !!container.textContent?.includes('other@example.test'));
    await act(async () => resolve(ok(done)));
    expect(container.textContent).not.toContain(a);
    expect(button('核对 other@example.test')).toBeUndefined();
    await click('复用地址');
    expect(container.textContent).toContain('other@example.test');
    expect(field('粘贴清单').value).toBe('');
    expect(field('任务名称').value).toBe('');
    expect(writes()).toHaveLength(0);
  });

  it('never caches a one-time grant, revokes just that key and deletes only the specified task', async () => {
    const value = crypto.randomUUID();
    let hasKey = false;
    handle = (url, method) => {
      if (isAppListUrl(url)) return ok(pageTasks([summary(done)]));
      if (isAppItemsUrl(url)) return ok(pageItems(done.targets));
      if (url.endsWith('/key')) {
        hasKey = true;
        return ok({ key_id: 17, plain_key: value });
      }
      if (method === 'DELETE') {
        hasKey = false;
        return ok({ ok: true });
      }
      return ok({ ...done, keys: hasKey ? [{ id: 17, name: '对账' }] : [] });
    };
    await render();
    await open();
    await click('只读授权');
    await fill('授权名称', '对账');
    await click('生成只读密钥');
    await until(
      () => field('一次性密钥')?.value === value && !field('一次性密钥').closest('[hidden]')
    );
    expect(
      JSON.stringify(
        client
          .getQueryCache()
          .getAll()
          .map((q) => q.state)
      ).includes(value)
    ).toBe(false);
    expect(
      JSON.stringify(
        client
          .getMutationCache()
          .getAll()
          .map((m) => m.state)
      ).includes(value)
    ).toBe(false);
    expect(JSON.stringify([localStorage, sessionStorage]).includes(value)).toBe(false);
    await click('我已保存');
    expect(field('一次性密钥')?.value ?? '').toBe('');
    await click('撤销授权 #17');
    await confirm();
    await until(() => !button('撤销授权 #17'));
    await click('删除任务');
    await confirm();
    await until(() => !!button('新建任务'));
    expect(writes().map(({ method, url, body }) => [method, url, body])).toEqual([
      ['POST', `${base}/1/key`, { name: '对账' }],
      ['DELETE', `${base}/1/key/17`, undefined],
      ['DELETE', `${base}/1`, undefined],
    ]);
  });

  it('T14.1: renders server-paginated W05 list with Q7 privacy search, filters, 50/200/500 pagination, and dash stats while loading', async () => {
    let resolveList!: (res: Response) => void;
    const pendingList = new Promise<Response>((resolve) => {
      resolveList = resolve;
    });
    const third = {
      ...draft,
      id: 3,
      name: '紧急补发',
      mode: 'quick' as const,
      status: 'running' as const,
      created_at: '2026-12-19T12:00:00Z',
      total: 5,
      confirmed: 5,
      pending: 0,
    };
    let firstLoad = true;
    handle = (url) => {
      if (isAppListUrl(url)) {
        if (firstLoad) {
          firstLoad = false;
          return pendingList;
        }
        const params = new URL(url, window.location.origin).searchParams;
        const all = [summary(done), summary(other), summary(third)];
        const filtered = all.filter((item) => {
          const st = params.get('status');
          const md = params.get('mode');
          const q = (params.get('q') ?? '').trim().toLowerCase();
          if (st && item.status !== st) return false;
          if (md && item.mode !== md) return false;
          if (q && !item.name.toLowerCase().includes(q) && !`#${item.id}`.includes(q)) return false;
          return true;
        });
        return ok(pageTasks(filtered, { per_page: Number(params.get('per_page') || 50) }));
      }
      if (isAppItemsUrl(url)) return ok(pageItems(done.targets));
      return ok(done);
    };

    await render();
    // 加载态下统计胶囊显式显示「—」，绝不冒充 0
    expect(container.querySelector('[data-stat-key="total"] .dwb-stat-value')?.textContent).toBe('—');
    expect(container.querySelector('[data-stats-unavailable="true"]')).not.toBeNull();

    await act(async () => resolveList(ok(pageTasks([summary(done), summary(other), summary(third)]))));
    await until(() => container.querySelectorAll('tbody .batch-task-row').length === 3);

    expect(container.querySelector('[data-stat-key="total"] .dwb-stat-value')?.textContent).toBe('3');
    expect(container.querySelector('[data-stat-key="in_progress"] .dwb-stat-value')?.textContent).toBe('1');
    expect(container.querySelector('[data-stat-key="completed"] .dwb-stat-value')?.textContent).toBe('2');

    // 工具栏右上固定「新建任务」CTA
    expect(container.querySelector('.dwb-toolbar-right')?.textContent).toContain('新建任务');

    // Q7 手动提交搜索：输入后不立即查询，点击搜索后才发 q=，且地址栏仅写 has_q=1 不暴露明文词
    const searchInput = container.querySelector<HTMLInputElement>('.dwb-search-input')!;
    await act(async () => {
      Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, 'value')!.set!.call(
        searchInput,
        '紧急补发'
      );
      searchInput.dispatchEvent(new Event('input', { bubbles: true }));
    });
    expect(calls.some((c) => c.url.includes('q='))).toBe(false);
    await act(async () => {
      container.querySelector<HTMLButtonElement>('[data-search-submit="true"]')!.click();
    });
    await until(() => container.querySelectorAll('tbody .batch-task-row').length === 1);
    expect(window.location.search).toContain('has_q=1');
    expect(window.location.search).not.toContain('紧急补发');
    expect(calls.some((c) => c.url.includes('q=%E7%B4%A7%E6%80%A5%E8%A1%A5%E5%8F%91'))).toBe(true);

    // 切换每页条数 50 -> 200
    const perPageBtn = container.querySelector<HTMLButtonElement>(
      'nav.pagination .pagination-page-size-select button'
    )!;
    expect(perPageBtn).not.toBeNull();
    await act(async () => perPageBtn.click());
    const options = Array.from(document.querySelectorAll<HTMLElement>('[role="option"]'));
    expect(options.map((o) => o.textContent?.trim())).toEqual(['50', '200', '500']);
    const opt200 = options.find((o) => o.textContent?.trim() === '200')!;
    await act(async () => opt200.click());
    await until(() => calls.some((c) => c.url.includes('per_page=200')));
    expect(window.location.search).toContain('pageSize=200');
  });

  it('T14.1: opening D02 from W05 and clicking Back restores list filters via history.back() without storing free-text keywords', async () => {
    const history = createMemoryHistory({
      initialEntries: ['/app/batch-review?status=completed&mode=quick&pageSize=200&has_q=1'],
    });
    const backSpy = vi.spyOn(history, 'back');
    registerAppRouterBridge({
      history,
      navigateHref: (href, options) => {
        if (options?.replace) {
          history.replace(href, options.state, { ignoreBlocker: options.ignoreBlocker });
        } else {
          history.push(href, options?.state, { ignoreBlocker: options?.ignoreBlocker });
        }
        history.flush();
      },
    });

    window.history.replaceState(
      null,
      '',
      '/app/batch-review?status=completed&mode=quick&pageSize=200&has_q=1'
    );
    await render();
    await until(() => container.querySelectorAll('.batch-task-row').length > 0);

    // 从列表点击打开任务 #1 → 路由跳至 /app/batch-review/1 且 history.state 带返回标记
    await click('打开任务 #1');
    expect(history.location.pathname).toBe('/app/batch-review/1');
    expect((history.location.state as { fromBatchReviewList?: boolean })?.fromBatchReviewList).toBe(
      true
    );
    // sessionStorage 兜底只存脱敏结构化 query，绝不含 q / has_q
    const saved = readBatchReviewReturnSearch(7);
    expect(saved).toContain('status=completed');
    expect(saved).toContain('mode=quick');
    expect(saved).not.toContain('has_q');
    expect(sanitizeBatchReviewReturnSearch('?status=draft&q=secret&has_q=1&mode=quick')).toBe(
      '?status=draft&mode=quick'
    );

    // 挂载 D02 TaskDetail 并点击「返回任务列表」→ 优先执行 history.back() 恢复原始列表 URL 与历史项
    const onBack = vi.fn();
    await act(async () => {
      root.render(
        <QueryClientProvider client={client}>
          <TaskDetail userId={7} id={1} onBack={onBack} onReuse={vi.fn()} />
        </QueryClientProvider>
      );
    });
    await until(() => !!button('返回任务列表'));
    await click('返回任务列表');

    expect(backSpy).toHaveBeenCalledOnce();
    expect(history.location.pathname).toBe('/app/batch-review');
    expect(history.location.search).toBe('?status=completed&mode=quick&pageSize=200&has_q=1');
    expect(onBack).not.toHaveBeenCalled();
  });

  it('T14.1: D02 ResultList uses server pagination and filters from GET /api/app/batch-tasks/:id/items without auto-mutating', async () => {
    window.history.replaceState(null, '', '/app/batch-review/1');
    handle = (url) => {
      if (isAppItemsUrl(url)) {
        const params = new URL(url, window.location.origin).searchParams;
        const statusParam = params.get('status');
        const qParam = (params.get('q') ?? '').trim().toLowerCase();
        const filtered = done.targets.filter((row) => {
          if (statusParam && row.status !== statusParam) return false;
          if (qParam && !row.email.toLowerCase().includes(qParam)) return false;
          return true;
        });
        return ok(pageItems(filtered, { per_page: Number(params.get('per_page') || 50) }));
      }
      return ok(done);
    };

    await act(async () => {
      root.render(
        <QueryClientProvider client={client}>
          <TaskDetail userId={7} id={1} onBack={vi.fn()} onReuse={vi.fn()} />
        </QueryClientProvider>
      );
    });
    await until(() => container.textContent?.includes(a) === true);
    expect(container.textContent).toContain(b);
    expect(writes()).toHaveLength(0);

    // 逐址结果分页器支持 50/200/500
    const perPageBtn = container.querySelector<HTMLButtonElement>(
      'nav.pagination .pagination-page-size-select button'
    )!;
    expect(perPageBtn).not.toBeNull();
    await act(async () => perPageBtn.click());
    const options = Array.from(document.querySelectorAll<HTMLElement>('[role="option"]'));
    expect(options.map((o) => o.textContent?.trim())).toEqual(['50', '200', '500']);
    await act(async () => perPageBtn.click());

    // 在逐址结果工具栏提交 Q7 搜索
    const searchInput = container.querySelector<HTMLInputElement>('.dwb-search-input')!;
    await act(async () => {
      Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, 'value')!.set!.call(searchInput, b);
      searchInput.dispatchEvent(new Event('input', { bubbles: true }));
    });
    await act(async () => {
      container.querySelector<HTMLButtonElement>('[data-search-submit="true"]')!.click();
    });
    await until(() => !container.textContent?.includes(a) && Boolean(container.textContent?.includes(b)));
    expect(container.textContent).toContain(b);
    expect(window.location.search).toContain('has_q=1');
    expect(window.location.search).not.toContain(b);
    expect(writes()).toHaveLength(0);
  });

  it('T16: D02 app_batch_results allows personal session export without admin permissions, binds task_id, excludes expected and hidden columns, and supports xlsx/csv/history', async () => {
    window.history.replaceState(null, '', '/app/batch-review/1');
    client.setQueryData(queryKeys.me, {
      installed: true,
      user: { id: 7, role: 'user', enabled: true, admin_permissions: [] },
    });

    handle = (url, method) => {
      if (isAppItemsUrl(url)) return ok(pageItems(done.targets));
      if (url === '/api/app/exports' && method === 'POST') {
        return Response.json(
          {
            success: true,
            data: {
              task_ref: 'app_export_1',
              export_id: 'exp-br-1',
              accepted_at: date,
              row_count: done.targets.length,
              status: 'queued',
            },
          },
          { status: 202 }
        );
      }
      if (url.startsWith('/api/app/exports?')) {
        return ok({ items: [], page: 1, per_page: 20, total: 0, total_pages: 1 });
      }
      return ok(done);
    };

    await act(async () => {
      root.render(
        <QueryClientProvider client={client}>
          <TaskDetail userId={7} id={1} onBack={vi.fn()} onReuse={vi.fn()} />
        </QueryClientProvider>
      );
    });
    await until(() => container.textContent?.includes(a) === true);

    // 个人普通用户（无任何管理权限）可见工具栏导出按钮，且预期值列虽在界面展示但绝不进入导出列
    const toolbarSplit = container.querySelector('[data-export-split="toolbar"]');
    expect(toolbarSplit).not.toBeNull();
    expect(container.textContent).toContain('P-1');

    // 在视图菜单隐藏「说明」列
    const viewTrigger = container.querySelector<HTMLButtonElement>('.data-table-view-trigger')!;
    expect(viewTrigger).toBeTruthy();
    await act(async () => {
      viewTrigger.click();
    });
    const problemCheckbox = Array.from(
      document.querySelectorAll<HTMLInputElement>('.data-table-view-menu input[type="checkbox"]')
    ).find((input) => input.closest('label')?.textContent?.includes('说明'));
    expect(problemCheckbox).toBeTruthy();
    await act(async () => {
      problemCheckbox!.click();
    });
    await act(async () => {
      viewTrigger.click();
    });

    // 输入未提交搜索草稿词，严禁出现在导出 filters 中
    const searchInput = container.querySelector<HTMLInputElement>('.dwb-search-input')!;
    await act(async () => {
      Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, 'value')!.set!.call(
        searchInput,
        'draft-never-export'
      );
      searchInput.dispatchEvent(new Event('input', { bubbles: true }));
    });

    // 工具栏主点直接提交 .xlsx
    await act(async () => {
      container
        .querySelector<HTMLButtonElement>('[data-export-split="toolbar"] [data-export-primary="true"]')!
        .click();
    });
    await until(() => calls.filter((c) => c.url === '/api/app/exports').length === 1);

    const xlsxCall = calls.find((c) => c.url === '/api/app/exports')!;
    expect(xlsxCall.method).toBe('POST');
    expect(xlsxCall.body).toMatchObject({
      resource: 'app_batch_results',
      scope_mode: 'matching',
      format: 'xlsx',
      filters: { task_id: 1 },
      page: 1,
      per_page: 50,
      sort: 'id',
      direction: 'asc',
      columns: ['email', 'status', 'original_status', 'round_id', 'corrected', 'message_available'],
    });
    const xlsxBody = xlsxCall.body as Record<string, unknown>;
    expect(xlsxBody.columns).not.toContain('expected');
    expect(xlsxBody.columns).not.toContain('problem');
    expect(xlsxBody.columns).not.toContain('select');
    expect(xlsxBody.columns).not.toContain('actions');
    expect('selected_ids' in xlsxBody).toBe(false);
    expect((xlsxBody.filters as Record<string, unknown>).q).toBeUndefined();

    // 下拉选择 .csv
    const menuTrigger = container.querySelector<HTMLButtonElement>(
      '[data-export-split="toolbar"] [data-export-menu-trigger="true"]'
    )!;
    await act(async () => {
      menuTrigger.click();
    });
    await act(async () => {
      document.body.querySelector<HTMLButtonElement>('[data-export-format="csv"]')!.click();
    });
    await until(() => calls.filter((c) => c.url === '/api/app/exports').length === 2);

    const csvCall = calls.filter((c) => c.url === '/api/app/exports')[1];
    expect(csvCall.body).toMatchObject({
      resource: 'app_batch_results',
      scope_mode: 'matching',
      format: 'csv',
      filters: { task_id: 1 },
      columns: ['email', 'status', 'original_status', 'round_id', 'corrected', 'message_available'],
    });
    expect((csvCall.body as Record<string, unknown>).columns).not.toContain('expected');

    // 下拉打开导出记录抽屉并请求本人视角 /api/app/exports
    await act(async () => {
      menuTrigger.click();
    });
    await act(async () => {
      document.body.querySelector<HTMLButtonElement>('[data-export-history="true"]')!.click();
    });
    await until(() => document.body.querySelector('[data-export-history-drawer="app"]') !== null);
    expect(
      calls.some(
        (c) => c.method === 'GET' && c.url.startsWith('/api/app/exports?') && c.url.includes('resource=app_batch_results')
      )
    ).toBe(true);

    // 停用账号会话后立即隐藏导出入口
    act(() => {
      client.setQueryData(queryKeys.me, {
        installed: true,
        user: { id: 7, role: 'user', enabled: false, admin_permissions: [] },
      });
    });
    await until(() => container.querySelector('[data-export-split="toolbar"]') === null);
  });

  it('T16: D02 app_batch_results exports selected_ids with task_id via BulkActionDock', async () => {
    window.history.replaceState(null, '', '/app/batch-review/1');
    client.setQueryData(queryKeys.me, {
      installed: true,
      user: { id: 7, role: 'user', enabled: true, admin_permissions: [] },
    });

    handle = (url, method) => {
      if (isAppItemsUrl(url)) return ok(pageItems(done.targets));
      if (url === '/api/app/exports' && method === 'POST') {
        return Response.json(
          {
            success: true,
            data: {
              task_ref: 'app_export_2',
              export_id: 'exp-br-2',
              accepted_at: date,
              row_count: 1,
              status: 'queued',
            },
          },
          { status: 202 }
        );
      }
      return ok(done);
    };

    await act(async () => {
      root.render(
        <QueryClientProvider client={client}>
          <TaskDetail userId={7} id={1} onBack={vi.fn()} onReuse={vi.fn()} />
        </QueryClientProvider>
      );
    });
    await until(() => container.textContent?.includes(a) === true);

    const rowCheckbox = container.querySelector<HTMLInputElement>(
      `tbody input[type="checkbox"][aria-label*="${a}"]`
    )!;
    expect(rowCheckbox).toBeTruthy();
    await act(async () => {
      rowCheckbox.click();
    });
    await until(() => container.querySelector('.bulk-dock') !== null);
    expect(container.querySelector('.bulk-dock-count-num')?.textContent).toBe('1');

    const dockPrimary = container.querySelector<HTMLButtonElement>(
      '[data-export-split="dock"] [data-export-primary="true"]'
    )!;
    await act(async () => {
      dockPrimary.click();
    });
    await until(() => calls.filter((c) => c.url === '/api/app/exports').length === 1);

    const selectedCall = calls.find((c) => c.url === '/api/app/exports')!;
    expect(selectedCall.body).toMatchObject({
      resource: 'app_batch_results',
      scope_mode: 'selected',
      selected_ids: ['11'],
      filters: { task_id: 1 },
      format: 'xlsx',
      columns: [
        'email',
        'status',
        'original_status',
        'problem',
        'round_id',
        'corrected',
        'message_available',
      ],
    });
    expect((selectedCall.body as Record<string, unknown>).columns).not.toContain('expected');
  });

  it('T16: D02 disables export button when zero results match or when all exportable columns are hidden', async () => {
    window.history.replaceState(null, '', '/app/batch-review/1');
    client.setQueryData(queryKeys.me, {
      installed: true,
      user: { id: 7, role: 'user', enabled: true, admin_permissions: [] },
    });

    // 1. 零匹配禁用
    handle = (url) => {
      if (isAppItemsUrl(url)) return ok(pageItems([], { total: 0 }));
      return ok(done);
    };
    await act(async () => {
      root.render(
        <QueryClientProvider client={client}>
          <TaskDetail userId={7} id={1} onBack={vi.fn()} onReuse={vi.fn()} />
        </QueryClientProvider>
      );
    });
    await until(() => container.querySelector('[data-export-split="toolbar"]') !== null);
    const primaryZero = container.querySelector<HTMLButtonElement>(
      '[data-export-split="toolbar"] [data-export-primary="true"]'
    )!;
    expect(primaryZero.disabled).toBe(true);

    // 2. 全部可导出业务列隐藏（即使非导出列 expected 仍可见）时强制禁用按钮且不发请求
    handle = (url) => {
      if (isAppItemsUrl(url)) return ok(pageItems(done.targets));
      return ok(done);
    };
    await act(async () => {
      client.clear();
      client.setQueryData(queryKeys.me, {
        installed: true,
        user: { id: 7, role: 'user', enabled: true, admin_permissions: [] },
      });
      root.render(
        <QueryClientProvider client={client}>
          <TaskDetail userId={7} id={1} onBack={vi.fn()} onReuse={vi.fn()} />
        </QueryClientProvider>
      );
    });
    await until(() => container.textContent?.includes(a) === true);

    const viewTrigger = container.querySelector<HTMLButtonElement>('.data-table-view-trigger')!;
    await act(async () => {
      viewTrigger.click();
    });
    const exportableLabels = ['目标地址', '状态', '原结论', '说明', '轮次', '更正', '原信状态'];
    for (const label of exportableLabels) {
      const toggle = Array.from(
        document.querySelectorAll<HTMLInputElement>('.data-table-view-menu input[type="checkbox"]')
      ).find((input) => input.closest('label')?.textContent?.trim().startsWith(label));
      expect(toggle, label).toBeTruthy();
      await act(async () => {
        toggle!.click();
      });
    }
    await act(async () => {
      viewTrigger.click();
    });

    const primaryNoCols = container.querySelector<HTMLButtonElement>(
      '[data-export-split="toolbar"] [data-export-primary="true"]'
    )!;
    expect(primaryNoCols.disabled).toBe(true);
    expect(primaryNoCols.title).toContain('可见业务列');
    expect(calls.some((c) => c.url === '/api/app/exports')).toBe(false);
  });
});
