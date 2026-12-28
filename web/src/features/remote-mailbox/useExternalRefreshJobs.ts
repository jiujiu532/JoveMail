import { useEffect, useRef } from 'react';
import { queryOptions, useMutation, useQuery, useQueryClient } from '@tanstack/react-query';
import { toast } from 'sonner';
import { remoteFamilyLabel } from '../../lib/remoteFamilies';
import { useText } from '../../locales';
import { useAppStore } from '../../store';
import {
  createRemoteRefreshJob,
  isRefreshJobActive,
  listRemoteRefreshJobs,
  refreshJobProgress,
  remoteMailboxKeys
} from './remoteMailboxApi';
import type { RemoteFamily, RemoteRefreshJob } from './types';

type RefreshBatch = { family: RemoteFamily; ids: number[] };
const historyLimit = 30;

// 列表轮询和实时流可能乱序。终态优先，运行中的进度和停止请求不能倒退。
export function mergeRefreshJob(previous: RemoteRefreshJob, next: RemoteRefreshJob) {
  if (!isRefreshJobActive(previous.status)) return previous;
  if (!isRefreshJobActive(next.status)) return next;
  if (previous.succeeded > next.succeeded || previous.failed > next.failed) return previous;
  return previous.stop_requested && !next.stop_requested ? { ...next, stop_requested: true } : next;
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

export function useExternalRefreshJobs(enabledFamilies: RemoteFamily[]) {
  const client = useQueryClient();
  const text = useText();
  const isZh = useAppStore((state) => state.language === 'zh-CN');
  const outlook = useFamilyJobs('outlook', enabledFamilies.includes('outlook'));
  const gmail = useFamilyJobs('gmail', enabledFamilies.includes('gmail'));
  const queries = enabledFamilies.map((family) => family === 'outlook' ? outlook : gmail);
  const jobs = queries.flatMap((query) => query.data ?? []);
  const submitting = useRef(false);

  const start = useMutation({
    mutationFn: async (batches: RefreshBatch[]) => {
      const results = await Promise.allSettled(batches.map(async ({ family, ids }) => {
        const job = await createRemoteRefreshJob({ family, connection_ids: ids });
        const key = remoteMailboxKeys.refreshJobs(family);
        // 不让发起前在途的历史列表覆盖新任务。详情和日志等打开抽屉再读。
        await client.cancelQueries({ queryKey: key });
        client.setQueryData<RemoteRefreshJob[]>(key, (rows) =>
          [job, ...(rows ?? []).filter((row) => row.id !== job.id)].slice(0, historyLimit)
        );
        if (!isRefreshJobActive(job.status)) {
          void client.invalidateQueries({ queryKey: ['remote-connections', family] });
        }
        return job;
      }));
      const created: RemoteRefreshJob[] = [];
      const failed: RemoteFamily[] = [];
      results.forEach((result, index) => {
        if (result.status === 'fulfilled') created.push(result.value);
        else failed.push(batches[index].family);
      });
      return { created, failed };
    },
    onSuccess: ({ created, failed }) => {
      const count = created.reduce((sum, job) => sum + job.total, 0);
      const receipt = isZh ? `已提交 ${count} 个邮箱的刷新任务` : `Refresh queued for ${count} accounts`;
      if (failed.length === 0) {
        toast.success(receipt);
        return;
      }
      // POST 可能已经受理但回执丢失，只补读对应历史，绝不重发写入。
      for (const family of failed) {
        void client.invalidateQueries({ queryKey: remoteMailboxKeys.refreshJobs(family) });
      }
      const names = failed.map((family) => remoteFamilyLabel(family, text)).join(' / ');
      const warning = isZh ? `${names} 未确认提交，请先查看刷新任务` : `${names}: check refresh jobs before retrying`;
      if (created.length) toast.warning(`${receipt} · ${warning}`);
      else toast.error(warning);
    },
    onSettled: () => { submitting.current = false; }
  });

  // 同一次跨服务商提交中，先完成的任务也计入分母，直到整批结束。
  const inLatest = (job: RemoteRefreshJob) => start.data?.created.some(
    (item) => item.id === job.id && item.family === job.family
  );
  const latestActive = jobs.some((job) => isRefreshJobActive(job.status) && inLatest(job));
  const shown = jobs.filter((job) => isRefreshJobActive(job.status) || (latestActive && inLatest(job)));
  const progress = shown.reduce((sum, job) => {
    const { done, total } = refreshJobProgress(job);
    return {
      done: sum.done + done,
      total: sum.total + total,
      succeeded: sum.succeeded + (Number(job.succeeded) || 0),
      failed: sum.failed + (Number(job.failed) || 0)
    };
  }, { done: 0, total: 0, succeeded: 0, failed: 0 });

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
    hasHistory: jobs.length > 0 || queries.some((query) => query.isError) || Boolean(start.data?.failed.length),
    progress: progressWithPct,
    isPending: start.isPending,
    submit(batches: RefreshBatch[]) {
      if (submitting.current || !batches.length || batches.some(({ ids }) => !ids.length)) return;
      submitting.current = true;
      start.mutate(batches);
    }
  };
}
