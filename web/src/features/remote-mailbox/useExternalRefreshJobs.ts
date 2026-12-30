import { useEffect, useRef, useState } from 'react';
import { queryOptions, useMutation, useQuery, useQueryClient, type QueryClient } from '@tanstack/react-query';
import { toast } from 'sonner';
import { ApiError } from '../../api';
import { remoteFamilyLabel } from '../../lib/remoteFamilies';
import { useText } from '../../locales';
import { useAppStore } from '../../store';
import {
  PREVIEW_EXPIRED_CODE,
  TARGET_SCOPE_CHANGED_CODE,
  createRemoteRefreshJobWithReceipt,
  isRefreshIdempotencyConflictError,
  isRefreshJobActive,
  isRefreshPreviewExpiredError,
  isRefreshTargetScopeChangedError,
  listRemoteRefreshJobs,
  refreshJobProgress,
  remoteMailboxKeys
} from './remoteMailboxApi';
import type { CreateRemoteRefreshJobInput, RemoteFamily, RemoteRefreshJob } from './types';

export type RefreshBatch = {
  family: RemoteFamily;
  ids: number[];
  previewToken?: string;
  eligibleCount?: number;
};

export type RefreshFamilyOutcomeStatus =
  | 'created'
  | 'reconciled'
  | 'rejected'
  | 'conflict'
  | 'scope_changed'
  | 'preview_expired'
  | 'uncertain'
  | 'unconfirmed_missing';

export type RefreshFamilyOutcome = {
  family: RemoteFamily;
  ids: number[];
  previewToken?: string;
  eligibleCount?: number;
  status: RefreshFamilyOutcomeStatus;
  job?: RemoteRefreshJob;
  idempotent?: boolean;
  error?: string;
};

export type RefreshIntentOutcome = {
  requestId: string;
  scopeMode: 'matching' | 'selected';
  outcomes: RefreshFamilyOutcome[];
};

const historyLimit = 30;
const reconcileLimit = 10;

export function createRefreshIntentRequestId(): string {
  const rand =
    typeof crypto !== 'undefined' && typeof crypto.randomUUID === 'function'
      ? crypto.randomUUID().replace(/-/g, '').slice(0, 12)
      : Math.random().toString(36).slice(2, 12);
  return `ext-refresh-${Date.now()}-${rand}`;
}

function isUncertainReceiptError(error: unknown): boolean {
  if (error instanceof ApiError) {
    return (
      error.status === 0 ||
      error.status === 408 ||
      error.status >= 500 ||
      error.kind === 'timeout' ||
      error.kind === 'parse'
    );
  }
  return true;
}

async function attachJobToCache(client: QueryClient, family: RemoteFamily, job: RemoteRefreshJob) {
  const key = remoteMailboxKeys.refreshJobs(family);
  // 不让发起前在途的历史列表覆盖新任务。详情和日志等打开抽屉再读。
  await client.cancelQueries({ queryKey: key });
  client.setQueryData<RemoteRefreshJob[]>(key, (rows) =>
    [job, ...(rows ?? []).filter((row) => row.id !== job.id)].slice(0, historyLimit)
  );
  if (!isRefreshJobActive(job.status)) {
    void client.invalidateQueries({ queryKey: ['remote-connections', family] });
  }
}

async function reconcileOneFamily(
  client: QueryClient,
  batch: RefreshBatch,
  requestId: string
): Promise<RefreshFamilyOutcome> {
  const { family, ids, previewToken, eligibleCount } = batch;
  try {
    const matchedJobs = await listRemoteRefreshJobs(family, reconcileLimit, requestId);
    if (matchedJobs.length > 0) {
      const existing = matchedJobs[0];
      await attachJobToCache(client, family, existing);
      return {
        family,
        ids,
        previewToken,
        eligibleCount,
        status: 'reconciled',
        job: existing,
        idempotent: true
      };
    }
    return { family, ids, previewToken, eligibleCount, status: 'unconfirmed_missing' };
  } catch (err) {
    return {
      family,
      ids,
      previewToken,
      eligibleCount,
      status: 'uncertain',
      error: err instanceof Error ? err.message : undefined
    };
  }
}

async function submitOneFamily(
  client: QueryClient,
  batch: RefreshBatch,
  requestId: string
): Promise<RefreshFamilyOutcome> {
  const { family, ids, previewToken, eligibleCount } = batch;
  const trimmedToken = previewToken?.trim() || undefined;
  const input: CreateRemoteRefreshJobInput = trimmedToken
    ? {
        family,
        preview_token: trimmedToken,
        request_id: requestId
      }
    : {
        family,
        connection_ids: ids,
        request_id: requestId
      };
  try {
    const { job, idempotent } = await createRemoteRefreshJobWithReceipt(input);
    await attachJobToCache(client, family, job);
    return {
      family,
      ids,
      previewToken: trimmedToken,
      eligibleCount,
      status: 'created',
      job,
      idempotent
    };
  } catch (err) {
    if (isRefreshPreviewExpiredError(err)) {
      return {
        family,
        ids,
        previewToken: trimmedToken,
        eligibleCount,
        status: 'preview_expired',
        error: err instanceof Error ? err.message : PREVIEW_EXPIRED_CODE
      };
    }
    if (isRefreshTargetScopeChangedError(err)) {
      return {
        family,
        ids,
        previewToken: trimmedToken,
        eligibleCount,
        status: 'scope_changed',
        error: err instanceof Error ? err.message : TARGET_SCOPE_CHANGED_CODE
      };
    }
    if (isRefreshIdempotencyConflictError(err)) {
      return {
        family,
        ids,
        previewToken: trimmedToken,
        eligibleCount,
        status: 'conflict',
        error: err instanceof Error ? err.message : 'IDEMPOTENCY_CONFLICT'
      };
    }
    if (isUncertainReceiptError(err)) {
      // 回执丢失（网络中断 / 5xx / 超时）：仅按 family + 同一 request_id 查询确认，绝不自动重发 POST。
      return reconcileOneFamily(client, batch, requestId);
    }
    return {
      family,
      ids,
      previewToken: trimmedToken,
      eligibleCount,
      status: 'rejected',
      error: err instanceof Error ? err.message : undefined
    };
  }
}

function validRevision(rev: number | undefined): number | null {
  return typeof rev === 'number' && Number.isFinite(rev) && rev > 0 ? Math.trunc(rev) : null;
}

function preserveStopRequested(previous: RemoteRefreshJob, next: RemoteRefreshJob): RemoteRefreshJob {
  return previous.stop_requested && !next.stop_requested ? { ...next, stop_requested: true } : next;
}

function hasProgressRewind(previous: RemoteRefreshJob, next: RemoteRefreshJob): boolean {
  const prevProg = refreshJobProgress(previous);
  const nextProg = refreshJobProgress(next);
  return (
    nextProg.done < prevProg.done ||
    nextProg.succeeded < prevProg.succeeded ||
    nextProg.failed < prevProg.failed ||
    nextProg.skipped < prevProg.skipped ||
    nextProg.unknown < prevProg.unknown
  );
}

// 列表轮询和实时流可能乱序。优先按单调正整数 revision 防倒退，同 revision 终态优先且 stop_requested 不回退。
export function mergeRefreshJob(previous: RemoteRefreshJob, next: RemoteRefreshJob): RemoteRefreshJob {
  const prevRev = validRevision(previous.revision);
  const nextRev = validRevision(next.revision);

  if (prevRev !== null && nextRev !== null) {
    if (nextRev < prevRev) return previous;
    if (nextRev > prevRev) {
      if (!isRefreshJobActive(previous.status) && isRefreshJobActive(next.status)) {
        return previous;
      }
      return preserveStopRequested(previous, next);
    }
    if (!isRefreshJobActive(previous.status)) return previous;
    if (!isRefreshJobActive(next.status)) return preserveStopRequested(previous, next);
    if (hasProgressRewind(previous, next)) return previous;
    return preserveStopRequested(previous, next);
  }

  if (!isRefreshJobActive(previous.status)) return previous;
  if (!isRefreshJobActive(next.status)) return preserveStopRequested(previous, next);
  if (hasProgressRewind(previous, next)) return previous;
  return preserveStopRequested(previous, next);
}

export function externalJobsQuery(family: RemoteFamily) {
  const queryKey = remoteMailboxKeys.refreshJobs(family);
  return queryOptions({
    queryKey,
    queryFn: async ({ client }) => {
      const jobs = await listRemoteRefreshJobs(family, historyLimit);
      const cached = client.getQueryData<RemoteRefreshJob[]>(queryKey);
      if (!cached?.length) return jobs;
      const byId = new Map(cached.filter((job) => job.family === family).map((job) => [job.id, job]));
      return jobs.map((job) => {
        const current = byId.get(job.id);
        return current ? mergeRefreshJob(current, job) : job;
      });
    }
  });
}

// 抽屉关闭时仍跟踪任务，只有运行中的服务商需要轮询。
function useFamilyJobs(family: RemoteFamily, enabled: boolean) {
  const client = useQueryClient();
  const jobs = useQuery({
    ...externalJobsQuery(family),
    enabled,
    refetchInterval: (query) => query.state.data?.some((job) => isRefreshJobActive(job.status)) ? 5000 : false
  });
  const previous = useRef<number[]>([]);
  useEffect(() => {
    const running = enabled ? (jobs.data ?? []).filter((job) => isRefreshJobActive(job.status)) : [];
    if (enabled && previous.current.some((id) => !running.some((job) => job.id === id))) {
      void client.invalidateQueries({ queryKey: ['remote-connections', family] });
    }
    previous.current = running.map((job) => job.id);
  }, [client, enabled, family, jobs.data]);
  return jobs;
}

function hasAttentionOutcome(outcomes: RefreshFamilyOutcome[]): boolean {
  return outcomes.some(
    (item) =>
      item.status === 'rejected' ||
      item.status === 'conflict' ||
      item.status === 'scope_changed' ||
      item.status === 'preview_expired' ||
      item.status === 'uncertain' ||
      item.status === 'unconfirmed_missing'
  );
}

function isBatchSubmittable(batch: RefreshBatch): boolean {
  if (batch.previewToken?.trim()) {
    return batch.eligibleCount === undefined || batch.eligibleCount > 0;
  }
  return batch.ids.length > 0;
}

export function useExternalRefreshJobs(enabledFamilies: RemoteFamily[]) {
  const client = useQueryClient();
  const text = useText();
  const isZh = useAppStore((state) => state.language === 'zh-CN');
  const outlook = useFamilyJobs('outlook', enabledFamilies.includes('outlook'));
  const gmail = useFamilyJobs('gmail', enabledFamilies.includes('gmail'));
  const queries = enabledFamilies.map((family) => (family === 'outlook' ? outlook : gmail));
  const jobs = queries.flatMap((query) => query.data ?? []);
  const submitting = useRef(false);
  const [lastIntent, setLastIntent] = useState<RefreshIntentOutcome | null>(null);

  const start = useMutation({
    mutationFn: async (payload: {
      requestId: string;
      scopeMode: 'matching' | 'selected';
      batches: RefreshBatch[];
    }) => {
      const outcomes = await Promise.all(
        payload.batches.map((batch) => submitOneFamily(client, batch, payload.requestId))
      );
      const created = outcomes
        .map((item) => item.job)
        .filter((job): job is RemoteRefreshJob => Boolean(job));
      return { requestId: payload.requestId, scopeMode: payload.scopeMode, outcomes, created };
    },
    onSuccess: ({ requestId, scopeMode, outcomes, created }) => {
      const attention = hasAttentionOutcome(outcomes);
      const reconciledCount = outcomes.filter((item) => item.status === 'reconciled').length;
      const allPreviewStale =
        outcomes.length > 0 &&
        outcomes.every((item) => item.status === 'scope_changed' || item.status === 'preview_expired');

      if (allPreviewStale) {
        // 全部因预览过期或目标变化被拒绝时，由确认弹窗内直接引导重新预览，不留冗余意图栏。
        setLastIntent(null);
      } else if (attention || reconciledCount > 0) {
        setLastIntent({ requestId, scopeMode, outcomes });
      } else {
        setLastIntent(null);
      }

      const count = created.reduce((sum, job) => sum + job.total, 0);
      const receipt = isZh ? `已提交 ${count} 个邮箱的刷新任务` : `Refresh queued for ${count} accounts`;
      if (!attention) {
        if (reconciledCount > 0) {
          toast.success(
            isZh
              ? `${receipt}（已通过同一意图号复核关联，未重复创建）`
              : `${receipt} (verified by intent ID without duplicates)`
          );
        } else {
          toast.success(receipt);
        }
        return;
      }

      const failedNames = outcomes
        .filter((item) => item.status !== 'created' && item.status !== 'reconciled')
        .map((item) => remoteFamilyLabel(item.family, text))
        .join(' / ');
      const hasPreviewStale = outcomes.some(
        (item) => item.status === 'scope_changed' || item.status === 'preview_expired'
      );
      const hasConflict = outcomes.some((item) => item.status === 'conflict');
      const warning = hasPreviewStale
        ? isZh
          ? `${failedNames} 目标名单已变化或预览已过期，请重新预览确认`
          : `${failedNames}: target scope changed or preview expired, please preview again`
        : hasConflict
          ? isZh
            ? `${failedNames} 意图号参数冲突，请重新预览`
            : `${failedNames}: intent parameter conflict, please preview again`
          : isZh
            ? `${failedNames} 未完成提交，请按厂商状态复核或重试`
            : `${failedNames}: incomplete submission, review per-provider status`;
      if (created.length > 0) toast.warning(`${receipt} · ${warning}`);
      else toast.error(warning);
    },
    onSettled: () => {
      submitting.current = false;
    }
  });

  const reconcileMutation = useMutation({
    mutationFn: async (family: RemoteFamily) => {
      if (!lastIntent) return null;
      const target = lastIntent.outcomes.find((item) => item.family === family);
      if (!target) return null;
      const updated = await reconcileOneFamily(client, target, lastIntent.requestId);
      return { requestId: lastIntent.requestId, updated };
    },
    onSuccess: (result) => {
      if (!result) return;
      setLastIntent((prev) => {
        if (!prev || prev.requestId !== result.requestId) return prev;
        return {
          ...prev,
          outcomes: prev.outcomes.map((item) =>
            item.family === result.updated.family ? result.updated : item
          )
        };
      });
      const label = remoteFamilyLabel(result.updated.family, text);
      if (result.updated.status === 'reconciled' && result.updated.job) {
        toast.success(
          isZh
            ? `${label} 已按意图号关联任务 #${result.updated.job.id}，无需重复提交`
            : `${label} attached existing job #${result.updated.job.id} without duplicating`
        );
      } else if (result.updated.status === 'unconfirmed_missing') {
        toast.warning(
          isZh
            ? `${label} 服务端未查到该意图号任务，可使用同一意图号重试`
            : `${label}: no server job found for this intent; you may retry with the same intent`
        );
      } else {
        toast.error(
          isZh
            ? `${label} 复核失败，请稍后再试`
            : `${label}: verification failed, please try again`
        );
      }
    }
  });

  const retryMutation = useMutation({
    mutationFn: async (family: RemoteFamily) => {
      if (!lastIntent) return null;
      const target = lastIntent.outcomes.find((item) => item.family === family);
      if (!target) return null;
      if (target.status !== 'rejected' && target.status !== 'unconfirmed_missing') return null;
      const updated = await submitOneFamily(client, target, lastIntent.requestId);
      return { requestId: lastIntent.requestId, updated };
    },
    onSuccess: (result) => {
      if (!result) return;
      setLastIntent((prev) => {
        if (!prev || prev.requestId !== result.requestId) return prev;
        return {
          ...prev,
          outcomes: prev.outcomes.map((item) =>
            item.family === result.updated.family ? result.updated : item
          )
        };
      });
      const label = remoteFamilyLabel(result.updated.family, text);
      if (result.updated.status === 'created' || result.updated.status === 'reconciled') {
        toast.success(
          isZh
            ? `${label} 已提交刷新任务 #${result.updated.job?.id ?? ''}`
            : `${label} refresh job #${result.updated.job?.id ?? ''} submitted`
        );
      } else if (
        result.updated.status === 'scope_changed' ||
        result.updated.status === 'preview_expired'
      ) {
        toast.error(
          isZh
            ? `${label} 目标名单已变化或预览已过期，请重新预览确认`
            : `${label}: target scope changed or preview expired, please preview again`
        );
      } else if (result.updated.status === 'conflict') {
        toast.error(
          isZh
            ? `${label} 意图号参数冲突（IDEMPOTENCY_CONFLICT），请重新预览`
            : `${label}: IDEMPOTENCY_CONFLICT — please start a fresh preview`
        );
      } else if (result.updated.status === 'rejected') {
        toast.error(result.updated.error || (isZh ? `${label} 提交被拒绝` : `${label} submission rejected`));
      }
    }
  });

  // 同一次跨服务商提交中，先完成的任务也计入分母，直到整批结束。
  const inLatest = (job: RemoteRefreshJob) =>
    start.data?.created.some((item) => item.id === job.id && item.family === job.family);
  const latestActive = jobs.some((job) => isRefreshJobActive(job.status) && inLatest(job));
  const shown = jobs.filter((job) => isRefreshJobActive(job.status) || (latestActive && inLatest(job)));
  const progress = shown.reduce(
    (sum, job) => {
      const { done, total } = refreshJobProgress(job);
      return {
        done: sum.done + done,
        total: sum.total + total,
        succeeded: sum.succeeded + (Number(job.succeeded) || 0),
        failed: sum.failed + (Number(job.failed) || 0)
      };
    },
    { done: 0, total: 0, succeeded: 0, failed: 0 }
  );

  const progressWithPct = shown.length
    ? {
        done: progress.done,
        total: progress.total,
        percent: progress.total > 0 ? Math.min(100, Math.round((progress.done / progress.total) * 100)) : 0,
        okPct: progress.total > 0 ? Math.min(100, (progress.succeeded / progress.total) * 100) : 0,
        failPct:
          progress.total > 0
            ? Math.min(
                Math.max(0, 100 - Math.min(100, (progress.succeeded / progress.total) * 100)),
                (progress.failed / progress.total) * 100
              )
            : 0
      }
    : null;

  return {
    hasHistory:
      jobs.length > 0 ||
      queries.some((query) => query.isError) ||
      Boolean(lastIntent && hasAttentionOutcome(lastIntent.outcomes)),
    progress: progressWithPct,
    isPending: start.isPending,
    isReconciling: reconcileMutation.isPending,
    isRetrying: retryMutation.isPending,
    lastIntent,
    clearIntent() {
      setLastIntent(null);
    },
    reconcileFamily(family: RemoteFamily) {
      if (reconcileMutation.isPending || retryMutation.isPending) return;
      reconcileMutation.mutate(family);
    },
    retryFamilyWithSameIntent(family: RemoteFamily) {
      if (reconcileMutation.isPending || retryMutation.isPending) return;
      retryMutation.mutate(family);
    },
    submit(
      input:
        | RefreshBatch[]
        | { requestId?: string; scopeMode?: 'matching' | 'selected'; batches: RefreshBatch[] }
    ) {
      const batches = Array.isArray(input) ? input : input.batches;
      const requestId =
        (!Array.isArray(input) && input.requestId?.trim()) || createRefreshIntentRequestId();
      const scopeMode = (!Array.isArray(input) && input.scopeMode) || 'selected';
      if (submitting.current || !batches.length || batches.some((batch) => !isBatchSubmittable(batch))) {
        return;
      }
      submitting.current = true;
      start.mutate({ requestId, scopeMode, batches });
    },
    submitAsync(
      input:
        | RefreshBatch[]
        | { requestId?: string; scopeMode?: 'matching' | 'selected'; batches: RefreshBatch[] }
    ): Promise<RefreshIntentOutcome | null> {
      const batches = Array.isArray(input) ? input : input.batches;
      const requestId =
        (!Array.isArray(input) && input.requestId?.trim()) || createRefreshIntentRequestId();
      const scopeMode = (!Array.isArray(input) && input.scopeMode) || 'selected';
      if (submitting.current || !batches.length || batches.some((batch) => !isBatchSubmittable(batch))) {
        return Promise.resolve(null);
      }
      submitting.current = true;
      return start
        .mutateAsync({ requestId, scopeMode, batches })
        .then(({ requestId: rid, scopeMode: mode, outcomes }) => ({
          requestId: rid,
          scopeMode: mode,
          outcomes
        }))
        .catch(() => null);
    }
  };
}
