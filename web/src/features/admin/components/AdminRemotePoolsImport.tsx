import { useRef, useState } from 'react';
import { useMutation, useQueryClient } from '@tanstack/react-query';
import { X } from 'lucide-react';
import { toast } from 'sonner';
import { ApiError, postJSON } from '../../../api';
import { DialogShell, IconButton, SelectDropdown } from '../../../components/shared';
import { Button, Input } from '../../../components/ui';
import { queryKeys } from '../../../lib/queryKeys';
import { useText } from '../../../locales';
import { invalidatePurchaseQuery } from '../../../pages/mail/usePurchaseCount';
import { useAppStore } from '../../../store';
import { defaultScopesFor } from '../../remote-mailbox/familyConfig';
import type { AdminRemoteInventoryItem, AdminRemotePool } from '../../remote-mailbox/remoteMailboxApi';
import '../../../styles/automation.css';

export function AdminRemotePoolsImport({ pool, onBack, onPick }: {
  pool: AdminRemotePool;
  onBack: () => void;
  onPick: (pool: AdminRemotePool) => void;
}) {
  const text = useText();
  const zh = useAppStore((state) => state.language === 'zh-CN');
  const client = useQueryClient();
  const [address, setAddress] = useState('');
  const [provider, setProvider] = useState('microsoft_graph');
  const [clientId, setClientId] = useState('');
  const credential = useRef<HTMLInputElement>(null);
  const [provided, setProvided] = useState(false);
  const email = address.trim().toLowerCase();
  const validEmail = /^[^\s@]+@[^\s@]+$/.test(email);
  const submit = useMutation({
    retry: false,
    networkMode: 'always',
    mutationFn: async () => {
      // 只在提交时读一次。凭据不进入 React 状态、查询缓存或变更参数。
      const input = credential.current;
      if (!input?.value.trim()) throw new Error('Missing input');
      const request = postJSON<AdminRemoteInventoryItem>('/api/admin/remote-inventory', {
        pool_id: pool.id, provider_kind: provider, address: email, client_id: clientId.trim(),
        secret_kind: 'oauth_refresh', secret: input.value.trim(), scopes: defaultScopesFor(provider)
      });
      input.value = '';
      setProvided(false);
      const result = await request;
      if (result?.access_mode !== 'pool' || result.pool_id !== pool.id || result.family !== pool.family ||
        result.address !== email || result.provider_kind !== provider || !Number.isSafeInteger(result.id) ||
        result.id < 1 || result.has_secret !== true) throw new Error('Unconfirmed inventory');
    },
    onSuccess: () => {
      toast.success(zh ? '已加入号池，请核对库存与开售状态。' : 'Mailbox added. Check inventory and availability.');
      onPick(pool);
    },
    onSettled: () => Promise.all([
      client.invalidateQueries({ queryKey: ['admin-remote-inventory'] }),
      invalidatePurchaseQuery(client, queryKeys.advancedCatalog)
    ])
  });
  const rejected = submit.error instanceof ApiError && [400, 409].includes(submit.error.status);
  const uncertain = submit.isError && !rejected;
  const ready = validEmail && !!clientId.trim() && provided && pool.enabled && pool.family === 'outlook' && !submit.isPending && !uncertain;
  return (
    <DialogShell open as="form" style={{ width: 'min(100%, 34rem)' }} titleId="pool-import-title" descriptionId="pool-import-desc" onClose={onBack}
      closeOnEscape={!submit.isPending} closeOnBackdrop={!submit.isPending} onSubmit={(event) => {
        event.preventDefault();
        if (ready) submit.mutate();
      }}>
      <div className="modal-header">
        <div className="min-w-0">
          <h2 id="pool-import-title" className="truncate">{zh ? '补充库存' : 'Add inventory'} · #{pool.id} {pool.name}</h2>
          <p id="pool-import-desc">{zh ? '仅限站点管理的 Outlook 邮箱。开售后可分配给其他用户，站点保留邮件。'
            : 'Use only site-managed Outlook mailboxes. They can be leased to others. The site retains mail.'}</p>
        </div>
        <IconButton className="modal-close-btn" title={text.common.close} disabled={submit.isPending} onClick={onBack}>
          <X size={16} />
        </IconButton>
      </div>
      <div className="modal-body grid min-h-0 gap-3.5 overflow-y-auto text-sm">
        <div className="grid gap-1.5">
          <span className="text-xs font-medium text-[var(--muted)]">{text.adminPlaceholders.colProvider}</span>
          <SelectDropdown ariaLabel={text.adminPlaceholders.colProvider} value={provider} disabled={submit.isPending || uncertain}
            onChange={setProvider} options={[
              { value: 'microsoft_graph', label: text.remoteMailbox.providerGraph },
              { value: 'microsoft_imap', label: text.remoteMailbox.providerMsImap }
            ]} />
        </div>
        <label className="grid gap-1.5">
          <span className="text-xs font-medium text-[var(--muted)]">{zh ? '库存邮箱地址' : 'Inventory email address'}</span>
          <Input type="email" autoComplete="off" value={address} disabled={submit.isPending || uncertain}
            invalid={!!email && !validEmail} onChange={(event) => setAddress(event.target.value)} />
        </label>
        <label className="grid gap-1.5">
          <span className="text-xs font-medium text-[var(--muted)]">Client ID</span>
          <Input autoComplete="off" value={clientId} disabled={submit.isPending || uncertain} onChange={(event) => setClientId(event.target.value)} />
        </label>
        <label className="grid gap-1.5">
          <span className="text-xs font-medium text-[var(--muted)]">{zh ? '刷新令牌（提交后清空）' : 'Refresh token (cleared on submit)'}</span>
          <Input ref={credential} type="password" autoComplete="new-password" disabled={submit.isPending || uncertain}
            onChange={(event) => setProvided(!!event.target.value.trim())} />
        </label>
        {submit.isError && <p role="alert" className="batch-alert-banner m-0">{rejected
          ? (zh ? '未入库。请核对地址是否重复及应用信息，重新填写凭据。' : 'Not added. Check the address and application, then re-enter the credential.')
          : (zh ? '入库结果未确认，请先查看库存，避免重复提交。' : 'Addition unconfirmed. Review inventory before resubmitting.')}</p>}
      </div>
      <div className="modal-footer">
        <Button type="button" variant="secondary" disabled={submit.isPending} onClick={onBack}>{text.common.cancel}</Button>
        {uncertain ? <Button type="button" onClick={() => onPick(pool)}>{zh ? '查看库存' : 'View stock'}</Button>
          : <Button type="submit" variant="primary" disabled={!ready} loading={submit.isPending}>{zh ? '加入号池' : 'Add to pool'}</Button>}
      </div>
    </DialogShell>
  );
}
