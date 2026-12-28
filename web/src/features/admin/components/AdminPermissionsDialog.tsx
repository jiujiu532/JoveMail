import { useId, useState } from 'react';
import { useMutation } from '@tanstack/react-query';
import { X } from 'lucide-react';
import { patchJSON, type User } from '../../../api';
import { DialogShell, IconButton } from '../../../components/shared';
import { Button, Switch } from '../../../components/ui';
import { useText } from '../../../locales';
import { useAppStore } from '../../../store';
import { adminPermissions, isSiteRoot } from '../permissions';
import '../../../styles/automation.css';

export function AdminPermissionsDialog({ actor, target, onClose, onSaved }: {
  actor: User;
  target: User;
  onClose: () => void;
  onSaved: () => void;
}) {
  const text = useText();
  const zh = useAppStore((state) => state.language) === 'zh-CN';
  const id = useId();
  const [selected, setSelected] = useState(() => target.admin_permissions ?? []);
  const [demote, setDemote] = useState(false);
  const save = useMutation({
    mutationFn: () => patchJSON<User>(`/api/admin/users/${target.id}`, {
      role: demote ? 'user' : 'admin', admin_permissions: demote ? [] : selected
    }),
    retry: false,
    onSuccess: onSaved
  });
  if (!isSiteRoot(actor) || target.is_root || target.id === actor.id) return null;
  const eligible = target.enabled && target.email_verified === true;
  const hasChanges = demote || selected.length !== (target.admin_permissions?.length ?? 0) ||
    selected.some((key) => !target.admin_permissions?.includes(key));
  const canSave = hasChanges && !save.isPending && (demote || (eligible && selected.length > 0));
  return (
    <DialogShell className="modal-panel user-edit-modal" titleId={id} descriptionId={`${id}-account`} onClose={() => { if (!save.isPending) onClose(); }}>
      <div className="modal-header">
        <div>
          <h2 id={id}>{zh ? '管理权限' : 'Administrative access'}</h2>
          <p id={`${id}-account`} className="break-all font-mono text-xs">{target.email}</p>
        </div>
        <IconButton className="modal-close-btn" title={text.common.close} onClick={onClose} disabled={save.isPending}><X size={16} /></IconButton>
      </div>
      <form className="user-form" onSubmit={(event) => { event.preventDefault(); if (canSave) save.mutate(); }}>
        <p className="batch-notice-inset m-0">
          {zh ? '仅开放选中的管理功能。个人邮箱仍由本人管理，套餐与额度需单独设置。' : 'Only selected tools are granted. Personal mail stays private. Set plans and quotas separately.'}
        </p>
        {target.role === 'admin' && (
          <label className={`danger-inline-row${demote ? ' is-active' : ''}`}>
            <span className="danger-inline-row-label">
              <strong>{zh ? '撤销管理员身份及全部权限' : 'Remove administrator role and all permissions'}</strong>
            </span>
            <Switch size="sm" checked={demote} onCheckedChange={setDemote} disabled={save.isPending} />
          </label>
        )}
        {!eligible && !demote && (
          <p role="status" className="batch-notice-inset m-0">
            {zh ? '账号需先启用并验证邮箱才能授权。' : 'Enable and verify this account before granting access.'}
          </p>
        )}
        {!demote && eligible && (
          <fieldset className="admin-perm-grid" disabled={save.isPending}>
            {Object.entries(adminPermissions).map(([key, labels]) => (
              <label className="admin-perm-item" key={key}>
                <span className="toggle-row-label">{labels[zh ? 0 : 1]}</span>
                <Switch size="sm" checked={selected.includes(key)} aria-label={labels[zh ? 0 : 1]}
                  onCheckedChange={(checked) => setSelected((current) => checked ? [...current, key] : current.filter((p) => p !== key))} />
              </label>
            ))}
          </fieldset>
        )}
        {save.isError && <p role="alert" className="field-error">{zh ? '保存失败，请核对账号状态和权限后重试。' : 'Could not save. Check the account and permissions, then retry.'}</p>}
        <div className="modal-actions border-t border-[var(--border)] pt-3">
          <Button type="button" variant="secondary" disabled={save.isPending} onClick={onClose}>{text.common.cancel}</Button>
          <Button type="submit" variant={demote ? 'danger' : 'primary'} disabled={!canSave} loading={save.isPending}>
            {demote ? (zh ? '撤销全部管理权限' : 'Revoke all access') : (zh ? '保存管理权限' : 'Save permissions')}
          </Button>
        </div>
      </form>
    </DialogShell>
  );
}
