import { describe, expect, it } from 'vitest';
import {
  isActiveTaskStatus,
  isTerminalTaskStatus,
  mergeTaskDetail,
  mergeTaskPageWithEvent,
  mergeTaskPageWithIncoming,
  mergeTaskPageWithSnapshot,
  mergeTaskSummary,
  resolveDeltaStopRequested,
} from './taskMerge';
import type {
  ConsoleTaskDetail,
  ConsoleTaskPage,
  ConsoleTaskSummary,
  TaskStreamDeltaEvent,
  TaskStreamSnapshotEvent,
} from './types';

function makeTask(overrides: Partial<ConsoleTaskSummary> = {}): ConsoleTaskSummary {
  return {
    task_ref: 'app_remote_refresh_101',
    side: 'app',
    kind: 'remote_refresh',
    source_id: 101,
    title: 'Outlook 批量刷新 #101',
    family: 'outlook',
    origin: 'manual',
    status: 'running',
    source_status: 'running',
    revision: 5,
    stop_requested: false,
    total: 20,
    processed: 8,
    succeeded: 7,
    failed: 1,
    skipped: 0,
    unknown: 0,
    progress_percent: 40,
    detail_path: '/app/external-accounts',
    available_actions: ['view_detail', 'stop'],
    accepted_at: '2026-12-28T08:00:00Z',
    started_at: '2026-12-28T08:00:05Z',
    finished_at: null,
    updated_at: '2026-12-28T08:01:00Z',
    ...overrides,
  };
}

function makePage(items: ConsoleTaskSummary[]): ConsoleTaskPage {
  return {
    items,
    page: 1,
    per_page: 50,
    total: 120,
    total_pages: 3,
    summary: {
      total: 120,
      active: 10,
      completed: 95,
      attention: 10,
      stopped: 5,
    },
  };
}

describe('taskMerge', () => {
  it('classifies terminal and active statuses accurately', () => {
    for (const status of ['completed', 'failed', 'stopped', 'expired']) {
      expect(isTerminalTaskStatus(status)).toBe(true);
      expect(isActiveTaskStatus(status)).toBe(false);
    }
    for (const status of ['queued', 'running', 'waiting_worker']) {
      expect(isActiveTaskStatus(status)).toBe(true);
      expect(isTerminalTaskStatus(status)).toBe(false);
    }
    expect(isTerminalTaskStatus('partial')).toBe(false);
    expect(isActiveTaskStatus('partial')).toBe(false);
  });

  it('drops stale updates with lower revision without regressing state', () => {
    const prev = makeTask({
      revision: 8,
      status: 'completed',
      processed: 20,
      succeeded: 20,
      progress_percent: 100,
      available_actions: ['view_detail'],
    });
    const stale = makeTask({
      revision: 7,
      status: 'running',
      processed: 12,
      succeeded: 12,
      progress_percent: 60,
      available_actions: ['view_detail', 'stop'],
    });

    const merged = mergeTaskSummary(prev, stale);
    expect(merged).toBe(prev);
    expect(merged.revision).toBe(8);
    expect(merged.status).toBe('completed');
    expect(merged.processed).toBe(20);
  });

  it('prefers terminal status over active status at the same revision', () => {
    const terminalPrev = makeTask({
      revision: 6,
      status: 'stopped',
      stop_requested: true,
      available_actions: ['view_detail'],
    });
    const lateActiveSameRev = makeTask({
      revision: 6,
      status: 'running',
      stop_requested: false,
      available_actions: ['view_detail', 'stop'],
      updated_at: '2026-12-28T08:02:00Z',
    });

    const keptTerminal = mergeTaskSummary(terminalPrev, lateActiveSameRev);
    expect(keptTerminal.status).toBe('stopped');
    expect(keptTerminal.stop_requested).toBe(true);
    expect(keptTerminal.available_actions).toEqual(['view_detail']);

    // 反向：同 revision 下活跃态收到终态时立即晋升终态
    const activePrev = makeTask({
      revision: 6,
      status: 'waiting_worker',
      stop_requested: false,
      available_actions: ['view_detail', 'stop'],
    });
    const nextTerminal = makeTask({
      revision: 6,
      status: 'failed',
      stop_requested: false,
      available_actions: ['view_detail'],
    });

    const promoted = mergeTaskSummary(activePrev, nextTerminal);
    expect(promoted.status).toBe('failed');
    expect(promoted.available_actions).toEqual(['view_detail']);
  });

  it('never reverts stop_requested from true back to false', () => {
    const prev = makeTask({
      revision: 5,
      status: 'running',
      stop_requested: true,
      available_actions: ['view_detail'],
    });
    const incomingSameRev = makeTask({
      revision: 5,
      status: 'running',
      stop_requested: false,
      processed: 15,
      updated_at: '2026-12-28T08:03:00Z',
      available_actions: ['view_detail', 'stop'],
    });

    const merged = mergeTaskSummary(prev, incomingSameRev);
    expect(merged.stop_requested).toBe(true);
    expect(merged.available_actions).toEqual(['view_detail']);
    expect(merged.processed).toBe(15);
  });

  it('strictly isolates different task_ref values', () => {
    const taskA = makeTask({ task_ref: 'app_remote_refresh_1', revision: 3, status: 'queued' });
    const taskB = makeTask({
      task_ref: 'app_remote_refresh_2',
      revision: 99,
      status: 'completed',
    });

    const merged = mergeTaskSummary(taskA, taskB);
    expect(merged).toBe(taskA);
    expect(merged.task_ref).toBe('app_remote_refresh_1');
    expect(merged.revision).toBe(3);
  });

  it('merges delta events into a task page monotonically and signals refetch only when needed', () => {
    const initial = makePage([
      makeTask({
        task_ref: 'app_remote_refresh_101',
        revision: 5,
        status: 'running',
        available_actions: ['view_detail', 'stop'],
      }),
    ]);

    // 迟到事件（revision 更低）：丢弃且不触发补读
    const staleDelta: TaskStreamDeltaEvent = {
      side: 'app',
      task_ref: 'app_remote_refresh_101',
      kind: 'remote_refresh',
      revision: 4,
      status: 'queued',
    };
    const staleRes = mergeTaskPageWithEvent(initial, staleDelta);
    expect(staleRes.updated).toBe(false);
    expect(staleRes.needsRefetch).toBe(false);
    expect(staleRes.page).toBe(initial);

    // 推进到终态事件：原地更新并标记需要补读以同步服务端计数与 summary
    const terminalDelta: TaskStreamDeltaEvent = {
      side: 'app',
      task_ref: 'app_remote_refresh_101',
      kind: 'remote_refresh',
      revision: 6,
      status: 'completed',
    };
    const nextRes = mergeTaskPageWithEvent(initial, terminalDelta);
    expect(nextRes.updated).toBe(true);
    expect(nextRes.needsRefetch).toBe(true);
    expect(nextRes.page.items[0].status).toBe('completed');
    expect(nextRes.page.items[0].revision).toBe(6);
    expect(nextRes.page.items[0].available_actions).toEqual(['view_detail']);

    // 终态后同 revision 迟到 running 事件：绝不倒退
    const lateSameRevDelta: TaskStreamDeltaEvent = {
      side: 'app',
      task_ref: 'app_remote_refresh_101',
      kind: 'remote_refresh',
      revision: 6,
      status: 'running',
    };
    const guardedRes = mergeTaskPageWithEvent(nextRes.page, lateSameRevDelta);
    expect(guardedRes.updated).toBe(false);
    expect(guardedRes.needsRefetch).toBe(false);
    expect(guardedRes.page.items[0].status).toBe('completed');

    // 不在当前页的 task_ref：不污染当前页行，标记 needsRefetch
    const unknownRowRes = mergeTaskPageWithEvent(initial, {
      side: 'app',
      task_ref: 'app_remote_import_999',
      kind: 'remote_import',
      revision: 1,
      status: 'running',
    });
    expect(unknownRowRes.updated).toBe(false);
    expect(unknownRowRes.needsRefetch).toBe(true);
    expect(unknownRowRes.page.items).toHaveLength(1);
  });

  it('merges snapshot items monotonically without overwriting filtered page summary', () => {
    const page = makePage([
      makeTask({
        task_ref: 'app_remote_refresh_101',
        revision: 4,
        status: 'running',
        processed: 4,
      }),
    ]);

    const snapshot: TaskStreamSnapshotEvent = {
      side: 'app',
      server_time: '2026-12-28T08:05:00Z',
      summary: { total: 999, active: 2, completed: 997, attention: 0, stopped: 0 },
      items: [
        makeTask({
          task_ref: 'app_remote_refresh_101',
          revision: 6,
          status: 'running',
          processed: 14,
          progress_percent: 70,
        }),
      ],
    };

    const res = mergeTaskPageWithSnapshot(page, snapshot);
    expect(res.updated).toBe(true);
    expect(res.page.items[0].revision).toBe(6);
    expect(res.page.items[0].processed).toBe(14);
    // 保留原筛选页的 summary，不被未筛选的全量 snapshot 覆盖
    expect(res.page.summary.total).toBe(120);
  });

  it('prevents detail responses with stale revision from overriding newer detail state', () => {
    const newer: ConsoleTaskDetail = {
      ...makeTask({ revision: 9, status: 'stopped', stop_requested: true, available_actions: ['view_detail'] }),
      detail: { concurrency: 10 },
    };
    const stale: ConsoleTaskDetail = {
      ...makeTask({ revision: 8, status: 'running', stop_requested: false, available_actions: ['view_detail', 'stop'] }),
      detail: { concurrency: 5 },
    };
    const merged = mergeTaskDetail(newer, stale);
    expect(merged).toBe(newer);
  });

  it('R2-H1: merges incoming list page with cached rows monotonically while preserving server pagination and summary', () => {
    const prevPage = makePage([
      makeTask({
        task_ref: 'app_remote_refresh_101',
        revision: 7,
        status: 'completed',
        processed: 20,
        succeeded: 20,
        progress_percent: 100,
        available_actions: ['view_detail'],
      }),
    ]);

    const staleIncomingPage: ConsoleTaskPage = {
      items: [
        makeTask({
          task_ref: 'app_remote_refresh_101',
          revision: 4,
          status: 'running',
          processed: 8,
          succeeded: 8,
          progress_percent: 40,
          available_actions: ['view_detail', 'stop'],
        }),
        makeTask({
          task_ref: 'app_remote_import_202',
          kind: 'remote_import',
          source_id: 202,
          revision: 1,
          status: 'queued',
        }),
      ],
      page: 2,
      per_page: 50,
      total: 121,
      total_pages: 3,
      summary: {
        total: 121,
        active: 11,
        completed: 95,
        attention: 10,
        stopped: 5,
      },
    };

    const merged = mergeTaskPageWithIncoming(prevPage, staleIncomingPage);
    expect(merged.page).toBe(2);
    expect(merged.total).toBe(121);
    expect(merged.summary.total).toBe(121);
    expect(merged.items).toHaveLength(2);
    expect(merged.items[0].revision).toBe(7);
    expect(merged.items[0].status).toBe('completed');
    expect(merged.items[0].available_actions).toEqual(['view_detail']);
    expect(merged.items[1].task_ref).toBe('app_remote_import_202');
  });

  it('R2-M2: keeps prev.detail when prev wins at the same revision (partial vs active, newer updated_at, or higher processed)', () => {
    // 1. prev 为 partial、next 为活跃态 running：保留 prev.detail
    const prevPartial: ConsoleTaskDetail = {
      ...makeTask({
        revision: 6,
        status: 'partial',
        processed: 10,
        updated_at: '2026-12-28T08:02:00Z',
      }),
      detail: { marker: 'partial-detail' },
    };
    const nextRunning: ConsoleTaskDetail = {
      ...makeTask({
        revision: 6,
        status: 'running',
        processed: 10,
        updated_at: '2026-12-28T08:03:00Z',
      }),
      detail: { marker: 'stale-running-detail' },
    };
    const mergedPartial = mergeTaskDetail(prevPartial, nextRunning);
    expect(mergedPartial.status).toBe('partial');
    expect(mergedPartial.detail).toEqual({ marker: 'partial-detail' });

    // 2. 同 revision 且同状态，但 next.updated_at < prev.updated_at：保留 prev.detail
    const prevNewerTime: ConsoleTaskDetail = {
      ...makeTask({
        revision: 6,
        status: 'running',
        processed: 12,
        updated_at: '2026-12-28T08:05:00Z',
      }),
      detail: { marker: 'newer-time-detail' },
    };
    const nextOlderTime: ConsoleTaskDetail = {
      ...makeTask({
        revision: 6,
        status: 'running',
        processed: 12,
        updated_at: '2026-12-28T08:04:00Z',
      }),
      detail: { marker: 'older-time-detail' },
    };
    const mergedTime = mergeTaskDetail(prevNewerTime, nextOlderTime);
    expect(mergedTime.updated_at).toBe('2026-12-28T08:05:00Z');
    expect(mergedTime.detail).toEqual({ marker: 'newer-time-detail' });

    // 3. 同 revision 且同 updated_at，但 next.processed < prev.processed：保留 prev.detail
    const prevHigherProcessed: ConsoleTaskDetail = {
      ...makeTask({
        revision: 6,
        status: 'running',
        processed: 15,
        updated_at: '2026-12-28T08:05:00Z',
      }),
      detail: { marker: 'higher-processed-detail' },
    };
    const nextLowerProcessed: ConsoleTaskDetail = {
      ...makeTask({
        revision: 6,
        status: 'running',
        processed: 9,
        updated_at: '2026-12-28T08:05:00Z',
      }),
      detail: { marker: 'lower-processed-detail' },
    };
    const mergedProcessed = mergeTaskDetail(prevHigherProcessed, nextLowerProcessed);
    expect(mergedProcessed.processed).toBe(15);
    expect(mergedProcessed.detail).toEqual({ marker: 'higher-processed-detail' });
  });

  it('R2-M2: clears sticky stop_requested when batch_review starts a new active round via lightweight delta', () => {
    const stoppedBatch = makeTask({
      task_ref: 'app_batch_review_33',
      kind: 'batch_review',
      source_id: 33,
      revision: 5,
      status: 'stopped',
      stop_requested: true,
      available_actions: ['view_detail'],
    });
    const page = makePage([stoppedBatch]);

    // 新轮次通过轻量 delta 到达（更高 revision 且为活跃态 running，stop_requested 未置位）
    const newRoundDelta: TaskStreamDeltaEvent = {
      side: 'app',
      task_ref: 'app_batch_review_33',
      kind: 'batch_review',
      revision: 6,
      status: 'running',
    };
    const res = mergeTaskPageWithEvent(page, newRoundDelta);
    expect(res.updated).toBe(true);
    expect(res.needsRefetch).toBe(true);
    expect(res.page.items[0].revision).toBe(6);
    expect(res.page.items[0].status).toBe('running');
    expect(res.page.items[0].stop_requested).toBe(false);

    // 若新轮 delta 显式携带 stop_requested: true 则保留 true
    expect(
      resolveDeltaStopRequested(stoppedBatch, {
        revision: 6,
        status: 'running',
        stop_requested: true,
      })
    ).toBe(true);

    // 非 batch_review（如 remote_refresh）在活跃态下 stop_requested 依然保持单调不可回退
    const stoppingRefresh = makeTask({
      task_ref: 'app_remote_refresh_101',
      kind: 'remote_refresh',
      revision: 5,
      status: 'running',
      stop_requested: true,
      available_actions: ['view_detail'],
    });
    const refreshRes = mergeTaskPageWithEvent(makePage([stoppingRefresh]), {
      side: 'app',
      task_ref: 'app_remote_refresh_101',
      kind: 'remote_refresh',
      revision: 6,
      status: 'running',
      stop_requested: false,
    });
    expect(refreshRes.page.items[0].stop_requested).toBe(true);
  });
});
