import { useId, useState } from 'react';
import { useMutation } from '@tanstack/react-query';
import { X } from 'lucide-react';
import { ApiError, isClientVersionMismatchError, putJSON, type User } from '../../../api';
import { DialogShell, IconButton } from '../../../components/shared';
import { Button, Switch } from '../../../components/ui';
import { useText } from '../../../locales';
import { useAppStore } from '../../../store';
import {
  adminPermissions,
  hasBusinessAdminPermission,
  isSiteRoot,
  sanitizeAdminPermissions
} from '../permissions';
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
  const initialPermissions = sanitizeAdminPermissions(target.admin_permissions ?? []);
  const [selected, setSelected] = useState<string[]>(() => initialPermissions);
  const [demoteSwitch, setDemoteSwitch] = useState(false);
  const [confirmDemote, setConfirmDemote] = useState(false);

  const hasBusiness = hasBusinessAdminPermission(selected);
  const isDemoting = target.role === 'admin' && (demoteSwitch || !hasBusiness);
  const expectedRevision = Math.max(1, target.authz_revision ?? 1);

  const save = useMutation({
    mutationFn: () => putJSON<User>(`/api/admin/users/${target.id}/authorization`, {
      role: isDemoting ? 'user' : 'admin',
      admin_permissions: isDemoting ? [] : sanitizeAdminPermissions(selected),
      expected_authz_revision: expectedRevision,
      confirm_demote: isDemoting ? confirmDemote : false
    }),
    retry: false,
    onSuccess: onSaved
  });

  if (!isSiteRoot(actor) || target.is_root || target.id === actor.id) return null;

  const eligible = target.enabled && target.email_verified === true;
  const effectiveSelected = isDemoting ? [] : sanitizeAdminPermissions(selected);
  const hasChanges = isDemoting ||
    target.role !== 'admin' ||
    effectiveSelected.length !== initialPermissions.length ||
    effectiveSelected.some((key) => !initialPermissions.includes(key));
  const canSave = hasChanges && !save.isPending && (
    isDemoting ? confirmDemote : (eligible && hasBusiness)
  );

  const handleTogglePermission = (key: string, checked: boolean) => {
    setSelected((current) => {
      const next = checked
        ? (current.includes(key) ? current : [...current, key])
        : current.filter((item) => item !== key);
      // 取消最后一项业务权限时联动清除 exports，禁止出现“仅 exports”的中间态。
      if (!hasBusinessAdminPermission(next)) {
        return [];
      }
      return next;
    });
    if (checked && key !== 'exports') {
      setDemoteSwitch(false);
      setConfirmDemote(false);
    } else if (!checked) {
      setConfirmDemote(false);
    }
  };

  const handleToggleDemote = (checked: boolean) => {
    setDemoteSwitch(checked);
    setConfirmDemote(false);
    if (checked) {
      setSelected([]);
    }
  };

  const errorMessage = (() => {
    if (!save.isError) return null;
    if (isClientVersionMismatchError(save.error)) {
      return zh
        ? '当前页面版本已过期，已保留表单草稿，请手动刷新页面后重试。'
        : 'Page version is outdated. Your draft is preserved; refresh the page and retry.';
    }
    if (save.error instanceof ApiError && save.error.status === 409) {
      return zh
        ? '该账号的授权已被其他操作更新（修订号冲突），请刷新列表核对最新状态后再保存。'
        : 'Authorization changed elsewhere (revision conflict). Refresh the list to review the latest state before saving.';
    }
    return zh
      ? '保存失败，请核对账号状态和权限后重试。'
      : 'Could not save. Check the account and permissions, then retry.';
  })();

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
          {zh ? '仅开放选中的管理功能。个人邮箱仍由本人管理，套餐与额度需单独设置。数据导出需配合至少一项业务管理权限。' : 'Only selected tools are granted. Personal mail stays private. Set plans and quotas separately. Data exports require at least one business permission.'}
        </p>
        {target.role === 'admin' && (
          <label className={`danger-inline-row${demoteSwitch ? ' is-active' : ''}`}>
            <span className="danger-inline-row-label">
              <strong>{zh ? '撤销管理员身份及全部权限' : 'Remove administrator role and all permissions'}</strong>
            </span>
            <Switch size="sm" checked={demoteSwitch} aria-label={zh ? '撤销管理员身份及全部权限' : 'Remove administrator role and all permissions'} onCheckedChange={handleToggleDemote} disabled={save.isPending} />
          </label>
        )}
        {!eligible && !isDemoting && (
          <p role="status" className="batch-notice-inset m-0">
            {zh ? '账号需先启用并验证邮箱才能授权。' : 'Enable and verify this account before granting access.'}
          </p>
        )}
        {!demoteSwitch && eligible && (
          <fieldset className="admin-perm-grid" disabled={save.isPending}>
            {Object.entries(adminPermissions).map(([key, labels]) => {
              const disabledExports = key === 'exports' && !hasBusiness;
              return (
                <label className="admin-perm-item" key={key}>
                  <span className="toggle-row-label">{labels[zh ? 0 : 1]}</span>
                  <Switch
                    size="sm"
                    checked={selected.includes(key)}
                    disabled={save.isPending || disabledExports}
                    aria-label={labels[zh ? 0 : 1]}
                    onCheckedChange={(checked) => handleTogglePermission(key, checked)}
                  />
                </label>
              );
            })}
          </fieldset>
        )}
        {isDemoting && (
          <div role="note" className="danger-inline-row is-active">
            <div className="danger-inline-row-label">
              <strong>{zh ? '确认降级为普通用户' : 'Confirm demotion to ordinary user'}</strong>
              <p className="m-0 text-xs">
                {zh
                  ? '该操作将清空包括数据导出在内的全部管理权限，账号降为普通用户并失去管理员保底配额，正在排队或在制的管理导出也会停止。'
                  : 'This clears all administrative permissions including data exports, demotes the account to an ordinary user, removes administrator fallback quotas, and stops pending admin exports.'}
              </p>
            </div>
            <Switch
              size="sm"
              checked={confirmDemote}
              aria-label={zh ? '确认降级为普通用户' : 'Confirm demotion to ordinary user'}
              onCheckedChange={setConfirmDemote}
              disabled={save.isPending}
            />
          </div>
        )}
        {errorMessage && <p role="alert" className="field-error">{errorMessage}</p>}
        <div className="modal-actions border-t border-[var(--border)] pt-3">
          <Button type="button" variant="secondary" disabled={save.isPending} onClick={onClose}>{text.common.cancel}</Button>
          <Button type="submit" variant={isDemoting ? 'danger' : 'primary'} disabled={!canSave} loading={save.isPending}>
            {isDemoting ? (zh ? '撤销全部管理权限' : 'Revoke all access') : (zh ? '保存管理权限' : 'Save permissions')}
          </Button>
        </div>
      </form>
    </DialogShell>
  );
}
