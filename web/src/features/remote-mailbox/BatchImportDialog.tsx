import { useMutation, useQuery, useQueryClient } from '@tanstack/react-query';
import {
  CheckCircle2,
  Copy,
  Download,
  FileText,
  FileUp,
  History,
  RefreshCw,
  Sparkles,
  Square,
  Upload,
  X
} from 'lucide-react';
import { useEffect, useMemo, useRef, useState } from 'react';
import { toast } from 'sonner';
import {
  DialogShell,
  IconButton,
  InfoTip,
  SegmentedTabs,
  SelectDropdown
} from '../../components/shared';
import { Badge, Button, Switch } from '../../components/ui';
import { copy } from '../../lib/clipboard';
import { remoteFamilyLabel } from '../../lib/remoteFamilies';
import { useText } from '../../locales';
import { useAppStore } from '../../store';
import { localizeFamily } from './familyConfig';
import {
  fileContentToImportText,
  isSupportedImportFile,
  REMOTE_IMPORT_MAX_FILE_BYTES,
  REMOTE_IMPORT_MAX_ITEMS
} from './importFile';
import { analyzeImportText } from './importFixer';
import {
  createRemoteImportJob,
  getRemoteImportJob,
  importJobProgress,
  isImportJobActive,
  isImportJobStoppable,
  listRemoteGroups,
  listRemoteImportJobs,
  listRemoteImportLogs,
  listRemoteTags,
  remoteMailboxKeys,
  stopRemoteImportJob,
  subscribeRemoteImportJobStream
} from './remoteMailboxApi';
import type {
  FamilyConfig,
  RemoteFamily,
  RemoteImportJob,
  RemoteImportLog
} from './types';
import { mergeImportJob, type FamilyImportJob } from './useExternalImportJobs';

type Props = {
  open: boolean;
  config: FamilyConfig;
  availableFamilies?: RemoteFamily[];
  enabledFamilies?: RemoteFamily[];
  activeJob?: FamilyImportJob | null;
  historyJobs?: FamilyImportJob[];
  onJobStarted?: (family: RemoteFamily, job: RemoteImportJob) => void;
  onJobUpdated?: (family: RemoteFamily, job: RemoteImportJob) => void;
  onRefreshImported?: (family: RemoteFamily, connectionIds: number[]) => void;
  onFamilyChange?: (family: RemoteFamily) => void;
  onClose: () => void;
};

type DialogTab = 'import' | 'history';
type LogFilter = 'all' | 'issues';

const LARGE_TEXT_LINE_THRESHOLD = 500;
const LOG_PAGE_SIZE = 100;
const UNFIXABLE_PREVIEW_LIMIT = 20;

function downloadTextFile(filename: string, content: string) {
  const blob = new Blob([content], { type: 'text/plain;charset=utf-8' });
  const url = URL.createObjectURL(blob);
  const anchor = document.createElement('a');
  anchor.href = url;
  anchor.download = filename;
  document.body.appendChild(anchor);
  anchor.click();
  anchor.remove();
  URL.revokeObjectURL(url);
}

function pad2(n: number): string {
  return String(n).padStart(2, '0');
}

function formatCompactTime(value?: string | null): string {
  if (!value) return '';
  const date = new Date(value);
  if (Number.isNaN(date.getTime())) return value;
  const now = new Date();
  const sameDay =
    date.getFullYear() === now.getFullYear() &&
    date.getMonth() === now.getMonth() &&
    date.getDate() === now.getDate();
  const hms = `${pad2(date.getHours())}:${pad2(date.getMinutes())}:${pad2(date.getSeconds())}`;
  if (sameDay) return hms;
  return `${pad2(date.getMonth() + 1)}/${pad2(date.getDate())} ${hms}`;
}

function importJobBadge(
  job: RemoteImportJob,
  zh: boolean
): {
  label: string;
  variant: 'default' | 'secondary' | 'success' | 'warning' | 'danger' | 'outline' | 'muted';
} {
  if (job.status === 'running' || job.status === 'pending') {
    return { label: zh ? '导入中' : 'Importing', variant: 'warning' };
  }
  if (job.status === 'stopped') {
    return { label: zh ? '已停止' : 'Stopped', variant: 'secondary' };
  }
  if (job.status === 'failed') {
    return { label: zh ? '失败' : 'Failed', variant: 'danger' };
  }
  const issues = (job.rejected || 0) + (job.failed || 0) + (job.degraded || 0) + (job.storage_stopped || 0);
  if (job.created === 0 && issues > 0) {
    return { label: zh ? '未入库' : 'None imported', variant: 'danger' };
  }
  if (issues > 0 || (job.skipped || 0) > 0) {
    return { label: zh ? '已完成 · 有异常' : 'Done · with issues', variant: 'warning' };
  }
  return { label: zh ? '已完成' : 'Completed', variant: 'success' };
}

function importLogBadge(
  status: string,
  zh: boolean
): {
  label: string;
  variant: 'default' | 'secondary' | 'success' | 'warning' | 'danger' | 'outline' | 'muted';
  isIssue: boolean;
} {
  switch (status) {
    case 'created':
      return { label: zh ? '已入库' : 'Imported', variant: 'success', isIssue: false };
    case 'skipped':
      return { label: zh ? '已存在跳过' : 'Duplicate', variant: 'secondary', isIssue: true };
    case 'rejected_invalid':
      return { label: zh ? '凭据失效已剔除' : 'Invalid · dropped', variant: 'danger', isIssue: true };
    case 'degraded':
      return { label: zh ? '已入库 · 异常' : 'Imported · degraded', variant: 'warning', isIssue: true };
    case 'storage_exhausted':
      return { label: zh ? '已入库 · 存储已满' : 'Imported · storage full', variant: 'warning', isIssue: true };
    case 'quota_exceeded':
      return { label: zh ? '超出套餐额度' : 'Quota exceeded', variant: 'danger', isIssue: true };
    default:
      return { label: zh ? '失败' : 'Failed', variant: 'danger', isIssue: true };
  }
}

export function BatchImportDialog({
  open,
  config,
  availableFamilies,
  enabledFamilies,
  activeJob,
  historyJobs,
  onJobStarted,
  onJobUpdated,
  onRefreshImported,
  onFamilyChange,
  onClose
}: Props) {
  const queryClient = useQueryClient();
  const text = useText();
  const copyText = text.remoteMailbox;
  const zh = useAppStore((state) => state.language) === 'zh-CN';
  const family = localizeFamily(config, text);
  const importCopy = text.remoteImport;
  const fileInputRef = useRef<HTMLInputElement | null>(null);

  const effectiveEnabledFamilies = useMemo<RemoteFamily[]>(() => {
    if (enabledFamilies && enabledFamilies.length > 0) return enabledFamilies;
    if (availableFamilies && availableFamilies.length > 0) return availableFamilies;
    return [config.family];
  }, [availableFamilies, config.family, enabledFamilies]);

  // 表单状态
  const [importText, setImportText] = useState('');
  const [note, setNote] = useState('');
  const [groupId, setGroupId] = useState<number | ''>('');
  const [tagId, setTagId] = useState<number | ''>('');
  const [verifyLive, setVerifyLive] = useState(false);
  const [fileName, setFileName] = useState('');
  const [cardDragOver, setCardDragOver] = useState(false);
  const [dragOver, setDragOver] = useState(false);
  const [dismissedFixText, setDismissedFixText] = useState<string | null>(null);
  const [forceEditorExpanded, setForceEditorExpanded] = useState(false);
  const [submitError, setSubmitError] = useState('');

  // 任务进度与最近记录视图状态
  const [activeTab, setActiveTab] = useState<DialogTab>('import');
  const [viewedJobRef, setViewedJobRef] = useState<{ family: RemoteFamily; id: number } | null>(null);
  const [logFilter, setLogFilter] = useState<LogFilter>('all');
  const [liveLogs, setLiveLogs] = useState<RemoteImportLog[]>([]);
  const [streamError, setStreamError] = useState<string | null>(null);
  const [logBeforeId, setLogBeforeId] = useState<number>(0);
  const [exportingIssues, setExportingIssues] = useState(false);
  const [triggeringRefresh, setTriggeringRefresh] = useState(false);

  const wasOpenRef = useRef(false);
  const onJobUpdatedRef = useRef(onJobUpdated);
  onJobUpdatedRef.current = onJobUpdated;
  const zhRef = useRef(zh);
  zhRef.current = zh;

  const viewedFamily = viewedJobRef?.family;
  const viewedId = viewedJobRef?.id;
  const streamBroken = Boolean(streamError);

  const groups = useQuery({
    queryKey: remoteMailboxKeys.groups(config.family),
    queryFn: () => listRemoteGroups(config.family),
    enabled: open
  });
  const tags = useQuery({
    queryKey: remoteMailboxKeys.tags(),
    queryFn: () => listRemoteTags(),
    enabled: open
  });

  // 弹窗内部在未外部传入 historyJobs 时也能独立读取历史记录
  const fallbackOutlookHistory = useQuery({
    queryKey: remoteMailboxKeys.importJobs('outlook'),
    queryFn: () => listRemoteImportJobs('outlook', 30),
    enabled: open && !historyJobs && effectiveEnabledFamilies.includes('outlook')
  });
  const fallbackGmailHistory = useQuery({
    queryKey: remoteMailboxKeys.importJobs('gmail'),
    queryFn: () => listRemoteImportJobs('gmail', 30),
    enabled: open && !historyJobs && effectiveEnabledFamilies.includes('gmail')
  });

  const mergedHistory = useMemo<FamilyImportJob[]>(() => {
    if (historyJobs) return historyJobs;
    const rows: FamilyImportJob[] = [];
    if (effectiveEnabledFamilies.includes('outlook') && fallbackOutlookHistory.data) {
      rows.push(...fallbackOutlookHistory.data.map((job) => ({ ...job, family: 'outlook' as const })));
    }
    if (effectiveEnabledFamilies.includes('gmail') && fallbackGmailHistory.data) {
      rows.push(...fallbackGmailHistory.data.map((job) => ({ ...job, family: 'gmail' as const })));
    }
    return rows.sort((a, b) => {
      const diff = (Date.parse(b.created_at || b.started_at || '') || 0) - (Date.parse(a.created_at || a.started_at || '') || 0);
      return diff !== 0 ? diff : b.id - a.id;
    });
  }, [effectiveEnabledFamilies, fallbackGmailHistory.data, fallbackOutlookHistory.data, historyJobs]);

  const effectiveActiveJob = useMemo<FamilyImportJob | null>(() => {
    if (activeJob && isImportJobActive(activeJob.status)) return activeJob;
    return mergedHistory.find((job) => isImportJobActive(job.status)) ?? null;
  }, [activeJob, mergedHistory]);

  // 每次打开弹窗：有运行中任务则直接聚焦到进度视图；否则重置表单准备新导入
  useEffect(() => {
    if (open && !wasOpenRef.current) {
      setSubmitError('');
      setStreamError(null);
      setLogBeforeId(0);
      setLogFilter('all');
      if (effectiveActiveJob) {
        setActiveTab('import');
        setViewedJobRef({ family: effectiveActiveJob.family, id: effectiveActiveJob.id });
      } else {
        setActiveTab('import');
        setViewedJobRef(null);
        setImportText('');
        setNote('');
        setGroupId('');
        setTagId('');
        setVerifyLive(false);
        setFileName('');
        setCardDragOver(false);
        setDragOver(false);
        setDismissedFixText(null);
        setForceEditorExpanded(false);
        if (fileInputRef.current) fileInputRef.current.value = '';
      }
    } else if (!open && wasOpenRef.current) {
      // 关闭弹窗后清除断流状态，确保下次重新打开时可重新建立实时流
      setStreamError(null);
    }
    wasOpenRef.current = open;
  }, [effectiveActiveJob, open]);

  // 若打开期间外部发现运行中任务且用户未手动查看历史，自动切到该任务进度
  useEffect(() => {
    if (!open || !effectiveActiveJob) return;
    if (activeTab === 'import' && !viewedJobRef) {
      setViewedJobRef({ family: effectiveActiveJob.family, id: effectiveActiveJob.id });
    }
  }, [activeTab, effectiveActiveJob, open, viewedJobRef]);

  // 切换目标服务商时清空已选分组与错误提示，避免跨服务商错绑分组
  useEffect(() => {
    setGroupId('');
    setSubmitError('');
    setDismissedFixText(null);
  }, [config.family]);

  // 切换查看的任务时重置日志流缓存与分页
  useEffect(() => {
    setLiveLogs([]);
    setStreamError(null);
    setLogBeforeId(0);
    setLogFilter('all');
  }, [viewedFamily, viewedId]);

  // 当前正在查看的导入任务详情
  const viewedJobFromList = useMemo(
    () =>
      viewedFamily && viewedId != null
        ? mergedHistory.find((row) => row.id === viewedId && row.family === viewedFamily) ?? null
        : null,
    [mergedHistory, viewedFamily, viewedId]
  );

  const jobDetailQuery = useQuery({
    queryKey: remoteMailboxKeys.importJob(viewedFamily ?? config.family, viewedId ?? 0),
    queryFn: () => getRemoteImportJob(viewedFamily!, viewedId!),
    enabled: Boolean(open && viewedFamily && viewedId),
    // 实时流正常连接时关闭 3s 重复轮询，仅在断流降级期间开启轮询
    refetchInterval: (query) => {
      if (!streamBroken) return false;
      const status = query.state.data?.status ?? viewedJobFromList?.status;
      return isImportJobActive(status) ? 3000 : false;
    }
  });

  const viewedJob: FamilyImportJob | null = useMemo(() => {
    if (!viewedFamily || viewedId == null) return null;
    const base = viewedJobFromList;
    const detail = jobDetailQuery.data;
    if (base && detail) return { ...mergeImportJob(base, detail), family: viewedFamily };
    if (detail) return { ...detail, family: viewedFamily };
    return base;
  }, [jobDetailQuery.data, viewedFamily, viewedId, viewedJobFromList]);

  const streamNeeded = Boolean(open && viewedJob && isImportJobActive(viewedJob.status));

  // 实时订阅导入任务进度与日志流（断流后稳定降级为轮询，避免死循环重连）
  useEffect(() => {
    if (!streamNeeded || !viewedFamily || !viewedId || streamBroken) return undefined;
    const jobFamily = viewedFamily;
    const jobId = viewedId;
    const controller = new AbortController();

    const unsubscribe = subscribeRemoteImportJobStream(
      jobFamily,
      jobId,
      {
        onEvent: (event) => {
          if (controller.signal.aborted) return;
          if (event.event === 'job' || event.event === 'done') {
            if (event.event === 'job' && !isImportJobActive(event.data.status)) return;
            const jobData = { ...event.data, family: jobFamily };
            queryClient.setQueryData<RemoteImportJob>(
              remoteMailboxKeys.importJob(jobFamily, jobId),
              (prev) => (prev ? mergeImportJob(prev, jobData) : jobData)
            );
            queryClient.setQueryData<RemoteImportJob[]>(
              remoteMailboxKeys.importJobs(jobFamily),
              (prev) => {
                const list = Array.isArray(prev) ? prev.slice() : [];
                const idx = list.findIndex((row) => row.id === jobData.id);
                if (idx >= 0) list[idx] = mergeImportJob(list[idx], jobData);
                else list.unshift(jobData);
                return list.slice(0, 30);
              }
            );
            onJobUpdatedRef.current?.(jobFamily, jobData);
            if (event.event === 'done') {
              void queryClient.invalidateQueries({ queryKey: remoteMailboxKeys.importJobs(jobFamily) });
              void queryClient.invalidateQueries({ queryKey: remoteMailboxKeys.importLogs(jobFamily, jobId) });
              void queryClient.invalidateQueries({ queryKey: ['remote-connections', jobFamily] });
            }
          }
          if (event.event === 'log') {
            if (event.data.job_id !== jobId) return;
            setLiveLogs((prev) => {
              if (prev.some((row) => row.id === event.data.id)) return prev;
              return [event.data, ...prev].slice(0, LOG_PAGE_SIZE + 1);
            });
          }
        },
        onError: () => {
          if (controller.signal.aborted) return;
          setStreamError(
            zhRef.current
              ? '实时连接已断开，自动切换为轮询更新'
              : 'Live stream disconnected; falling back to polling'
          );
          void queryClient.invalidateQueries({ queryKey: remoteMailboxKeys.importJob(jobFamily, jobId) });
          void queryClient.invalidateQueries({ queryKey: remoteMailboxKeys.importJobs(jobFamily) });
          void queryClient.invalidateQueries({ queryKey: remoteMailboxKeys.importLogs(jobFamily, jobId) });
        }
      },
      { signal: controller.signal }
    );

    return () => {
      controller.abort();
      unsubscribe();
    };
  }, [queryClient, streamBroken, streamNeeded, viewedFamily, viewedId]);

  const logsQuery = useQuery({
    queryKey: [
      ...remoteMailboxKeys.importLogs(viewedFamily ?? config.family, viewedId ?? 0),
      streamNeeded,
      logFilter,
      logBeforeId
    ],
    queryFn: ({ signal }) =>
      listRemoteImportLogs(
        viewedFamily!,
        {
          jobId: viewedId!,
          onlyIssues: logFilter === 'issues',
          limit: LOG_PAGE_SIZE + 1,
          beforeId: logBeforeId || undefined
        },
        signal
      ),
    enabled: Boolean(open && viewedFamily && viewedId && viewedJob),
    // 仅在同一导入任务 (family, jobId) 内切换筛选或翻页时保留旧页，切换任务时清空加载避免串显
    placeholderData: (prev, prevQuery) =>
      viewedFamily != null &&
      viewedId != null &&
      prevQuery?.queryKey[1] === viewedFamily &&
      prevQuery?.queryKey[2] === viewedId
        ? prev
        : undefined,
    gcTime: 0,
    refetchInterval: streamNeeded && streamBroken ? 3000 : false
  });

  const mergedLogs = useMemo(() => {
    if (!viewedJobRef) return [];
    const byId = new Map<number, RemoteImportLog>();
    for (const row of logsQuery.data ?? []) {
      if (row.job_id === viewedJobRef.id) byId.set(row.id, row);
    }
    if (!logBeforeId && streamNeeded) {
      for (const row of liveLogs) {
        if (row.job_id !== viewedJobRef.id) continue;
        if (logFilter === 'issues' && row.status === 'created') continue;
        byId.set(row.id, row);
      }
    }
    return Array.from(byId.values()).sort((a, b) => b.id - a.id);
  }, [liveLogs, logBeforeId, logFilter, logsQuery.data, streamNeeded, viewedJobRef]);

  const pageLogs = mergedLogs.slice(0, LOG_PAGE_SIZE);

  // 本地解析与智能自动修正分析（绝不静默改动原文）
  const analysis = useMemo(
    () => analyzeImportText(importText, config.family, config.defaultProvider),
    [config.defaultProvider, config.family, importText]
  );

  const showFixPrompt =
    analysis.fixSummary.hasFixes &&
    analysis.fixedValidCount > 0 &&
    dismissedFixText !== importText;

  const isLargeList =
    analysis.totalNonEmptyLines > LARGE_TEXT_LINE_THRESHOLD && !forceEditorExpanded;

  const loadFile = async (file: File) => {
    if (!isSupportedImportFile(file)) {
      toast.error(copyText.onlyTxtJson);
      return;
    }
    if (file.size > REMOTE_IMPORT_MAX_FILE_BYTES) {
      toast.error(
        zh
          ? `文件超过 10 MB 上限，请拆分后再导入`
          : `File exceeds the 10 MB limit`
      );
      return;
    }
    try {
      const raw = await file.text();
      const next = fileContentToImportText(raw, file.name);
      if (!next.trim()) {
        toast.error(copyText.fileEmpty);
        return;
      }
      setImportText(next);
      setFileName(file.name);
      setSubmitError('');
      setDismissedFixText(null);
      setForceEditorExpanded(false);
      const lineCount = next.split(/\r?\n/).filter((line) => line.trim()).length;
      toast.success(
        copyText.fileLoaded
          .replace('{name}', file.name)
          .replace('{count}', String(lineCount))
      );
    } catch {
      toast.error(copyText.readFileFailed);
    }
  };

  const applyFixedList = () => {
    if (!analysis.fixedText) return;
    setImportText(analysis.fixedText);
    setDismissedFixText(null);
    setSubmitError('');
    const droppedBad = analysis.unfixableCount;
    toast.success(
      droppedBad > 0
        ? zh
          ? `已采用修正后的 ${analysis.fixedValidCount} 条有效账号（已移除 ${droppedBad} 条无法修复的异常行）`
          : `Applied ${analysis.fixedValidCount} cleaned accounts (${droppedBad} unfixable rows removed)`
        : zh
          ? `已采用修正后的 ${analysis.fixedValidCount} 条账号清单`
          : `Applied cleaned list (${analysis.fixedValidCount} accounts)`
    );
  };

  const startImportMutation = useMutation({
    mutationFn: async () => {
      if (analysis.validItems.length === 0) {
        throw new Error(copyText.noValidRows);
      }
      if (analysis.overLimit) {
        throw new Error(
          zh
            ? `单次最多导入 ${REMOTE_IMPORT_MAX_ITEMS.toLocaleString()} 条账号（当前 ${analysis.validItems.length.toLocaleString()} 条）`
            : `Up to ${REMOTE_IMPORT_MAX_ITEMS.toLocaleString()} accounts per import job (got ${analysis.validItems.length.toLocaleString()})`
        );
      }
      const connections = analysis.validItems.map((item) => ({
        ...item.input,
        line: item.line
      }));
      return createRemoteImportJob({
        family: config.family,
        verify_live: verifyLive,
        note: note.trim() || undefined,
        group_id: groupId === '' ? undefined : Number(groupId),
        tag_ids: tagId === '' ? undefined : [Number(tagId)],
        connections
      });
    },
    onSuccess: async (job) => {
      setSubmitError('');
      const familyJob: FamilyImportJob = { ...job, family: config.family };
      queryClient.setQueryData(remoteMailboxKeys.importJob(config.family, job.id), familyJob);
      queryClient.setQueryData<RemoteImportJob[]>(
        remoteMailboxKeys.importJobs(config.family),
        (prev) => [familyJob, ...(prev ?? []).filter((row) => row.id !== job.id)].slice(0, 30)
      );
      onJobStarted?.(config.family, familyJob);
      setActiveTab('import');
      setViewedJobRef({ family: config.family, id: job.id });
      toast.success(
        zh
          ? `已开始后台导入（共 ${job.total} 个账号）`
          : `Background import started (${job.total} accounts)`
      );
    },
    onError: (err: Error) => {
      const msg = err.message || copyText.importFailed;
      setSubmitError(msg);
      toast.error(msg);
    }
  });

  const stopMutation = useMutation({
    mutationFn: ({ jobFamily, jobId }: { jobFamily: RemoteFamily; jobId: number }) =>
      stopRemoteImportJob(jobFamily, jobId),
    onSuccess: async (_, { jobFamily, jobId }) => {
      toast.success(zh ? '已发送停止请求，正在收尾当前条目' : 'Stop requested');
      await queryClient.invalidateQueries({ queryKey: remoteMailboxKeys.importJob(jobFamily, jobId) });
      await queryClient.invalidateQueries({ queryKey: remoteMailboxKeys.importJobs(jobFamily) });
    },
    onError: (err: Error) => toast.error(err.message)
  });

  const collectAllIssueLogs = async (jobFamily: RemoteFamily, jobId: number) => {
    const collected: RemoteImportLog[] = [];
    let cursor: number | undefined = undefined;
    for (let page = 0; page < 50; page++) {
      const rows = await listRemoteImportLogs(jobFamily, {
        jobId,
        onlyIssues: true,
        limit: 500,
        beforeId: cursor
      });
      if (!rows.length) break;
      collected.push(...rows);
      if (rows.length < 500) break;
      cursor = rows[rows.length - 1].id;
    }
    return collected;
  };

  const formatIssueLines = (rows: RemoteImportLog[]) =>
    rows
      .map((row) => {
        const badge = importLogBadge(row.status, zh);
        const linePrefix = row.line > 0 ? (zh ? `第${row.line}行` : `L${row.line}`) : '';
        const parts = [row.address || '-', badge.label, row.error || ''].filter(Boolean);
        return linePrefix ? `${linePrefix}\t${parts.join('\t')}` : parts.join('\t');
      })
      .join('\n');

  const handleCopyIssues = async () => {
    if (!viewedJob || exportingIssues) return;
    setExportingIssues(true);
    try {
      const rows = await collectAllIssueLogs(viewedJob.family, viewedJob.id);
      if (!rows.length) {
        toast.info(zh ? '本次导入没有异常或未导入记录' : 'No failed or skipped items');
        return;
      }
      await copy(formatIssueLines(rows), {
        toastMessage: zh
          ? `已复制 ${rows.length} 条未导入/异常清单（不含凭据）`
          : `Copied ${rows.length} issue rows (no secrets)`
      });
    } catch (err) {
      toast.error(err instanceof Error ? err.message : copyText.importFailed);
    } finally {
      setExportingIssues(false);
    }
  };

  const handleDownloadIssues = async () => {
    if (!viewedJob || exportingIssues) return;
    setExportingIssues(true);
    try {
      const rows = await collectAllIssueLogs(viewedJob.family, viewedJob.id);
      if (!rows.length) {
        toast.info(zh ? '本次导入没有异常或未导入记录' : 'No failed or skipped items');
        return;
      }
      downloadTextFile(
        `import_job_${viewedJob.id}_issues.txt`,
        formatIssueLines(rows)
      );
      toast.success(
        zh ? `已导出 ${rows.length} 条未导入/异常清单` : `Exported ${rows.length} issue rows`
      );
    } catch (err) {
      toast.error(err instanceof Error ? err.message : copyText.importFailed);
    } finally {
      setExportingIssues(false);
    }
  };

  const handleRefreshImported = async () => {
    if (!viewedJob || !onRefreshImported || triggeringRefresh) return;
    setTriggeringRefresh(true);
    try {
      const ids = new Set<number>();
      let cursor: number | undefined = undefined;
      for (let page = 0; page < 50; page++) {
        const rows = await listRemoteImportLogs(viewedJob.family, {
          jobId: viewedJob.id,
          status: 'created',
          limit: 500,
          beforeId: cursor
        });
        if (!rows.length) break;
        for (const row of rows) {
          if (row.connection_id && row.connection_id > 0) ids.add(row.connection_id);
        }
        if (rows.length < 500) break;
        cursor = rows[rows.length - 1].id;
      }
      const idList = Array.from(ids);
      if (!idList.length) {
        toast.info(zh ? '没有找到可刷新的新建账号' : 'No imported accounts available to refresh');
        return;
      }
      onRefreshImported(viewedJob.family, idList);
      onClose();
    } catch (err) {
      toast.error(err instanceof Error ? err.message : copyText.importFailed);
    } finally {
      setTriggeringRefresh(false);
    }
  };

  const clearInput = () => {
    setFileName('');
    setImportText('');
    setSubmitError('');
    setDismissedFixText(null);
    setForceEditorExpanded(false);
    if (fileInputRef.current) fileInputRef.current.value = '';
  };

  const resetToForm = () => {
    setViewedJobRef(null);
    setActiveTab('import');
    clearInput();
  };

  const openFilePicker = () => {
    if (startImportMutation.isPending) return;
    fileInputRef.current?.click();
  };

  if (!open) return null;

  const canSwitchFamily = Boolean(availableFamilies && availableFamilies.length > 1 && onFamilyChange);
  const textareaPlaceholder =
    config.family === 'gmail'
      ? zh
        ? '示例：user@gmail.com----应用专用密码'
        : 'Example: user@gmail.com----app_password'
      : zh
        ? '示例：user@outlook.com----client_id----refresh_token\n兼容 4 段格式（邮箱----密码----client_id----refresh_token，自动忽略密码）'
        : 'Example: user@outlook.com----client_id----refresh_token\nAlso supports 4-part format (email----password----client_id----refresh_token; password ignored)';

  const fixSummaryParts: string[] = [];
  if (analysis.fixSummary.formatFixedCount > 0) {
    fixSummaryParts.push(
      zh ? `格式微调 ${analysis.fixSummary.formatFixedCount} 行` : `${analysis.fixSummary.formatFixedCount} formatted`
    );
  }
  if (analysis.fixSummary.duplicateRemovedCount > 0) {
    fixSummaryParts.push(
      zh ? `去重 ${analysis.fixSummary.duplicateRemovedCount} 行` : `${analysis.fixSummary.duplicateRemovedCount} duplicates`
    );
  }
  if (analysis.fixSummary.blankLinesRemoved > 0) {
    fixSummaryParts.push(
      zh ? `清理空行 ${analysis.fixSummary.blankLinesRemoved} 行` : `${analysis.fixSummary.blankLinesRemoved} blank lines`
    );
  }

  const showingJobProgress = activeTab === 'import' && viewedJob !== null;
  const viewedProgress = viewedJob ? importJobProgress(viewedJob) : null;
  const viewedBadge = viewedJob ? importJobBadge(viewedJob, zh) : null;
  const viewedIsActive = Boolean(viewedJob && isImportJobActive(viewedJob.status));
  const viewedIssueTotal = viewedJob
    ? (viewedJob.skipped || 0) +
      (viewedJob.rejected || 0) +
      (viewedJob.degraded || 0) +
      (viewedJob.failed || 0) +
      (viewedJob.storage_stopped || 0)
    : 0;

  const submitDisabled =
    startImportMutation.isPending ||
    analysis.validItems.length === 0 ||
    analysis.overLimit ||
    Boolean(effectiveActiveJob);

  const primarySubmitLabel = (() => {
    const count = analysis.validItems.length;
    if (count === 0) return copyText.importButton;
    if (analysis.unfixableCount > 0) {
      return zh
        ? `跳过 ${analysis.unfixableCount} 条异常，导入 ${count} 个`
        : `Skip ${analysis.unfixableCount} invalid, import ${count}`;
    }
    if (verifyLive) {
      return zh ? `验活并导入 ${count} 个账号` : `Verify & import ${count}`;
    }
    return copyText.importCount.replace('{count}', String(count));
  })();

  return (
    <DialogShell
      open={open}
      onClose={onClose}
      className="modal-panel remote-dialog-panel remote-import-dialog"
      titleId="remote-import-title"
      ariaLabel={copyText.importAria}
    >
      <div className="modal-header remote-dialog-header remote-import-header">
        <div className="remote-import-header-title">
          <h2 id="remote-import-title">{copyText.importTitle}</h2>
          <p>
            {showingJobProgress && viewedJob
              ? `${remoteFamilyLabel(viewedJob.family, text)} · #${viewedJob.id}`
              : family.pageTitle}
          </p>
        </div>

        <div className="remote-import-header-right">
          {mergedHistory.length > 0 ? (
            <SegmentedTabs
              size="xs"
              variant="solid"
              value={activeTab}
              ariaLabel={zh ? '切换导入与最近记录' : 'Switch between import and recent jobs'}
              onValueChange={(next) => {
                setActiveTab(next as DialogTab);
                if (next === 'import' && effectiveActiveJob) {
                  setViewedJobRef({ family: effectiveActiveJob.family, id: effectiveActiveJob.id });
                }
              }}
              items={[
                {
                  value: 'import',
                  label: effectiveActiveJob
                    ? zh
                      ? '当前进度'
                      : 'Active'
                    : viewedJobRef
                      ? zh
                        ? '导入结果'
                        : 'Result'
                      : zh
                        ? '新建导入'
                        : 'New import'
                },
                {
                  value: 'history',
                  label: zh ? `最近记录 (${mergedHistory.length})` : `History (${mergedHistory.length})`
                }
              ]}
            />
          ) : null}
          <IconButton
            className="modal-close-btn"
            title={text.common.close}
            ariaLabel={text.common.close}
            onClick={onClose}
          >
            <X size={16} />
          </IconButton>
        </div>
      </div>

      {/* 视图 1：最近记录列表 */}
      {activeTab === 'history' ? (
        <>
          <div className="modal-body remote-dialog-body remote-import-history-body">
            {mergedHistory.length === 0 ? (
              <div className="remote-import-empty-history">
                <History size={20} aria-hidden="true" />
                <p>{zh ? '暂无导入记录' : 'No import history yet'}</p>
              </div>
            ) : (
              <div className="remote-import-history-list" role="list">
                {mergedHistory.map((job) => {
                  const prog = importJobProgress(job);
                  const badge = importJobBadge(job, zh);
                  const issues = (job.rejected || 0) + (job.failed || 0);
                  return (
                    <button
                      key={`${job.family}-${job.id}`}
                      type="button"
                      className="remote-import-history-item"
                      onClick={() => {
                        setViewedJobRef({ family: job.family, id: job.id });
                        setActiveTab('import');
                      }}
                    >
                      <div className="remote-import-history-top">
                        <span className="remote-import-history-lead">
                          <span className={`external-provider-badge is-${job.family}`}>
                            {remoteFamilyLabel(job.family, text)}
                          </span>
                          <strong>#{job.id}</strong>
                          <span className="remote-import-mode-chip">
                            {job.verify_live
                              ? zh
                                ? '验活拉信'
                                : 'Live verify'
                              : zh
                                ? '快速导入'
                                : 'Fast import'}
                          </span>
                        </span>
                        <span className="remote-import-history-right">
                          <span className="remote-import-history-time">
                            {formatCompactTime(job.created_at || job.started_at)}
                          </span>
                          <Badge size="sm" variant={badge.variant}>
                            {badge.label}
                          </Badge>
                        </span>
                      </div>

                      <div className="remote-import-mini-bar" aria-hidden="true">
                        {prog.okPct > 0 ? <span className="is-ok" style={{ width: `${prog.okPct}%` }} /> : null}
                        {prog.warnPct > 0 ? <span className="is-warn" style={{ width: `${prog.warnPct}%` }} /> : null}
                        {prog.failPct > 0 ? <span className="is-fail" style={{ width: `${prog.failPct}%` }} /> : null}
                      </div>

                      <div className="remote-import-history-meta">
                        <span>
                          {prog.done} / {prog.total}
                        </span>
                        <span className="remote-import-history-stats">
                          <span className="is-ok">{zh ? `入库 ${job.created}` : `${job.created} ok`}</span>
                          {job.rejected > 0 ? (
                            <span className="is-fail">{zh ? `剔除 ${job.rejected}` : `${job.rejected} dropped`}</span>
                          ) : null}
                          {job.skipped > 0 ? (
                            <span>{zh ? `跳过 ${job.skipped}` : `${job.skipped} skipped`}</span>
                          ) : null}
                          {issues > job.rejected ? (
                            <span className="is-fail">
                              {zh ? `失败 ${job.failed}` : `${job.failed} failed`}
                            </span>
                          ) : null}
                        </span>
                      </div>
                    </button>
                  );
                })}
              </div>
            )}
          </div>
          <div className="modal-footer remote-dialog-actions">
            {!effectiveActiveJob ? (
              <Button variant="secondary" leadingIcon={<Upload size={14} />} onClick={resetToForm}>
                {zh ? '新建导入' : 'New import'}
              </Button>
            ) : null}
            <Button variant="primary" onClick={onClose}>
              {text.common.close}
            </Button>
          </div>
        </>
      ) : showingJobProgress && viewedJob && viewedProgress && viewedBadge ? (
        /* 视图 2：实时进度与导入结果总结 */
        <>
          <div className="modal-body remote-dialog-body remote-import-progress-view">
            <div className="remote-import-job-hero">
              <div className="remote-import-job-hero-top">
                <div className="remote-import-job-hero-id">
                  <span className={`external-provider-badge is-${viewedJob.family}`}>
                    {remoteFamilyLabel(viewedJob.family, text)}
                  </span>
                  <strong>{zh ? `导入任务 #${viewedJob.id}` : `Import job #${viewedJob.id}`}</strong>
                  <span className="remote-import-mode-chip">
                    {viewedJob.verify_live
                      ? zh
                        ? '验活并剔除失效'
                        : 'Verify & drop invalid'
                      : zh
                        ? '快速导入'
                        : 'Fast import'}
                  </span>
                  <Badge size="sm" variant={viewedBadge.variant}>
                    {viewedBadge.label}
                  </Badge>
                </div>
                <span className="remote-import-job-hero-ratio">
                  {viewedProgress.done} / {viewedProgress.total} ({viewedProgress.percent}%)
                </span>
              </div>

              <div
                className="remote-import-track"
                role="progressbar"
                aria-valuemin={0}
                aria-valuemax={viewedProgress.total > 0 ? viewedProgress.total : 100}
                aria-valuenow={viewedProgress.done}
                aria-label={zh ? '批量导入进度' : 'Batch import progress'}
              >
                {viewedProgress.okPct > 0 ? (
                  <div className="remote-import-track-seg is-ok" style={{ width: `${viewedProgress.okPct}%` }} />
                ) : null}
                {viewedProgress.warnPct > 0 ? (
                  <div className="remote-import-track-seg is-warn" style={{ width: `${viewedProgress.warnPct}%` }} />
                ) : null}
                {viewedProgress.failPct > 0 ? (
                  <div className="remote-import-track-seg is-fail" style={{ width: `${viewedProgress.failPct}%` }} />
                ) : null}
              </div>

              <div className="remote-import-stat-grid">
                <div className="remote-import-stat-card">
                  <span>{zh ? '成功入库' : 'Imported'}</span>
                  <strong className="is-ok">{viewedJob.created}</strong>
                </div>
                <div className="remote-import-stat-card">
                  <span>{zh ? '剔除失效' : 'Dropped'}</span>
                  <strong className={viewedJob.rejected > 0 ? 'is-fail' : undefined}>
                    {viewedJob.rejected}
                  </strong>
                </div>
                <div className="remote-import-stat-card">
                  <span>{zh ? '重复跳过' : 'Skipped'}</span>
                  <strong>{viewedJob.skipped}</strong>
                </div>
                <div className="remote-import-stat-card">
                  <span>{zh ? '异常 / 失败' : 'Warn / Fail'}</span>
                  <strong className={viewedJob.failed + viewedJob.degraded + viewedJob.storage_stopped > 0 ? 'is-warn' : undefined}>
                    {viewedJob.failed + viewedJob.degraded + viewedJob.storage_stopped}
                  </strong>
                </div>
              </div>

              {viewedJob.storage_stopped > 0 ? (
                <p className="remote-import-notice-inline" role="status">
                  {zh
                    ? `有 ${viewedJob.storage_stopped} 个账号在拉取邮件时触发存储上限，账号已保留入库并停止写入剩余邮件。`
                    : `${viewedJob.storage_stopped} account(s) hit storage limit while pulling mail; kept imported and stopped pulling.`}
                </p>
              ) : null}
              {viewedJob.degraded > 0 ? (
                <p className="remote-import-notice-inline" role="status">
                  {zh
                    ? `有 ${viewedJob.degraded} 个账号遇到网络超时或服务商限流，已保留入库并标记为异常，避免误剔除。`
                    : `${viewedJob.degraded} account(s) hit temporary timeout/rate limit; kept imported as degraded.`}
                </p>
              ) : null}
            </div>

            <div className="remote-import-log-panel">
              {streamError && streamNeeded ? (
                <div className="remote-refresh-stream-warn" role="status">
                  {streamError}
                </div>
              ) : null}

              <div className="remote-import-log-head">
                <span className="remote-import-log-title">
                  {zh ? '执行明细' : 'Import log'}
                </span>
                <div className="remote-import-log-tools">
                  <div className="external-bulk-refresh-log-filter" role="group" aria-label={zh ? '明细筛选' : 'Log filter'}>
                    <button
                      type="button"
                      className={logFilter === 'all' ? 'is-active' : undefined}
                      onClick={() => {
                        setLogFilter('all');
                        setLogBeforeId(0);
                      }}
                    >
                      {zh ? '全部' : 'All'}
                    </button>
                    <button
                      type="button"
                      className={logFilter === 'issues' ? 'is-active' : undefined}
                      onClick={() => {
                        setLogFilter('issues');
                        setLogBeforeId(0);
                      }}
                    >
                      {zh ? `仅异常 (${viewedIssueTotal})` : `Issues (${viewedIssueTotal})`}
                    </button>
                  </div>

                  {logBeforeId > 0 ? (
                    <Button size="sm" variant="ghost" onClick={() => setLogBeforeId(0)}>
                      {zh ? '回到最新' : 'Latest'}
                    </Button>
                  ) : null}
                  {mergedLogs.length > LOG_PAGE_SIZE ? (
                    <Button
                      size="sm"
                      variant="ghost"
                      onClick={() => setLogBeforeId(pageLogs[LOG_PAGE_SIZE - 1].id)}
                    >
                      {zh ? '加载更早' : 'Older'}
                    </Button>
                  ) : null}
                </div>
              </div>

              <div className="remote-import-log-list" role="log" aria-live="polite">
                {logsQuery.isLoading && pageLogs.length === 0 ? (
                  <p className="remote-import-log-empty">{text.common.loading}</p>
                ) : pageLogs.length === 0 ? (
                  <p className="remote-import-log-empty">
                    {viewedIsActive
                      ? zh
                        ? '正在处理账号，稍后实时展示结果…'
                        : 'Processing accounts, live logs will appear shortly…'
                      : logFilter === 'issues'
                        ? zh
                          ? '本次导入没有异常或剔除记录'
                          : 'No issues recorded for this import'
                        : zh
                          ? '暂无执行记录'
                          : 'No log rows'}
                  </p>
                ) : (
                  pageLogs.map((row) => {
                    const badge = importLogBadge(row.status, zh);
                    return (
                      <div key={row.id} className="remote-import-log-row">
                        <div className="remote-import-log-main">
                          <span className="remote-import-log-addr" title={row.address}>
                            {row.address || (zh ? `第 ${row.line} 行` : `Line ${row.line}`)}
                          </span>
                          {row.line > 0 ? (
                            <span className="remote-import-log-line">
                              {zh ? `第 ${row.line} 行` : `L${row.line}`}
                            </span>
                          ) : null}
                          {row.imported_messages > 0 ? (
                            <span className="external-bulk-refresh-log-imported">
                              +{row.imported_messages}
                            </span>
                          ) : null}
                          <span className="remote-import-log-right">
                            <Badge size="sm" variant={badge.variant}>
                              {badge.label}
                            </Badge>
                          </span>
                        </div>
                        {row.error ? (
                          <div className="remote-import-log-err" title={row.error}>
                            {row.error}
                          </div>
                        ) : null}
                      </div>
                    );
                  })
                )}
              </div>
            </div>
          </div>

          <div className="modal-footer remote-dialog-actions remote-import-progress-footer">
            {viewedIsActive ? (
              <>
                {isImportJobStoppable(viewedJob.status) ? (
                  <Button
                    variant="ghost"
                    leadingIcon={<Square size={13} />}
                    disabled={stopMutation.isPending || Boolean(viewedJob.stop_requested)}
                    onClick={() =>
                      stopMutation.mutate({ jobFamily: viewedJob.family, jobId: viewedJob.id })
                    }
                  >
                    {viewedJob.stop_requested
                      ? zh
                        ? '正在停止…'
                        : 'Stopping…'
                      : zh
                        ? '停止导入'
                        : 'Stop import'}
                  </Button>
                ) : null}
                <Button variant="primary" onClick={onClose}>
                  {zh ? '后台运行' : 'Run in background'}
                </Button>
              </>
            ) : (
              <>
                <div className="remote-import-footer-left">
                  {viewedIssueTotal > 0 ? (
                    <>
                      <Button
                        variant="secondary"
                        size="sm"
                        leadingIcon={<Copy size={13} />}
                        loading={exportingIssues}
                        onClick={() => void handleCopyIssues()}
                      >
                        {zh ? '复制未导入清单' : 'Copy issues'}
                      </Button>
                      <Button
                        variant="ghost"
                        size="sm"
                        leadingIcon={<Download size={13} />}
                        loading={exportingIssues}
                        onClick={() => void handleDownloadIssues()}
                      >
                        {zh ? '导出清单' : 'Export'}
                      </Button>
                    </>
                  ) : null}
                  {!viewedJob.verify_live && viewedJob.created > 0 && onRefreshImported ? (
                    <Button
                      variant="secondary"
                      size="sm"
                      leadingIcon={<RefreshCw size={13} />}
                      loading={triggeringRefresh}
                      onClick={() => void handleRefreshImported()}
                    >
                      {zh ? '立即刷新这批账号' : 'Refresh imported'}
                    </Button>
                  ) : null}
                </div>
                <div className="remote-import-footer-right">
                  {!effectiveActiveJob ? (
                    <Button variant="secondary" onClick={resetToForm}>
                      {zh ? '继续导入' : 'Import more'}
                    </Button>
                  ) : null}
                  <Button variant="primary" onClick={onClose}>
                    {zh ? '完成' : 'Done'}
                  </Button>
                </div>
              </>
            )}
          </div>
        </>
      ) : (
        /* 视图 3：准备导入表单 */
        <>
          <div className="modal-body remote-dialog-body">
            {canSwitchFamily && availableFamilies && onFamilyChange ? (
              <div className="remote-dialog-family-bar">
                <span className="remote-dialog-family-label">{zh ? '目标服务商' : 'Provider'}</span>
                <SelectDropdown
                  size="sm"
                  className="remote-dialog-family-select"
                  value={config.family}
                  ariaLabel={zh ? '选择导入目标服务商' : 'Select import provider'}
                  disabled={startImportMutation.isPending}
                  onChange={(value) => onFamilyChange(value as RemoteFamily)}
                  options={availableFamilies.map((itemFamily) => ({
                    value: itemFamily,
                    label: remoteFamilyLabel(itemFamily, text)
                  }))}
                />
              </div>
            ) : null}

            <div className="remote-import-grid">
              <label className="api-key-field">
                <span>{copyText.pickGroup}</span>
                <SelectDropdown
                  className="form-select-dropdown"
                  value={groupId === '' ? '' : String(groupId)}
                  ariaLabel={copyText.pickGroup}
                  onChange={(value) => setGroupId(value ? Number(value) : '')}
                  options={[
                    { value: '', label: copyText.noGroup },
                    ...(groups.data || []).map((group) => ({ value: String(group.id), label: group.name }))
                  ]}
                />
              </label>

              <label className="api-key-field">
                <span>{copyText.tags}</span>
                <SelectDropdown
                  className="form-select-dropdown"
                  value={tagId === '' ? '' : String(tagId)}
                  ariaLabel={copyText.pickTag}
                  onChange={(value) => setTagId(value ? Number(value) : '')}
                  options={[
                    { value: '', label: copyText.noTag },
                    ...(tags.data || []).map((tag) => ({ value: String(tag.id), label: tag.name }))
                  ]}
                />
              </label>

              <label className="api-key-field remote-import-account-field">
                <span>{copyText.note}</span>
                <input
                  className="input"
                  value={note}
                  onChange={(event) => setNote(event.target.value)}
                  placeholder={copyText.notePlaceholder}
                />
              </label>

              {/* 验活拉信开关 */}
              <div className="remote-import-verify-row remote-import-account-field">
                <div className="remote-import-verify-copy">
                  <span className="title-with-help">
                    <strong>{zh ? '验活并剔除失效账号' : 'Verify & drop invalid accounts'}</strong>
                    <InfoTip
                      text={
                        zh
                          ? '开启后将在后台逐个实际拉取邮件验活：令牌/密码明确失效的直接剔除不入库、不占套餐额度；网络超时或存储已满则保留入库并标明原因。关闭则快速直接入库。'
                          : 'When enabled, pulls mail in the background to verify each account: invalid credentials are dropped without consuming quota; temporary timeouts or storage limits are kept with warnings.'
                      }
                    />
                  </span>
                  <span className="remote-import-verify-sub">
                    {verifyLive
                      ? zh
                        ? '导入时同步拉信测活，凭据失效直接剔除不占名额'
                        : 'Pulls mail during import and drops invalid credentials'
                      : zh
                        ? '默认快速入库，导入完成后可一键刷新这批账号'
                        : 'Fast import by default; refresh imported accounts right after'}
                  </span>
                </div>
                <Switch
                  checked={verifyLive}
                  disabled={startImportMutation.isPending}
                  aria-label={zh ? '验活并剔除失效账号' : 'Verify and drop invalid accounts'}
                  onCheckedChange={setVerifyLive}
                />
              </div>

              {/* 文件拖放导入区 */}
              <div className="api-key-field remote-import-account-field">
                <input
                  ref={fileInputRef}
                  type="file"
                  className="sr-only"
                  accept=".txt,.json,.csv,text/plain,application/json,text/csv"
                  onChange={(event) => {
                    const file = event.target.files?.[0];
                    if (file) void loadFile(file);
                    event.target.value = '';
                  }}
                />

                <div
                  role="button"
                  tabIndex={0}
                  aria-label={zh ? '拖拽或点击选择批量导入文件' : 'Drop or click to choose a batch import file'}
                  aria-disabled={startImportMutation.isPending || undefined}
                  className={`remote-dropzone-card${cardDragOver ? ' is-dragover' : ''}${fileName ? ' is-loaded' : ''}${startImportMutation.isPending ? ' is-pending' : ''}`}
                  onClick={openFilePicker}
                  onKeyDown={(event) => {
                    if (event.target !== event.currentTarget) return;
                    if (event.key === 'Enter' || event.key === ' ') {
                      event.preventDefault();
                      openFilePicker();
                    }
                  }}
                  onDragEnter={(event) => {
                    event.preventDefault();
                    setCardDragOver(true);
                  }}
                  onDragOver={(event) => {
                    event.preventDefault();
                    setCardDragOver(true);
                  }}
                  onDragLeave={(event) => {
                    event.preventDefault();
                    if (event.currentTarget.contains(event.relatedTarget as Node)) return;
                    setCardDragOver(false);
                  }}
                  onDrop={(event) => {
                    event.preventDefault();
                    setCardDragOver(false);
                    const file = event.dataTransfer.files?.[0];
                    if (file) void loadFile(file);
                  }}
                >
                  {fileName ? (
                    <div className="remote-dropzone-loaded">
                      <div className="remote-dropzone-file-info">
                        <span className="remote-dropzone-icon is-file" aria-hidden="true">
                          <FileText size={17} />
                        </span>
                        <div className="remote-dropzone-file-meta">
                          <span className="remote-dropzone-filename" title={fileName}>
                            {fileName}
                          </span>
                          <span className="remote-dropzone-file-sub">
                            {zh
                              ? `已载入 · ${analysis.validItems.length.toLocaleString()} 条有效`
                              : `Loaded · ${analysis.validItems.length.toLocaleString()} valid`}
                          </span>
                        </div>
                      </div>
                      <div className="remote-dropzone-loaded-actions">
                        <Button
                          variant="secondary"
                          size="sm"
                          disabled={startImportMutation.isPending}
                          onClick={(event) => {
                            event.stopPropagation();
                            openFilePicker();
                          }}
                        >
                          {zh ? '重新选择' : 'Replace'}
                        </Button>
                        <Button
                          variant="ghost"
                          size="sm"
                          disabled={startImportMutation.isPending}
                          onClick={(event) => {
                            event.stopPropagation();
                            clearInput();
                          }}
                        >
                          {zh ? '移除' : 'Remove'}
                        </Button>
                      </div>
                    </div>
                  ) : (
                    <div className="remote-dropzone-empty">
                      <span className="remote-dropzone-icon" aria-hidden="true">
                        <FileUp size={18} />
                      </span>
                      <div className="remote-dropzone-copy">
                        <span className="remote-dropzone-title">
                          {zh
                            ? '拖拽 .txt / .json / .csv 文件到此处，或点击选择'
                            : 'Drop .txt, .json, or .csv here, or click to browse'}
                        </span>
                        <div className="remote-dropzone-meta" aria-hidden="true">
                          <span className="remote-dropzone-format-pill">TXT</span>
                          <span className="remote-dropzone-format-pill">JSON</span>
                          <span className="remote-dropzone-format-pill">CSV</span>
                          <span className="remote-dropzone-limit">
                            · {zh ? `最多 ${REMOTE_IMPORT_MAX_ITEMS.toLocaleString()} 条 · 10 MB` : `Up to ${REMOTE_IMPORT_MAX_ITEMS.toLocaleString()} rows · 10 MB`}
                          </span>
                        </div>
                      </div>
                    </div>
                  )}
                </div>

                {/* 智能自动修正提示条：绝不静默篡改，明确询问用户是否采用 */}
                {showFixPrompt ? (
                  <div className="remote-import-fix-banner" role="status" aria-live="polite">
                    <div className="remote-import-fix-copy">
                      <Sparkles size={15} className="remote-import-fix-icon" aria-hidden="true" />
                      <span>
                        {zh
                          ? `发现 ${analysis.fixSummary.fixableCount} 处可自动修正（${fixSummaryParts.join(' · ')}），是否采用修正后的清单？`
                          : `Found ${analysis.fixSummary.fixableCount} auto-fixable issue(s) (${fixSummaryParts.join(' · ')}). Apply cleaned list?`}
                      </span>
                    </div>
                    <div className="remote-import-fix-actions">
                      <Button size="sm" variant="primary" onClick={applyFixedList}>
                        {zh ? '采用修正后的清单' : 'Use fixed list'}
                      </Button>
                      <Button
                        size="sm"
                        variant="ghost"
                        onClick={() => setDismissedFixText(importText)}
                      >
                        {zh ? '保持原文' : 'Keep original'}
                      </Button>
                    </div>
                  </div>
                ) : null}

                {/* 账号清单统计头 */}
                <div className="remote-import-account-head">
                  <span>{zh ? '账号清单（每行一条）' : 'Account lines (one per line)'}</span>
                  <div className="remote-import-file-actions">
                    <span
                      className={`remote-import-count-pill ${analysis.overLimit ? 'is-over' : analysis.validItems.length > 0 ? 'is-active' : ''}`}
                      aria-live="polite"
                    >
                      {zh
                        ? `有效 ${analysis.validItems.length.toLocaleString()}`
                        : `${analysis.validItems.length.toLocaleString()} valid`}
                    </span>
                    {analysis.duplicateCount > 0 ? (
                      <span className="remote-import-count-pill is-warn" aria-live="polite">
                        {zh ? `重复 ${analysis.duplicateCount}` : `${analysis.duplicateCount} dup`}
                      </span>
                    ) : null}
                    {analysis.unfixableCount > 0 ? (
                      <span className="remote-import-count-pill is-bad" aria-live="polite">
                        {zh ? `异常 ${analysis.unfixableCount}` : `${analysis.unfixableCount} invalid`}
                      </span>
                    ) : null}
                    {importText.trim().length > 0 ? (
                      <button
                        type="button"
                        className="remote-import-clear-btn"
                        disabled={startImportMutation.isPending}
                        onClick={clearInput}
                      >
                        {zh ? '清空' : 'Clear'}
                      </button>
                    ) : null}
                  </div>
                </div>

                {/* 大清单摘要防卡顿模式 / 常规可编辑文本域 */}
                {isLargeList ? (
                  <div className="remote-import-large-summary">
                    <div className="remote-import-large-head">
                      <span>
                        <CheckCircle2 size={15} aria-hidden="true" />
                        {zh
                          ? `已解析共 ${analysis.totalNonEmptyLines.toLocaleString()} 行（已启用大文件流畅模式）`
                          : `Parsed ${analysis.totalNonEmptyLines.toLocaleString()} lines (large-list mode)`}
                      </span>
                      <Button
                        size="sm"
                        variant="ghost"
                        onClick={() => setForceEditorExpanded(true)}
                      >
                        {zh ? '展开文本编辑' : 'Edit text'}
                      </Button>
                    </div>
                    <div className="remote-import-large-preview">
                      {analysis.validItems.slice(0, 5).map((item) => (
                        <div key={`${item.line}-${item.input.address}`}>
                          <span>{item.input.address}</span>
                          <em>{zh ? `第 ${item.line} 行` : `L${item.line}`}</em>
                        </div>
                      ))}
                      {analysis.validItems.length > 5 ? (
                        <div className="is-more">
                          {zh
                            ? `… 及其他 ${(analysis.validItems.length - 5).toLocaleString()} 条有效账号`
                            : `… and ${(analysis.validItems.length - 5).toLocaleString()} more valid accounts`}
                        </div>
                      ) : null}
                    </div>
                  </div>
                ) : (
                  <div
                    className={`remote-import-dropzone ${dragOver ? 'is-dragover' : ''}`}
                    onDragEnter={(event) => {
                      event.preventDefault();
                      setDragOver(true);
                    }}
                    onDragOver={(event) => {
                      event.preventDefault();
                      setDragOver(true);
                    }}
                    onDragLeave={(event) => {
                      event.preventDefault();
                      if (event.currentTarget.contains(event.relatedTarget as Node)) return;
                      setDragOver(false);
                    }}
                    onDrop={(event) => {
                      event.preventDefault();
                      setDragOver(false);
                      const file = event.dataTransfer.files?.[0];
                      if (file) void loadFile(file);
                    }}
                  >
                    <textarea
                      className="input mono-input remote-alias-textarea"
                      rows={8}
                      spellCheck={false}
                      value={importText}
                      onChange={(event) => {
                        setImportText(event.target.value);
                        setSubmitError('');
                        setDismissedFixText(null);
                        if (fileName) setFileName('');
                      }}
                      placeholder={textareaPlaceholder}
                    />
                    {dragOver ? (
                      <div className="remote-import-drop-mask" aria-hidden>
                        {copyText.dropToLoad}
                      </div>
                    ) : null}
                  </div>
                )}

                <span className="automation-hint">
                  {zh
                    ? '提交后在后台并发导入，可关闭窗口继续操作；系统绝不回显或落盘凭据明文。'
                    : 'Runs in the background after submit; you can close this window anytime. Secrets are never echoed.'}
                </span>

                {/* 无法自动修复的坏行列表（脱敏展示，不锁死有效行导入） */}
                {analysis.unfixableRows.length > 0 ? (
                  <div className="remote-import-bad-box" role="alert">
                    <div className="remote-import-bad-title">
                      {zh
                        ? `发现 ${analysis.unfixableRows.length} 行格式无法自动修复（可直接跳过并导入其余 ${analysis.validItems.length} 条有效账号）`
                        : `${analysis.unfixableRows.length} line(s) could not be auto-fixed (you can skip them and import the remaining ${analysis.validItems.length})`}
                    </div>
                    <div className="remote-import-results">
                      {analysis.unfixableRows.slice(0, UNFIXABLE_PREVIEW_LIMIT).map((row) => (
                        <div key={row.line} className="is-bad">
                          <strong>{row.masked}</strong> ·{' '}
                          {importCopy.errors[row.errorKey] || row.errorKey}
                        </div>
                      ))}
                      {analysis.unfixableRows.length > UNFIXABLE_PREVIEW_LIMIT ? (
                        <div className="remote-import-bad-more">
                          {zh
                            ? `仅展示前 ${UNFIXABLE_PREVIEW_LIMIT} 条，共 ${analysis.unfixableRows.length} 条异常行`
                            : `Showing first ${UNFIXABLE_PREVIEW_LIMIT} of ${analysis.unfixableRows.length} invalid rows`}
                        </div>
                      ) : null}
                    </div>
                  </div>
                ) : null}

                {analysis.overLimit ? (
                  <div className="automation-error-line" role="alert">
                    {zh
                      ? `单次最多导入 ${REMOTE_IMPORT_MAX_ITEMS.toLocaleString()} 条有效账号（当前 ${analysis.validItems.length.toLocaleString()} 条），请分批导入。`
                      : `Up to ${REMOTE_IMPORT_MAX_ITEMS.toLocaleString()} accounts per import job (currently ${analysis.validItems.length.toLocaleString()}).`}
                  </div>
                ) : null}

                {submitError && !analysis.overLimit ? (
                  <div className="automation-error-line" role="alert">
                    {submitError}
                  </div>
                ) : null}
              </div>
            </div>
          </div>

          <div className="modal-footer remote-dialog-actions">
            <Button variant="secondary" onClick={onClose}>
              {text.common.cancel}
            </Button>
            <Button
              variant="primary"
              loading={startImportMutation.isPending}
              disabled={submitDisabled}
              onClick={() => startImportMutation.mutate()}
            >
              {primarySubmitLabel}
            </Button>
          </div>
        </>
      )}
    </DialogShell>
  );
}
