import { useState } from 'react';
import { postJSON } from '../../../api';
import type { MeResponse } from '../../../types';
import { hasAdminPermission } from '../permissions';
import { useMutation, useQuery, useQueryClient } from '@tanstack/react-query';
import { Layers, Plus, X } from 'lucide-react';
import { toast } from 'sonner';
import { ConfirmModal, DialogShell, EmptyState, IconButton, PaginationControls } from '../../../components/shared';
import { Button, Input } from '../../../components/ui';
import { queryKeys } from '../../../lib/queryKeys';
import { PURCHASABLE_FAMILY } from '../../../lib/remoteFamilies';
import { useText } from '../../../locales';
import { invalidatePurchaseQuery } from '../../../pages/mail/usePurchaseCount';
import { useAppStore } from '../../../store';
import {
  createAdminRemotePool, listAdminRemotePools, remoteMailboxKeys, updateAdminRemoteInventory,
  type AdminRemoteInventoryItem, type AdminRemotePool, type InventoryAction
} from '../../remote-mailbox/remoteMailboxApi';

import { AdminRemotePoolsImport } from './AdminRemotePoolsImport';
import '../../../styles/automation.css';

const family = PURCHASABLE_FAMILY;

export function AdminRemotePoolsManager({ onPick, onClose }: {
  onPick: (pool: AdminRemotePool) => void;
  onClose: () => void;
}) {
  const zh = useAppStore((s) => s.language) === 'zh-CN';
  const text = useText();
  const client = useQueryClient();
  const [name, setName] = useState('');
  const [page, setPage] = useState(1);
  const [target, setTarget] = useState<AdminRemotePool | null>(null);
  const pools = useQuery({
    queryKey: remoteMailboxKeys.adminPools(family, page),
    queryFn: () => listAdminRemotePools(family, page),
    retry: false
  });
  const create = useMutation({
    networkMode: 'always',
    retry: false,
    mutationFn: async (label: string) => {
      const result = await createAdminRemotePool(family, label);
      if (!Number.isSafeInteger(result?.id) || result.id <= 0 || result.family !== family || result.name !== label || !result.enabled) {
        throw new Error('Unconfirmed pool');
      }
    },
    onSuccess: () => {
      setName('');
      setPage(1);
      toast.success(zh ? '号池已创建，请核对库存。' : 'Pool created. Check its inventory.');
    },
    onSettled: () => client.invalidateQueries({ queryKey: ['admin-remote-pools', family] })
  });
  const ready = pools.isSuccess && Array.isArray(pools.data?.items) && pools.data.items.every((row) =>
    row?.family === family && Number.isSafeInteger(row.id) && row.id > 0 && row.name && typeof row.enabled === 'boolean');
  const canCreate = ready && !pools.isFetching && !!name.trim() && !create.isPending && !create.isError;
  if (target) return <AdminRemotePoolsImport pool={target} onBack={() => setTarget(null)} onPick={onPick} />;
  return (
    <DialogShell open className="modal-panel" style={{ width: 'min(100%, 38rem)' }} titleId="pool-manager-title" descriptionId="pool-manager-desc"
      onClose={onClose} closeOnBackdrop={!create.isPending} closeOnEscape={!create.isPending}>
      <div className="modal-header">
        <div>
          <h2 id="pool-manager-title">{zh ? '管理 Outlook 号池' : 'Manage Outlook pools'}</h2>
          <p id="pool-manager-desc">{zh ? '新池默认启用。库存接入后，只有交接核验通过的邮箱可供随机租用。'
            : 'New pools are enabled. Only inventory that passes handover checks can be rented at random.'}</p>
        </div>
        <IconButton className="modal-close-btn" title={text.common.close} disabled={create.isPending} onClick={onClose}><X size={16} /></IconButton>
      </div>
      <div className="modal-body grid min-h-0 gap-3.5 text-sm">
        <form className="flex min-w-0 flex-wrap items-center gap-2" onSubmit={(event) => {
          event.preventDefault();
          if (canCreate) create.mutate(name.trim());
        }}>
          <Input className="min-w-0 flex-1" controlSize="sm" value={name} disabled={create.isPending}
            placeholder={zh ? '号池名称' : 'Pool name'} aria-label={zh ? '号池名称' : 'Pool name'}
            onChange={(event) => { setName(event.target.value); if (create.isError) create.reset(); }} />
          <Button type="submit" size="sm" variant="primary" leadingIcon={<Plus size={14} />} loading={create.isPending}
            disabled={!canCreate}>{zh ? '创建号池' : 'Create pool'}</Button>
        </form>
        {create.isError && <p role="alert" className="batch-alert-banner m-0">{zh ? '创建结果未确认，请先刷新并核对列表。' : 'Creation unconfirmed. Refresh and check the list.'}</p>}
        <div className="flex flex-wrap items-center justify-between gap-2 border-t border-[var(--border)] pt-3 text-sm">
          <strong className="text-[var(--foreground)]">{zh ? 'Outlook 号池' : 'Outlook pools'}</strong>
          <Button size="sm" variant="ghost" disabled={create.isPending} loading={pools.isFetching} onClick={async () => {
            const result = await pools.refetch();
            if (result.isSuccess && create.isError) create.reset();
          }}>{text.common.refresh}</Button>
        </div>
        {pools.isPending ? <p role="status" className="m-0 text-xs text-[var(--muted)]">{text.common.loading}</p> : !ready ? (
          <p role="alert" className="batch-alert-banner m-0">{zh ? '无法核对号池，请刷新。' : 'Could not verify pools. Refresh the list.'}</p>
        ) : pools.data.items.length ? (
          <ul className="min-h-0 divide-y divide-[var(--border)] overflow-y-auto rounded-lg border border-[var(--border)] px-2.5">
            {pools.data.items.map((row) => (
              <li key={row.id} className="admin-pool-row text-sm">
                <div className="admin-pool-row-main">
                  <span className="font-mono text-xs text-[var(--muted)]">#{row.id}</span>
                  <span className="min-w-0 truncate font-medium text-[var(--foreground)]" title={row.name}>· {row.name}</span>
                  <span className={`status-pill ${row.enabled ? 'status-ok' : 'status-warn'}`}>
                    {row.enabled ? (zh ? '已启用' : 'Enabled') : (zh ? '已停用' : 'Disabled')}
                  </span>
                </div>
                <div className="admin-pool-row-actions">
                  <Button size="sm" variant="secondary" disabled={!row.enabled || create.isPending || pools.isFetching}
                    onClick={() => setTarget(row)}>{zh ? '补充库存' : 'Add inventory'}</Button>
                  <Button size="sm" variant="ghost" disabled={create.isPending || pools.isFetching}
                    onClick={() => onPick(row)}>{zh ? '查看库存' : 'View stock'}</Button>
                </div>
              </li>
            ))}
          </ul>
        ) : <EmptyState variant="quiet" icon={<Layers size={16} />} label={zh ? '还没有号池，请先创建一个。' : 'Create your first pool.'} />}
        {ready && pools.data.total_pages > 1 && <PaginationControls page={pools.data.page}
          totalItems={pools.data.total} totalPages={pools.data.total_pages} onPageChange={(next) => {
            if (!create.isPending) setPage(next);
          }} />}
      </div>
    </DialogShell>
  );
}

type InventoryRow = AdminRemoteInventoryItem & { read_revision?: string };
type Action = InventoryAction | 'recover';
export type InventoryChange = { action: Action; row: InventoryRow };

const actions = {
  return: ['收回租约', 'End lease'],
  revoke: ['撤销并隔离', 'Revoke and isolate'],
  release: ['解除隔离', 'Release from quarantine'],
  recover: ['核实中断', 'Check interrupted read']
};

function usable(row: InventoryRow) {
  return ['initial', 'ready', 'healthy'].includes(row.status);
}

export function InventoryStatus({ row }: { row: InventoryRow }) {
  const labels = useText().adminPlaceholders;
  const zh = useAppStore((s) => s.language) === 'zh-CN';
  const available = usable(row) && !row.assignment_id && !row.read_revision;
  const statuses: Record<string, [string, string]> = {
    available: available ? [labels.inventoryAvailable, 'status-ok'] : [zh ? '异常停供' : 'Unavailable', 'status-bad'],
    assigned: [labels.inventoryAssigned, 'status-warn'],
    reading: [zh ? '读取中' : 'Reading', 'status-warn'],
    handover: [zh ? '交接中' : 'Handover pending', 'status-warn'],
    revoking: [zh ? '撤销中' : 'Revocation pending', 'status-warn'],
    quarantine: [labels.inventoryQuarantine, 'status-warn'],
    expired: [labels.inventoryExpired, 'status-bad'],
    retired: [labels.inventoryRetired, 'status-bad']
  };
  const [label, tone] = Object.hasOwn(statuses, row.inventory_status) ? statuses[row.inventory_status]
    : [zh ? '状态待核对' : 'Unknown status', 'status-warn'];
  return <span className={`status-pill ${tone}`}>{label}</span>;
}

function canChangeInventory(row: InventoryRow, action: Action) {
  if (row.access_mode !== 'pool' || !Number.isSafeInteger(row.id) || row.id < 1 || !row.address ||
    !Number.isSafeInteger(row.pool_id) || row.pool_id < 1 || !Number.isSafeInteger(row.access_generation) || row.access_generation < (action === 'release' ? 0 : 1)) return false;
  if (action === 'recover') return ['reading', 'handover', 'revoking'].includes(row.inventory_status) &&
    typeof row.read_revision === 'string' && /^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/.test(row.read_revision);
  if (action === 'release') return row.inventory_status === 'quarantine' && usable(row) && !row.read_revision && !row.assignment_id && !row.assignee_user_id;
  return ['assigned', 'reading'].includes(row.inventory_status) && row.assignment_status === 'active' &&
    !!row.assignment_id && !!row.assignee_user_id && !!row.expires_at && Date.parse(row.expires_at) > Date.now();
}

function confirmedChange({ row, action }: InventoryChange, result: InventoryRow) {
  if (result?.id !== row.id || result.access_mode !== 'pool' || result.pool_id !== row.pool_id ||
    result.address !== row.address || result.access_generation !== row.access_generation) return false;
  if (action === 'recover' && result.inventory_status === 'assigned') {
    return row.inventory_status === 'reading' && !result.read_revision && !!row.assignment_id &&
      result.assignment_status === 'active' && result.assignment_id === row.assignment_id &&
      result.assignee_user_id === row.assignee_user_id && result.expires_at === row.expires_at;
  }
  if (result.assignment_id || result.assignee_user_id) return false;
  switch (action) {
    case 'recover': return result.inventory_status === 'quarantine' && !result.read_revision;
    case 'release': return result.inventory_status === 'available';
    case 'revoke': return ['revoking', 'quarantine'].includes(result.inventory_status);
    case 'return': return ['handover', 'quarantine', 'available'].includes(result.inventory_status);
  }
}

export function InventoryActions({ row, disabled, onChange }: {
  row: AdminRemoteInventoryItem;
  disabled: boolean;
  onChange: (change: InventoryChange) => void;
}) {
  const zh = useAppStore((s) => s.language) === 'zh-CN';
  const choices = (['return', 'revoke', 'release', 'recover'] as const).filter((action) => canChangeInventory(row, action));
  if (!choices.length) return '—';
  return <div className="table-actions">{choices.map((action) => (
    <Button key={action} size="sm" variant={action === 'revoke' ? 'danger' : 'secondary'} disabled={disabled}
      onClick={() => onChange({ action, row })}>{actions[action][zh ? 0 : 1]}</Button>
  ))}</div>;
}

export function InventoryConfirmation({ change, readCurrent, onClose }: {
  change: InventoryChange;
  readCurrent: () => Promise<InventoryRow | undefined>;
  onClose: () => void;
}) {
  const zh = useAppStore((s) => s.language) === 'zh-CN';
  const client = useQueryClient();
  const { row, action } = change;
  const effects = {
    return: zh ? '立即结束本次租约，保留邮件，交接核验通过后可再次随机分配。' : 'End this lease now. Mail is retained. Reassignment requires handover checks.',
    revoke: zh ? '立即结束本次租约，保留邮件并将库存隔离，暂停分配。' : 'End this lease now. Keep the mail and isolate the mailbox from allocation.',
    release: zh ? '请先确认异常已排除。通过交接核验后可再次随机分配。' : 'Check that the issue is resolved. Allocation resumes after handover checks.',
    recover: zh ? '请核实原读取进程已停止。仍在读取时请取消。有效租约恢复给原用户，其余进入隔离，需另行核验放行。'
      : 'Verify the original reader has stopped. Cancel if it is running. Active leases resume for the same user. Other mailboxes require a separate quarantine review.'
  };
  const mutation = useMutation({
    retry: false,
    networkMode: 'always',
    mutationFn: async () => {
      // 地址可重复出租，提交前按原库存、租约和代际重新核对，不能作用于后来接手的人。
      const actor = client.getQueryData<MeResponse>(queryKeys.me)?.user;
      const current = await readCurrent();
      const latestActor = client.getQueryData<MeResponse>(queryKeys.me)?.user;
      if (!hasAdminPermission(latestActor, 'inventory') || actor?.id !== latestActor?.id ||
        !current || !canChangeInventory(current, action) || current.id !== row.id || current.address !== row.address ||
        current.pool_id !== row.pool_id || current.assignment_id !== row.assignment_id || current.assignee_user_id !== row.assignee_user_id ||
        current.access_generation !== row.access_generation || current.expires_at !== row.expires_at ||
        current.inventory_status !== row.inventory_status || current.read_revision !== row.read_revision) return false;
      // 中断核实与普通放行共用同一路径，恢复请求还必须带原编号和停机确认。
      const result = action === 'recover'
        ? await postJSON<InventoryRow>(`/api/admin/remote-inventory/${row.id}/release`, {
          read_revision: row.read_revision, access_generation: row.access_generation, confirmed_stopped: true
        })
        : await updateAdminRemoteInventory(row, action);
      if (!confirmedChange(change, result)) throw new Error('Unconfirmed inventory change');
      return true;
    },
    onSuccess: (changed) => {
      if (changed) toast.success(zh ? '库存状态已更新' : 'Inventory status updated');
      else toast.error(zh ? '无法确认原租约或库存状态，本次未提交。' : 'The lease or inventory could not be verified. No change submitted.');
    },
    onError: () => toast.error(zh ? '操作未确认，请核对最新库存。' : 'Change unconfirmed. Check the latest inventory.'),
    onSettled: async (changed) => {
      if (changed !== false) await Promise.all([
        client.invalidateQueries({ queryKey: ['admin-remote-inventory'] }),
        invalidatePurchaseQuery(client, queryKeys.advancedCatalog),
        invalidatePurchaseQuery(client, queryKeys.quotaUsage),
        client.invalidateQueries({ queryKey: ['remote-connections', row.family] })
      ]);
      onClose();
    }
  });
  return <ConfirmModal open danger={action !== 'release'} title={actions[action][zh ? 0 : 1]}
    description={`${row.address} ${row.assignment_id ? `· ${zh ? '租约' : 'Lease'} #${row.assignment_id}` : ''} · ${effects[action]}`}
    requireType={action === 'recover' ? row.address : undefined}
    confirmText={action === 'recover' ? (zh ? '已核实进程停止，恢复状态' : 'Reader stopped, recover state') : undefined}
    confirmLoading={mutation.isPending} onConfirm={() => mutation.mutate()} onCancel={onClose}>
    {(action === 'recover' || action === 'release') && <p className="break-all text-xs text-[var(--muted)]">
      {zh ? '代际' : 'Generation'} {row.access_generation}
      {action === 'recover' && <> · {zh ? '读取编号' : 'Read ID'} {row.read_revision}</>}
    </p>}
  </ConfirmModal>;
}
