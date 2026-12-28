import { QueryClient, QueryClientProvider } from '@tanstack/react-query';
import { act } from 'react';
import { createRoot, type Root } from 'react-dom/client';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { resolvePageFromHash, useAppStore } from '../store';
import { BatchReviewPage } from './BatchReviewPage';

const base = '/api/batch-tasks';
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
    const deadline = Date.now() + 1600;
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
    handle = (url) =>
      url === base ? ok([summary(done), summary(other)]) : ok(url.endsWith('/2') ? other : done);
    window.history.replaceState(null, '', '/#/batch-review');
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
    client.clear();
    container.remove();
    window.history.replaceState(null, '', '/');
    vi.restoreAllMocks();
    vi.unstubAllGlobals();
  });

  it('routes to the workspace, blocks conflicting pasted values and previews without starting', async () => {
    expect(resolvePageFromHash('#/batch-review')).toEqual({ page: 'batch-review', unknown: false });
    handle = (url, method) => (url === base && method === 'GET' ? ok([]) : ok(draft));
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
    handle = () => ok(partial);
    await click('仅启动就绪项');
    await confirm();
    await until(() => !!button('启动补充轮'));
    expect(writes()[1]).toMatchObject({ url: `${base}/1/start`, body: { split: true } });
    expect(field(`预期值 ${a}`)).toBeNull();
    await fill(`预期值 ${b}`, 'P-2');
    handle = () => ok(done);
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
        ({ url, key }) => key === null && (url.startsWith('/api/mailboxes?') || url === base)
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
    handle = (url) =>
      url === base
        ? ok([summary(done)])
        : ok({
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
          });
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
      handle = (url) => {
        if (url === base) return ok([summary(ready)]);
        if (url.endsWith('/start')) return ok({ ...ready, status: 'running' });
        reads += 1;
        return ok(reads === 1 ? ready : reads === 2 ? { ...ready, status: 'checking' } : done);
      };
      const advance = async (ms: number) =>
        act(async () => {
          await vi.advanceTimersByTimeAsync(ms);
        });
      await render();
      await advance(10);
      await act(async () => button('打开任务 #1')!.click());
      await advance(10);
      await act(async () => button('启动整批')!.click());
      await advance(10);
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
    handle = (url, method) => {
      if (url === base) return ok([summary(draft)]);
      if (method === 'POST') return ok(done);
      return ok({
        ...draft,
        targets: [
          { ...first, expected: '' },
          { ...second, problem: available ? '' : 'mailbox_unavailable' },
        ],
      });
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
    handle = (url, method) => {
      if (url === base) return ok([summary(draft)]);
      if (method === 'POST') {
        started = true;
        throw new TypeError('network');
      }
      return ok(
        started ? done : { ...draft, targets: [first, { ...second, expected: 'P-2', problem: '' }] }
      );
    };
    await render();
    await open();
    await click('启动整批');
    await until(() => !!container.textContent?.includes('操作结果未确认'));
    expect(button('启动整批')?.disabled).toBe(true);
    await click('刷新');
    await until(() => !!container.textContent?.includes('待人工核对'));
    expect(writes()).toHaveLength(1);
    expect(calls.at(-1)?.url).toBe(`${base}/1`);
  });

  it('shows incomplete and stopped separately and sends one stop only on confirmation', async () => {
    handle = (url) => {
      if (url === base) return ok([summary(draft)]);
      if (url.endsWith('/stop'))
        return ok({
          ...done,
          status: 'stopped',
          targets: [
            { ...first, status: 'stopped', round_id: 8 },
            { ...second, status: 'incomplete', round_id: 8 },
          ],
        });
      return ok({
        ...done,
        status: 'checking',
        rounds: [round, { ...round, id: 9, status: 'checking' }],
      });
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
      if (url === base) return ok([summary(running)]);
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
      if (url === base) return ok([summary(done)]);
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
    handle = (url, method) => {
      if (url === base) return ok([summary(done)]);
      if (url.includes('/candidates'))
        return ok([
          { id: 'm2', subject: '包裹通知', from_address: 'sender@example.test', accepted_at: date },
        ]);
      if (method === 'POST') corrected = !corrected;
      return ok({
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
    };
    await render();
    await open();
    await click(`核对 ${b}`);
    await until(() => !!document.body.textContent?.includes('包裹通知'));
    expect(calls.at(-1)?.url).toBe(`${base}/1/candidates?target_id=12`);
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
      if (url === base) return ok([summary(done)]);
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
    const delayed = new Promise<Response>((done) => {
      resolve = done;
    });
    handle = (url) =>
      url === base ? ok([summary(done), summary(other)]) : url.endsWith('/1') ? delayed : ok(other);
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
      if (url === base) return ok([summary(done)]);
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

  it('renders read-only stat pills on list and detail without fabricating zeros while loading', async () => {
    let resolveList!: (res: Response) => void;
    const pendingList = new Promise<Response>((resolve) => {
      resolveList = resolve;
    });
    handle = (url) => (url === base ? pendingList : ok(done));
    await render();
    expect(container.querySelector('.batch-stat-pills')).toBeNull();
    await act(async () => resolveList(ok([summary(done), summary({ ...partial, id: 3 })])));
    await until(() => container.querySelectorAll('.batch-stat-pill').length === 4);
    const listPills = Array.from(container.querySelectorAll('.batch-stat-pill'));
    expect(listPills.every((el) => el.tagName !== 'BUTTON' && !el.hasAttribute('aria-pressed'))).toBe(true);
    expect(container.querySelector('.batch-stat-pills')?.textContent).toContain('全部任务2');
    expect(container.querySelector('.batch-stat-pills')?.textContent).toContain('进行中1');
    expect(container.querySelector('.batch-stat-pills')?.textContent).toContain('已完成1');
    expect(container.querySelector('.batch-stat-pills')?.textContent).toContain('草稿0');
    await open(1);
    await until(() => container.querySelectorAll('.batch-stat-pill').length === 4);
    const detailPills = Array.from(container.querySelectorAll('.batch-stat-pill'));
    expect(detailPills.every((el) => el.tagName !== 'BUTTON' && !el.hasAttribute('aria-pressed'))).toBe(true);
    expect(container.querySelector('.batch-stat-pills')?.textContent).toContain('总地址2');
    expect(container.querySelector('.batch-stat-pills')?.textContent).toContain('已确认1');
    expect(container.querySelector('.batch-stat-pills')?.textContent).toContain('需人工 / 异常1');
  });

  it('places the primary create CTA in toolbar right and supports search, filters, sorting and empty states', async () => {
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
    handle = (url) => (url === base ? ok([summary(done), summary(other), summary(third)]) : ok(done));
    await render();
    await until(() => container.querySelectorAll('.batch-task-row').length === 3);

    // 页头无主按钮，主 CTA 统一位于工具栏右上侧
    expect(container.querySelector('.ui-page-header-actions')).toBeNull();
    const toolbarRight = container.querySelector('.console-list-toolbar-right');
    expect(toolbarRight?.textContent).toContain('新建任务');

    // 搜索按名称和 #ID 过滤，并动态显示重置按钮
    expect(container.querySelector('.console-toolbar-reset')).toBeNull();
    await fill('搜索核对任务', '#3');
    expect(container.querySelectorAll('.batch-task-row')).toHaveLength(1);
    expect(container.textContent).toContain('紧急补发');
    expect(container.textContent).toContain('已匹配 1 / 3');
    expect(container.querySelector('.console-toolbar-reset')).toBeTruthy();

    // 无匹配结果时展示筛选空态与重置按钮
    await fill('搜索核对任务', '不存在的任务');
    expect(container.querySelectorAll('.batch-task-row')).toHaveLength(0);
    expect(container.textContent).toContain('没有符合筛选条件的核对任务');
    await click('重置', container.querySelector('.empty-state')!);
    expect(container.querySelectorAll('.batch-task-row')).toHaveLength(3);
    expect(container.querySelector('.console-toolbar-reset')).toBeNull();

    // 按模式筛选（快速收信）
    await click('按模式筛选任务');
    const quickOption = Array.from(document.querySelectorAll('[role="option"]')).find(
      (el) => el.textContent?.trim() === '快速收信'
    ) as HTMLElement | undefined;
    expect(quickOption).toBeTruthy();
    await act(async () => quickOption!.click());
    expect(container.querySelectorAll('.batch-task-row')).toHaveLength(2);
    expect(container.textContent).not.toContain('发货 #1');

    // 按进度排序：紧急补发 (5/5=100%) 应排在 第二份 (0/1=0%) 之前
    await click('任务排序方式');
    const progressOption = Array.from(document.querySelectorAll('[role="option"]')).find(
      (el) => el.textContent?.trim() === '按进度排序'
    ) as HTMLElement | undefined;
    expect(progressOption).toBeTruthy();
    await act(async () => progressOption!.click());
    const orderedRows = Array.from(container.querySelectorAll('.batch-task-row')).map((el) =>
      el.getAttribute('aria-label')
    );
    expect(orderedRows).toEqual(['打开任务 #3', '打开任务 #2']);

    // 空列表时展示解释文案，工具栏已有「新建任务」故空态不重复放主 CTA
    handle = () => ok([]);
    await click('刷新');
    await until(() => !!container.textContent?.includes('还没有核对任务'));
    expect(container.textContent).toContain('任务专用只读 API');
    expect(container.querySelector('.empty-state-action')).toBeNull();
    await click('新建任务');
    await until(() => !!field('任务名称'));
    // 进入新建草稿视图后页头不再重复显示列表主 CTA
    expect(container.querySelector('.ui-page-header-actions')).toBeNull();
  });
});
