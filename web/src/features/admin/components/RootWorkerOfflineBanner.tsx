import { useContext } from 'react';
import { QueryClientContext, useQuery } from '@tanstack/react-query';
import { AlertTriangle, ArrowRight } from 'lucide-react';
import { api } from '../../../api';
import { useAuthzGeneration, useSessionUser } from '../../../hooks/useSessionUser';
import { buildUserAuthzSnapshot } from '../../../lib/authzGeneration';
import { queryKeys } from '../../../lib/queryKeys';
import { useAppStore } from '../../../store';
import type { components } from '../../../types/internal.generated';
import '../../../styles/dashboard.css';
import { isSiteRoot } from '../permissions';

export type AdminWorkerRoleStatus = components['schemas']['AdminWorkerRoleStatus'];
export type AdminWorkerRole = AdminWorkerRoleStatus['role'];
export type AdminWorkerStatusResponse = components['schemas']['AdminWorkerStatusResponse'];

export type RootWorkerOfflineBannerProps = {
  showTasksLink?: boolean;
  onOpenTasks?: () => void;
};

const WORKER_ROLE_LABELS: Record<AdminWorkerRole, { zh: string; en: string }> = {
  inbound: { zh: '入站邮件处理', en: 'Inbound mail' },
  refresh: { zh: '外部邮箱刷新', en: 'Remote refresh' },
  review: { zh: '批量收件核对', en: 'Batch review' },
  export: { zh: '后台数据导出', en: 'Background export' },
};

function formatWorkerRoleLabel(role: AdminWorkerRole, isZh: boolean): string {
  const entry = WORKER_ROLE_LABELS[role];
  if (!entry) return role;
  return isZh ? entry.zh : entry.en;
}

/**
 * 仅对站长（Root）轮询拆出执行节点健康状态（`GET /api/admin/workers/status`）：
 * - 非 Root 账号严格关闭查询（`enabled: false`），零网络请求；
 * - 缓存键绑定 `userId + authzScope` 并受 `ADMIN_QUERY_PERMISSION_MAP['admin-workers'] = { kind: 'root' }` 拦截与失权驱逐。
 */
// eslint-disable-next-line react-refresh/only-export-components
export function useRootWorkerStatus() {
  const sessionUser = useSessionUser();
  const authzState = useAuthzGeneration();
  const isRoot = isSiteRoot(sessionUser);
  const userId = sessionUser?.id ?? null;
  const authzScope =
    authzState.snapshot?.signature ??
    buildUserAuthzSnapshot(sessionUser)?.signature ??
    'anon';

  return useQuery<AdminWorkerStatusResponse>({
    queryKey: queryKeys.admin.workerStatus(userId, authzScope),
    queryFn: ({ signal }) =>
      api<AdminWorkerStatusResponse>('/api/admin/workers/status', { signal }),
    enabled: isRoot,
    refetchInterval: isRoot ? 30_000 : false,
    retry: false,
    staleTime: 15_000,
  });
}

function RootWorkerOfflineBannerInner({
  showTasksLink = false,
  onOpenTasks,
}: RootWorkerOfflineBannerProps) {
  const sessionUser = useSessionUser();
  const isRoot = isSiteRoot(sessionUser);
  const language = useAppStore((state) => state.language);
  const navigatePath = useAppStore((state) => state.navigatePath);
  const { data } = useRootWorkerStatus();

  if (!isRoot) return null;

  const offlineRoles = Array.isArray(data?.offline_roles)
    ? Array.from(new Set(data.offline_roles))
    : [];
  if (!data?.has_offline_external_roles || offlineRoles.length === 0) {
    return null;
  }

  const isZh = language === 'zh-CN';
  const roleLabels = offlineRoles.map((role) => formatWorkerRoleLabel(role, isZh));
  const roleLabelsText = roleLabels.join(isZh ? '、' : ', ');

  const offlineRoleSet = new Set<AdminWorkerRole>(offlineRoles);
  const waitingJobsTotal = Array.isArray(data.roles)
    ? data.roles.reduce((sum, item) => {
        if (!offlineRoleSet.has(item.role)) return sum;
        const waiting =
          typeof item.waiting_jobs === 'number' &&
          Number.isFinite(item.waiting_jobs) &&
          item.waiting_jobs > 0
            ? item.waiting_jobs
            : 0;
        return sum + waiting;
      }, 0)
    : 0;

  const headline = isZh
    ? `已拆出的执行节点离线：${roleLabelsText}`
    : offlineRoles.length > 1
      ? `External worker roles offline: ${roleLabelsText}`
      : `External worker role offline: ${roleLabelsText}`;

  const detail = isZh
    ? waitingJobsTotal > 0
      ? `当前共有 ${waitingJobsTotal} 项待排队作业。新任务仍会正常排队，节点恢复后将自动处理。`
      : '新任务仍会正常排队，节点恢复后将自动处理。'
    : waitingJobsTotal > 0
      ? `${waitingJobsTotal} queued ${waitingJobsTotal === 1 ? 'job' : 'jobs'} waiting. New tasks will still queue normally and process automatically once worker nodes recover.`
      : 'New tasks will still queue normally and process automatically once worker nodes recover.';

  const handleOpenTasks = () => {
    if (onOpenTasks) {
      onOpenTasks();
      return;
    }
    navigatePath('/admin/tasks');
  };

  return (
    <div
      className="dashboard-alert dashboard-alert-warning"
      role="alert"
      data-root-worker-offline-banner="true"
      data-offline-roles={offlineRoles.join(',')}
      style={{ alignItems: 'flex-start', flexWrap: 'wrap', gap: '0.6rem 0.85rem' }}
    >
      <AlertTriangle
        size={16}
        aria-hidden="true"
        style={{ flexShrink: 0, marginTop: '0.18rem' }}
      />
      <div
        style={{
          flex: '1 1 18rem',
          minWidth: 0,
          display: 'grid',
          gap: '0.2rem',
        }}
      >
        <span>{headline}</span>
        <span
          style={{
            color: 'var(--muted)',
            fontSize: '0.82rem',
            fontWeight: 400,
          }}
        >
          {detail}
        </span>
      </div>
      {showTasksLink && (
        <button
          type="button"
          className="btn-ghost"
          data-root-worker-tasks-link="true"
          style={{ marginLeft: 'auto', flexShrink: 0, alignSelf: 'center' }}
          onClick={handleOpenTasks}
        >
          <span>{isZh ? '查看管理任务中心' : 'Open Admin Tasks'}</span>
          <ArrowRight size={14} aria-hidden="true" />
        </button>
      )}
    </div>
  );
}

function RootWorkerOfflineBannerGate(props: RootWorkerOfflineBannerProps) {
  const sessionUser = useSessionUser();
  if (!isSiteRoot(sessionUser)) {
    return null;
  }
  return <RootWorkerOfflineBannerInner {...props} />;
}

/**
 * 站长（Root）专属拆出职责离线告警条：
 * - 仅物理挂载于后台概览（A01）与管理任务中心（A02），严禁进入个人任务中心依赖树；
 * - 默认一体模式、所有拆出职责在线或非 Root 账号下返回 null（零视觉占位、零拓扑泄露）；
 * - 无 QueryClientProvider 上下文（如独立快照/单测渲染 DashboardOverview）安全返回 null。
 */
export function RootWorkerOfflineBanner(props: RootWorkerOfflineBannerProps = {}) {
  const queryClient = useContext(QueryClientContext);
  if (!queryClient) {
    return null;
  }
  return <RootWorkerOfflineBannerGate {...props} />;
}
