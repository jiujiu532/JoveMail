import { useEffect, useRef, useState } from 'react';
import { useQueryClient, type QueryClient } from '@tanstack/react-query';
import {
  buildUserAuthzSnapshot,
  getAuthzGeneration,
  getAuthzStateSnapshot,
  guardedSetAdminQueryData,
  handleAuthzChangedNotification,
  isAuthzGenerationCurrent,
} from '../../lib/authzGeneration';
import { queryKeys } from '../../lib/queryKeys';
import { SSEAuthError, SSEHttpError, sseStream } from '../../lib/sse';
import type { MeResponse } from '../../types';
import { getTaskStreamUrl } from './api';
import {
  isActiveTaskStatus,
  isTerminalTaskStatus,
  mergeTaskPageWithEvent,
  mergeTaskPageWithSnapshot,
  mergeTaskSummary,
  resolveDeltaStopRequested,
} from './taskMerge';
import type {
  ConsoleTaskDetail,
  ConsoleTaskPage,
  TaskSide,
  TaskStreamAuthzChangedEvent,
  TaskStreamDeltaEvent,
  TaskStreamPayload,
  TaskStreamSnapshotEvent,
} from './types';

export type TaskStreamConnectionState =
  | 'idle'
  | 'connecting'
  | 'live'
  | 'reconnecting'
  | 'stopped';

const DEFAULT_RECONNECT_BASE_MS = 1500;
const DEFAULT_RECONNECT_MAX_MS = 30000;

/** 受控指数退避延迟：1.5s 起步，上限 30s。 */
export function taskStreamReconnectDelayMs(
  attempt: number,
  baseMs = DEFAULT_RECONNECT_BASE_MS,
  maxMs = DEFAULT_RECONNECT_MAX_MS
): number {
  const safeAttempt = Math.max(0, Math.floor(attempt));
  return Math.min(maxMs, baseMs * Math.pow(2, safeAttempt));
}

function isPermanentStreamError(err: unknown): boolean {
  if (!err || typeof err !== 'object') return false;
  if (err instanceof SSEAuthError) return true;
  if (err instanceof SSEHttpError && (err.status === 401 || err.status === 403 || err.status === 404)) {
    return true;
  }
  if ('name' in err && err.name === 'SSEAuthError') return true;
  if ('status' in err && (err.status === 401 || err.status === 403 || err.status === 404)) {
    return true;
  }
  return false;
}

function isAuthzChangedPayload(payload: unknown): payload is TaskStreamAuthzChangedEvent {
  if (!payload || typeof payload !== 'object') return false;
  const record = payload as Record<string, unknown>;
  return (
    record.type === 'authz_changed' ||
    (typeof record.reason === 'string' && 'authz_revision' in record)
  );
}

function isSnapshotPayload(payload: unknown): payload is TaskStreamSnapshotEvent {
  if (!payload || typeof payload !== 'object') return false;
  const record = payload as Record<string, unknown>;
  return (
    typeof record.side === 'string' &&
    Array.isArray(record.items) &&
    Boolean(record.summary && typeof record.summary === 'object')
  );
}

function isDeltaPayload(payload: unknown): payload is TaskStreamDeltaEvent {
  if (!payload || typeof payload !== 'object') return false;
  const record = payload as Record<string, unknown>;
  return (
    typeof record.task_ref === 'string' &&
    typeof record.revision === 'number' &&
    typeof record.status === 'string'
  );
}

function waitAbortable(ms: number, signal: AbortSignal): Promise<boolean> {
  if (signal.aborted) return Promise.resolve(false);
  return new Promise<boolean>((resolve) => {
    const timer = window.setTimeout(() => {
      signal.removeEventListener('abort', onAbort);
      resolve(true);
    }, ms);
    const onAbort = () => {
      window.clearTimeout(timer);
      resolve(false);
    };
    signal.addEventListener('abort', onAbort, { once: true });
  });
}

function isScopeStillActive(
  queryClient: QueryClient,
  capturedUserId: number | null,
  capturedAuthzScope: string,
  capturedGeneration: number,
  side: TaskSide
): boolean {
  const liveAuthz = getAuthzStateSnapshot(queryClient);
  if (liveAuthz.initialized) {
    if (liveAuthz.pendingRevalidation) return false;
    const liveUserId = liveAuthz.snapshot?.userId ?? null;
    const liveSignature = liveAuthz.snapshot?.signature ?? 'anon';
    if (liveUserId !== capturedUserId || liveSignature !== capturedAuthzScope) {
      return false;
    }
    if (side === 'admin' && !isAuthzGenerationCurrent(queryClient, capturedGeneration)) {
      return false;
    }
    return true;
  }
  const liveUser = queryClient.getQueryData<MeResponse>(queryKeys.me)?.user ?? null;
  const liveUserId = liveUser?.id ?? null;
  const liveSignature = buildUserAuthzSnapshot(liveUser)?.signature ?? 'anon';
  return liveUserId === capturedUserId && liveSignature === capturedAuthzScope;
}

export type UseTaskStreamOptions = {
  side: TaskSide;
  enabled: boolean;
  userId: number | null;
  authzScope: string;
  activeTaskRef?: string | null;
  reconnectBaseDelayMs?: number;
  onAuthzChanged?: () => void;
};

/**
 * 统一任务中心实时流 Hook（W02 `/api/app/tasks/stream` 与 A02 `/api/admin/tasks/stream`）：
 * - 复用 `sseStream`，遇 401/403/404 立即永久停流并解绑 `online`/`visibilitychange` 监听；
 * - 受控指数退避重连（1.5s → 30s）；
 * - 增量事件与快照经 `(task_ref, revision)` 单调防倒退合并器写入缓存，迟到事件直接丢弃；
 * - 管理端收到 `authz_changed` 立即停流解绑监听，交由 `handleAuthzChangedNotification` 执行规范重核；
 * - 断线重连 `onOpen`、浏览器 `online`、`visibilitychange` 切回可见时先校对 `authzGeneration`，再补读列表与打开中的详情抽屉。
 */
export function useTaskStream({
  side,
  enabled,
  userId,
  authzScope,
  activeTaskRef = null,
  reconnectBaseDelayMs = DEFAULT_RECONNECT_BASE_MS,
  onAuthzChanged,
}: UseTaskStreamOptions): { connectionState: TaskStreamConnectionState } {
  const queryClient = useQueryClient();
  const [connectionState, setConnectionState] = useState<TaskStreamConnectionState>('idle');

  const activeTaskRefRef = useRef<string | null>(activeTaskRef);
  activeTaskRefRef.current = activeTaskRef;

  const onAuthzChangedRef = useRef(onAuthzChanged);
  onAuthzChangedRef.current = onAuthzChanged;

  useEffect(() => {
    if (!enabled) {
      setConnectionState('idle');
      return;
    }

    const controller = new AbortController();
    const capturedUserId = userId;
    const capturedAuthzScope = authzScope;
    const capturedGeneration = getAuthzGeneration(queryClient);
    const streamUrl = getTaskStreamUrl(side);

    const listRootKey =
      side === 'admin'
        ? queryKeys.admin.tasksListRoot(capturedUserId, capturedAuthzScope)
        : queryKeys.tasks.listRoot(capturedUserId);

    let attempt = 0;
    let disconnected = false;
    let stopped = false;

    const canContinue = () =>
      !stopped &&
      !controller.signal.aborted &&
      isScopeStillActive(
        queryClient,
        capturedUserId,
        capturedAuthzScope,
        capturedGeneration,
        side
      );

    const getDetailKey = (taskRef: string) =>
      side === 'admin'
        ? queryKeys.admin.taskDetail(capturedUserId, capturedAuthzScope, taskRef)
        : queryKeys.tasks.detail(capturedUserId, taskRef);

    const reconcileOpenViews = () => {
      if (!canContinue()) return;
      void queryClient.invalidateQueries({ queryKey: listRootKey });
      const currentTaskRef = activeTaskRefRef.current;
      if (currentTaskRef) {
        void queryClient.invalidateQueries({ queryKey: getDetailKey(currentTaskRef) });
      }
    };

    const writeListPage = (
      queryKey: readonly unknown[],
      updater: (prev: ConsoleTaskPage | undefined) => ConsoleTaskPage | undefined
    ) => {
      if (side === 'admin') {
        guardedSetAdminQueryData<ConsoleTaskPage>(
          queryClient,
          capturedGeneration,
          queryKey,
          updater
        );
        return;
      }
      queryClient.setQueryData<ConsoleTaskPage>(queryKey, updater);
    };

    const writeDetail = (
      queryKey: readonly unknown[],
      updater: (prev: ConsoleTaskDetail | undefined) => ConsoleTaskDetail | undefined
    ) => {
      if (side === 'admin') {
        guardedSetAdminQueryData<ConsoleTaskDetail>(
          queryClient,
          capturedGeneration,
          queryKey,
          updater
        );
        return;
      }
      queryClient.setQueryData<ConsoleTaskDetail>(queryKey, updater);
    };

    const applySnapshot = (snapshot: TaskStreamSnapshotEvent) => {
      if (snapshot.side !== side) return;
      const queries = queryClient.getQueryCache().findAll({ queryKey: listRootKey });
      let shouldRefetchList = false;

      for (const query of queries) {
        const cached = query.state.data as ConsoleTaskPage | undefined;
        if (!cached) continue;
        const result = mergeTaskPageWithSnapshot(cached, snapshot);
        if (result.updated) {
          writeListPage(query.queryKey, (prev) =>
            prev ? mergeTaskPageWithSnapshot(prev, snapshot).page : prev
          );
        }
        if (result.needsRefetch) {
          shouldRefetchList = true;
        }
      }

      const currentTaskRef = activeTaskRefRef.current;
      if (currentTaskRef) {
        const matched = snapshot.items.find((item) => item.task_ref === currentTaskRef);
        if (matched) {
          const detailKey = getDetailKey(currentTaskRef);
          const cachedDetail = queryClient.getQueryData<ConsoleTaskDetail>(detailKey);
          if (cachedDetail) {
            const merged = mergeTaskSummary(cachedDetail, matched);
            if (
              merged.revision !== cachedDetail.revision ||
              merged.status !== cachedDetail.status ||
              merged.stop_requested !== cachedDetail.stop_requested ||
              merged.processed !== cachedDetail.processed
            ) {
              writeDetail(detailKey, (prev) =>
                prev ? { ...mergeTaskSummary(prev, matched), detail: prev.detail } : prev
              );
              void queryClient.invalidateQueries({ queryKey: detailKey });
            }
          }
        }
      }

      if (shouldRefetchList && canContinue()) {
        void queryClient.invalidateQueries({ queryKey: listRootKey });
      }
    };

    const applyDelta = (delta: TaskStreamDeltaEvent) => {
      if (delta.side && delta.side !== side) return;
      const queries = queryClient.getQueryCache().findAll({ queryKey: listRootKey });
      let shouldRefetchList = false;

      for (const query of queries) {
        const cached = query.state.data as ConsoleTaskPage | undefined;
        if (!cached) continue;
        const result = mergeTaskPageWithEvent(cached, delta);
        if (result.updated) {
          writeListPage(query.queryKey, (prev) =>
            prev ? mergeTaskPageWithEvent(prev, delta).page : prev
          );
        }
        if (result.needsRefetch) {
          shouldRefetchList = true;
        }
      }

      const currentTaskRef = activeTaskRefRef.current;
      if (currentTaskRef && currentTaskRef === delta.task_ref) {
        const detailKey = getDetailKey(currentTaskRef);
        const cachedDetail = queryClient.getQueryData<ConsoleTaskDetail>(detailKey);
        if (cachedDetail) {
          const isStale =
            delta.revision < cachedDetail.revision ||
            (delta.revision === cachedDetail.revision &&
              (isTerminalTaskStatus(cachedDetail.status) || cachedDetail.status === 'partial') &&
              isActiveTaskStatus(delta.status));
          if (!isStale) {
            const stopRequested = resolveDeltaStopRequested(cachedDetail, delta);
            const candidate: ConsoleTaskDetail = {
              ...cachedDetail,
              revision: delta.revision,
              status: delta.status,
              stop_requested: stopRequested,
              available_actions:
                stopRequested || !isActiveTaskStatus(delta.status)
                  ? cachedDetail.available_actions.filter((action) => action !== 'stop')
                  : cachedDetail.available_actions,
            };
            writeDetail(detailKey, (prev) =>
              prev ? { ...mergeTaskSummary(prev, candidate), detail: prev.detail } : prev
            );
            void queryClient.invalidateQueries({ queryKey: detailKey });
          }
        } else if (canContinue()) {
          void queryClient.invalidateQueries({ queryKey: detailKey });
        }
      }

      if (shouldRefetchList && canContinue()) {
        void queryClient.invalidateQueries({ queryKey: listRootKey });
      }
    };

    const onOnline = () => {
      reconcileOpenViews();
    };

    const onVisibilityChange = () => {
      if (document.visibilityState === 'visible') {
        reconcileOpenViews();
      }
    };

    const detachListeners = () => {
      window.removeEventListener('online', onOnline);
      document.removeEventListener('visibilitychange', onVisibilityChange);
    };

    const stopPermanently = () => {
      stopped = true;
      setConnectionState('stopped');
      detachListeners();
      controller.abort();
    };

    const handlePayload = (payload: TaskStreamPayload): boolean => {
      if (!canContinue()) {
        controller.abort();
        return false;
      }

      attempt = 0;

      if (isAuthzChangedPayload(payload)) {
        stopPermanently();
        onAuthzChangedRef.current?.();
        void handleAuthzChangedNotification(queryClient);
        return false;
      }

      if (isSnapshotPayload(payload)) {
        applySnapshot(payload);
        return true;
      }

      if (isDeltaPayload(payload)) {
        applyDelta(payload);
        return true;
      }

      return true;
    };

    window.addEventListener('online', onOnline);
    document.addEventListener('visibilitychange', onVisibilityChange);

    setConnectionState('connecting');

    void (async () => {
      while (canContinue()) {
        const openedAt = Date.now();
        let streamOpened = false;
        try {
          const stream = sseStream<TaskStreamPayload>(streamUrl, {
            signal: controller.signal,
            maxRetries: 0,
            onOpen: () => {
              if (!canContinue()) {
                controller.abort();
                return;
              }
              streamOpened = true;
              setConnectionState('live');
              if (disconnected) {
                disconnected = false;
                reconcileOpenViews();
              }
            },
          });

          for await (const payload of stream) {
            if (!handlePayload(payload)) break;
          }

          if (!canContinue()) break;
          disconnected = true;
          setConnectionState('reconnecting');
          if (streamOpened && Date.now() - openedAt >= 5000) {
            attempt = 0;
          }
        } catch (err) {
          if (!canContinue()) break;
          if (isPermanentStreamError(err)) {
            stopPermanently();
            break;
          }
          disconnected = true;
          setConnectionState('reconnecting');
          if (streamOpened && Date.now() - openedAt >= 5000) {
            attempt = 0;
          }
        }

        if (!canContinue()) break;
        const delayMs = taskStreamReconnectDelayMs(attempt, reconnectBaseDelayMs);
        attempt += 1;
        const waited = await waitAbortable(delayMs, controller.signal);
        if (!waited || !canContinue()) break;
      }
    })();

    return () => {
      stopped = true;
      detachListeners();
      controller.abort();
    };
  }, [authzScope, enabled, queryClient, reconnectBaseDelayMs, side, userId]);

  return { connectionState };
}
