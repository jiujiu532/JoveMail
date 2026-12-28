import { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import { queryOptions, useMutation, useQuery, useQueryClient } from '@tanstack/react-query';
import { toast } from 'sonner';
import { useAppStore } from '../../store';
import {
  createRemoteImportJob,
  importJobProgress,
  isImportJobActive,
  listRemoteImportJobs,
  remoteMailboxKeys,
  type ImportJobProgress
} from './remoteMailboxApi';
import type { CreateRemoteImportJobInput, RemoteFamily, RemoteImportJob } from './types';

export type FamilyImportJob = RemoteImportJob & { family: RemoteFamily };

const HISTORY_LIMIT = 30;
const ACTIVE_POLL_INTERVAL_MS = 3000;

function importJobKey(family: RemoteFamily, jobId: number): string {
  return `${family}-${jobId}`;
}

function importJobSortTimestamp(job: RemoteImportJob): number {
  return Date.parse(job.created_at || job.started_at || '') || 0;
}

/**
 * 列表轮询与实时流可能乱序到达：终态优先；运行中任务进度与停止标记不可倒退。
 */
export function mergeImportJob(previous: RemoteImportJob, next: RemoteImportJob): RemoteImportJob {
  if (!isImportJobActive(previous.status)) return previous;
  if (!isImportJobActive(next.status)) return next;
  if (
    previous.processed > next.processed ||
    previous.created > next.created ||
    previous.skipped > next.skipped ||
    previous.rejected > next.rejected ||
    previous.degraded > next.degraded ||
    previous.failed > next.failed
  ) {
    return previous;
  }
  return previous.stop_requested && !next.stop_requested ? { ...next, stop_requested: true } : next;
}

export function externalImportJobsQuery(family: RemoteFamily) {
  const queryKey = remoteMailboxKeys.importJobs(family);
  return queryOptions({
    queryKey,
    queryFn: async ({ client }) => {
      const jobs = await listRemoteImportJobs(family, HISTORY_LIMIT);
      const cached = client.getQueryData<RemoteImportJob[]>(queryKey);
      if (!cached?.length) return jobs;
      const byId = new Map(cached.filter((job) => job.family === family).map((job) => [job.id, job]));
      return jobs.map((job) => {
        const current = byId.get(job.id);
        return current ? mergeImportJob(current, job) : job;
      });
    }
  });
}

function formatImportCompletionToast(job: FamilyImportJob, isZh: boolean): {
  level: 'success' | 'warning' | 'error';
  message: string;
} {
  const parts: string[] = [];
  if (job.created > 0 || (job.skipped === 0 && job.rejected === 0 && job.degraded === 0 && job.failed === 0)) {
    parts.push(isZh ? `成功 ${job.created}` : `${job.created} created`);
  }
  if (job.skipped > 0) {
    parts.push(isZh ? `跳过重复 ${job.skipped}` : `${job.skipped} skipped`);
  }
  if (job.rejected > 0) {
    parts.push(isZh ? `剔除失效 ${job.rejected}` : `${job.rejected} invalid`);
  }
  if (job.degraded > 0) {
    parts.push(isZh ? `降级 ${job.degraded}` : `${job.degraded} degraded`);
  }
  if (job.failed > 0) {
    parts.push(isZh ? `失败 ${job.failed}` : `${job.failed} failed`);
  }
  if (job.storage_stopped > 0) {
    parts.push(isZh ? `存储已满停拉 ${job.storage_stopped}` : `${job.storage_stopped} storage limited`);
  }

  const detail = parts.join(isZh ? '，' : ', ');
  if (job.status === 'failed') {
    return {
      level: 'error',
      message: isZh ? `导入失败：${detail}` : `Import failed: ${detail}`
    };
  }
  if (job.status === 'stopped') {
    return {
      level: 'warning',
      message: isZh ? `导入已停止：${detail}` : `Import stopped: ${detail}`
    };
  }
  return {
    level: job.failed > 0 || job.rejected > 0 || job.storage_stopped > 0 ? 'warning' : 'success',
    message: isZh ? `导入完成：${detail}` : `Import completed: ${detail}`
  };
}

// 弹窗关闭或页面刷新后仍持续跟踪运行中的导入任务，仅在存在运行中任务时每 3 秒轮询。
function useFamilyImportJobs(
  family: RemoteFamily,
  enabled: boolean,
  onFinished: (job: FamilyImportJob) => void
) {
  const client = useQueryClient();
  const onFinishedRef = useRef(onFinished);
  onFinishedRef.current = onFinished;

  const query = useQuery({
    ...externalImportJobsQuery(family),
    enabled,
    refetchInterval: (q) =>
      q.state.data?.some((job) => isImportJobActive(job.status)) ? ACTIVE_POLL_INTERVAL_MS : false
  });

  const previousActiveIds = useRef<number[]>([]);
  useEffect(() => {
    if (!enabled) {
      previousActiveIds.current = [];
      return;
    }
    const rows = query.data ?? [];
    const activeIds = rows.filter((job) => isImportJobActive(job.status)).map((job) => job.id);
    const finishedIds = previousActiveIds.current.filter((id) => !activeIds.includes(id));

    if (finishedIds.length > 0) {
      void client.invalidateQueries({ queryKey: ['remote-connections', family] });
      for (const finishedId of finishedIds) {
        const finished = rows.find((job) => job.id === finishedId);
        if (finished && !isImportJobActive(finished.status)) {
          onFinishedRef.current({ ...finished, family });
        }
      }
    }
    previousActiveIds.current = activeIds;
  }, [client, enabled, family, query.data]);

  return query;
}

export function useExternalImportJobs(enabledFamilies: RemoteFamily[]) {
  const client = useQueryClient();
  const isZh = useAppStore((state) => state.language === 'zh-CN');
  const isZhRef = useRef(isZh);
  isZhRef.current = isZh;

  const [unseenKeys, setUnseenKeys] = useState<string[]>([]);
  const notifiedKeys = useRef<Set<string>>(new Set());

  const handleJobFinished = useCallback((job: FamilyImportJob) => {
    const key = importJobKey(job.family, job.id);
    if (notifiedKeys.current.has(key)) return;
    notifiedKeys.current.add(key);

    setUnseenKeys((current) => (current.includes(key) ? current : [...current, key]));
    const notice = formatImportCompletionToast(job, isZhRef.current);
    if (notice.level === 'error') toast.error(notice.message);
    else if (notice.level === 'warning') toast.warning(notice.message);
    else toast.success(notice.message);
  }, []);

  const outlookEnabled = enabledFamilies.includes('outlook');
  const gmailEnabled = enabledFamilies.includes('gmail');
  const outlook = useFamilyImportJobs('outlook', outlookEnabled, handleJobFinished);
  const gmail = useFamilyImportJobs('gmail', gmailEnabled, handleJobFinished);

  const jobs = useMemo<FamilyImportJob[]>(() => {
    const merged: FamilyImportJob[] = [];
    if (outlookEnabled && outlook.data) {
      for (const job of outlook.data) {
        merged.push({ ...job, family: 'outlook' });
      }
    }
    if (gmailEnabled && gmail.data) {
      for (const job of gmail.data) {
        merged.push({ ...job, family: 'gmail' });
      }
    }
    return merged.sort((a, b) => {
      const timeDiff = importJobSortTimestamp(b) - importJobSortTimestamp(a);
      if (timeDiff !== 0) return timeDiff;
      return b.id - a.id;
    });
  }, [gmail.data, gmailEnabled, outlook.data, outlookEnabled]);

  const activeJobs = useMemo(
    () => jobs.filter((job) => isImportJobActive(job.status)),
    [jobs]
  );
  const activeJob: FamilyImportJob | null = activeJobs[0] ?? null;
  const latestJob: FamilyImportJob | null = jobs[0] ?? null;

  const progress = useMemo<ImportJobProgress | null>(() => {
    if (activeJobs.length === 0) return null;
    if (activeJobs.length === 1) return importJobProgress(activeJobs[0]);
    const aggregated = activeJobs.reduce(
      (acc, job) => ({
        total: acc.total + (Number(job.total) || 0),
        processed: acc.processed + (Number(job.processed) || 0),
        created: acc.created + (Number(job.created) || 0),
        skipped: acc.skipped + (Number(job.skipped) || 0),
        rejected: acc.rejected + (Number(job.rejected) || 0),
        degraded: acc.degraded + (Number(job.degraded) || 0),
        failed: acc.failed + (Number(job.failed) || 0)
      }),
      { total: 0, processed: 0, created: 0, skipped: 0, rejected: 0, degraded: 0, failed: 0 }
    );
    return importJobProgress(aggregated);
  }, [activeJobs]);

  const upsertJob = useCallback(
    (family: RemoteFamily, job: RemoteImportJob) => {
      const key = remoteMailboxKeys.importJobs(family);
      client.setQueryData<RemoteImportJob[]>(key, (rows) => {
        const list = rows ?? [];
        const existing = list.find((item) => item.id === job.id);
        const mergedJob = existing ? mergeImportJob(existing, job) : job;
        return [mergedJob, ...list.filter((item) => item.id !== job.id)].slice(0, HISTORY_LIMIT);
      });
    },
    [client]
  );

  const invalidateConnections = useCallback(
    (family?: RemoteFamily) =>
      family
        ? client.invalidateQueries({ queryKey: ['remote-connections', family] })
        : client.invalidateQueries({ queryKey: ['remote-connections'] }),
    [client]
  );

  const startMutation = useMutation({
    mutationFn: async (input: CreateRemoteImportJobInput) => {
      const job = await createRemoteImportJob(input);
      const key = remoteMailboxKeys.importJobs(input.family);
      await client.cancelQueries({ queryKey: key });
      client.setQueryData<RemoteImportJob[]>(key, (rows) =>
        [job, ...(rows ?? []).filter((row) => row.id !== job.id)].slice(0, HISTORY_LIMIT)
      );
      if (!isImportJobActive(job.status)) {
        void invalidateConnections(input.family);
      }
      return { ...job, family: input.family } as FamilyImportJob;
    }
  });

  const markSeen = useCallback(() => {
    setUnseenKeys([]);
  }, []);

  const hasHistory =
    jobs.length > 0 ||
    (outlookEnabled && outlook.isError) ||
    (gmailEnabled && gmail.isError);

  return {
    activeJob,
    latestJob,
    jobs,
    hasHistory,
    hasUnseenCompletion: unseenKeys.length > 0,
    markSeen,
    progress,
    isPending: startMutation.isPending,
    isLoading: (outlookEnabled && outlook.isPending) || (gmailEnabled && gmail.isPending),
    startJob: startMutation.mutateAsync,
    upsertJob,
    invalidateConnections
  };
}
