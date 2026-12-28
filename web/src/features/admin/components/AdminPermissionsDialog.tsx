import { useCallback, useEffect, useId, useRef, useState } from 'react';
import { useMutation, useQueryClient } from '@tanstack/react-query';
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

const VERSION_CONFLICT_CODE = 'VERSION_CONFLICT';

function isVersionConflictError(error: unknown): error is ApiError {
  return error instanceof ApiError && error.status === 409 && error.code === VERSION_CONFLICT_CODE;
}

function userAuthzKey(user: User): string {
  const perms = sanitizeAdminPermissions(user.admin_permissions ?? []).slice().sort().join(',');
  return `${user.id}|${user.role}|${user.is_root ? '1' : '0'}|${user.enabled ? '1' : '0'}|${user.email_verified ? '1' : '0'}|${user.authz_revision ?? 1}|${perms}`;
}

export function AdminPermissionsDialog({ actor, target, onClose, onSaved, onReloadTarget }: {
  actor: User;
  target: User;
  onClose: () => void;
  onSaved: () => void;
  onReloadTarget?: () => Promise<User | null | void>;
}) {
  const queryClient = useQueryClient();
  const text = useText();
  const zh = useAppStore((state) => state.language) === 'zh-CN';
  const id = useId();
  const [baseTarget, setBaseTarget] = useState<User>(target);
  const initialPermissions = sanitizeAdminPermissions(baseTarget.admin_permissions ?? []);
  const [selected, setSelected] = useState<string[]>(() => initialPermissions);
  const [demoteSwitch, setDemoteSwitch] = useState(false);
  const [confirmDemote, setConfirmDemote] = useState(false);
  const [staleRevision, setStaleRevision] = useState<number | null>(null);
  const [reloadingTarget, setReloadingTarget] = useState(false);
  const [reloadError, setReloadError] = useState<string | null>(null);
  const latestTargetRef = useRef<User>(target);
  const prevPropTargetKeyRef = useRef<string>(userAuthzKey(target));
  const pendingPropSyncRef = useRef(false);
  const mountedRef = useRef(true);

  useEffect(() => {
    mountedRef.current = true;
    return () => {
      mountedRef.current = false;
    };
  }, []);

  const hasBusiness = hasBusinessAdminPermission(selected);
  const isDemoting = baseTarget.role === 'admin' && (demoteSwitch || !hasBusiness);
  const expectedRevision = Math.max(1, baseTarget.authz_revision ?? 1);
  const isRevisionStale = staleRevision !== null && staleRevision === expectedRevision;

  const save = useMutation({
    mutationFn: () => putJSON<User>(`/api/admin/users/${baseTarget.id}/authorization`, {
      role: isDemoting ? 'user' : 'admin',
      admin_permissions: isDemoting ? [] : sanitizeAdminPermissions(selected),
      expected_authz_revision: expectedRevision,
      confirm_demote: isDemoting ? confirmDemote : false
    }),
    retry: false,
    onSuccess: onSaved,
    onError: (error) => {
      if (isVersionConflictError(error)) {
        setStaleRevision(expectedRevision);
        setReloadError(null);
        void queryClient.invalidateQueries({ queryKey: ['users'] });
      }
    }
  });
  const { reset: resetSave } = save;

  const effectiveSelected = isDemoting ? [] : sanitizeAdminPermissions(selected);
  const hasPermissionDiff =
    effectiveSelected.length !== initialPermissions.length ||
    effectiveSelected.some((key) => !initialPermissions.includes(key));
  const hasDraftEdits = demoteSwitch || hasPermissionDiff;
  const hasChanges = isDemoting || baseTarget.role !== 'admin' || hasPermissionDiff;

  const applyLatestTarget = useCallback((fresh: User) => {
    setBaseTarget(fresh);
    setSelected(sanitizeAdminPermissions(fresh.admin_permissions ?? []));
    setDemoteSwitch(false);
    setConfirmDemote(false);
    setStaleRevision(null);
    setReloadError(null);
    pendingPropSyncRef.current = false;
    resetSave();
  }, [resetSave]);

  useEffect(() => {
    latestTargetRef.current = target;
    const nextPropKey = userAuthzKey(target);
    const propChanged = nextPropKey !== prevPropTargetKeyRef.current;
    prevPropTargetKeyRef.current = nextPropKey;

    if (target.id !== baseTarget.id) {
      applyLatestTarget(target);
      return;
    }
    if (!propChanged) return;

    const propRevision = Math.max(1, target.authz_revision ?? 1);
    if (pendingPropSyncRef.current && (staleRevision === null || propRevision !== staleRevision)) {
      applyLatestTarget(target);
      return;
    }
    // 仅在外部 target prop 实际更新、未冲突、尚未改动草稿且修订号不回退时静默同步最新快照。
    if (staleRevision === null && !hasDraftEdits && propRevision >= expectedRevision) {
      setBaseTarget(target);
      setSelected(sanitizeAdminPermissions(target.admin_permissions ?? []));
    }
  }, [applyLatestTarget, baseTarget.id, expectedRevision, hasDraftEdits, staleRevision, target]);

  if (!isSiteRoot(actor) || baseTarget.is_root || baseTarget.id === actor.id) return null;

  const eligible = baseTarget.enabled && baseTarget.email_verified === true;
  const busy = save.isPending || reloadingTarget;
  const canSave = hasChanges && !busy && !isRevisionStale && (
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

  const handleReloadLatest = async () => {
    if (busy) return;
    setReloadingTarget(true);
    setReloadError(null);
    try {
      if (onReloadTarget) {
        const fresh = await onReloadTarget();
        if (!mountedRef.current) return;
        if (fresh) {
          applyLatestTarget(fresh);
          return;
        }
        if (fresh === null) {
          setReloadError(
            zh
              ? '未找到该账号的最新状态，请关闭弹窗并刷新列表。'
              : 'Could not find the latest state for this account. Close this dialog and refresh the list.'
          );
          return;
        }
        const latestPropRevision = Math.max(1, latestTargetRef.current.authz_revision ?? 1);
        if (staleRevision === null || latestPropRevision !== staleRevision) {
          applyLatestTarget(latestTargetRef.current);
        } else {
          pendingPropSyncRef.current = true;
        }
        return;
      }

      const latestPropRevision = Math.max(1, latestTargetRef.current.authz_revision ?? 1);
      if (staleRevision === null || latestPropRevision !== staleRevision) {
        applyLatestTarget(latestTargetRef.current);
        return;
      }
      pendingPropSyncRef.current = true;
      await queryClient.invalidateQueries({ queryKey: ['users'] });
    } catch {
      if (!mountedRef.current) return;
      setReloadError(
        zh
          ? '重新加载最新状态失败，请重试或关闭弹窗刷新列表。'
          : 'Failed to reload the latest state. Retry or close this dialog and refresh the list.'
      );
    } finally {
      if (mountedRef.current) {
        setReloadingTarget(false);
      }
    }
  };

  const isVersionConflict = save.isError && isVersionConflictError(save.error);
  const errorMessage = (() => {
    if (reloadError) return reloadError;
    if (!save.isError) return null;
    if (isClientVersionMismatchError(save.error)) {
      return zh
        ? '当前页面版本已过期，已保留表单草稿，请手动刷新页面后重试。'
        : 'Page version is outdated. Your draft is preserved; refresh the page and retry.';
    }
    if (isVersionConflictError(save.error)) {
      return zh
        ? '该账号的授权已被其他操作更新（修订号冲突），已禁止继续提交旧修订号，请重新加载最新状态核对后再保存。'
        : 'Authorization changed elsewhere (revision conflict). Submitting the stale revision is disabled; reload the latest state to review before saving.';
    }
    if (save.error instanceof ApiError && save.error.status === 409) {
      return zh
        ? '当前操作与账号状态冲突，请核对账号状态和权限后重试。'
        : 'This change conflicts with the current account state. Review and retry.';
    }
    return zh
      ? '保存失败，请核对账号状态和权限后重试。'
      : 'Could not save. Check the account and permissions, then retry.';
  })();

  return (
    <DialogShell className="modal-panel user-edit-modal" titleId={id} descriptionId={`${id}-account`} onClose={() => { if (!busy) onClose(); }}>
      <div className="modal-header">
        <div>
          <h2 id={id}>{zh ? '管理权限' : 'Administrative access'}</h2>
          <p id={`${id}-account`} className="break-all font-mono text-xs">{baseTarget.email}</p>
        </div>
        <IconButton className="modal-close-btn" title={text.common.close} onClick={onClose} disabled={busy}><X size={16} /></IconButton>
      </div>
      <form className="user-form" onSubmit={(event) => { event.preventDefault(); if (canSave) save.mutate(); }}>
        <p className="batch-notice-inset m-0">
          {zh ? '仅开放选中的管理功能。个人邮箱仍由本人管理，套餐与额度需单独设置。数据导出需配合至少一项业务管理权限。' : 'Only selected tools are granted. Personal mail stays private. Set plans and quotas separately. Data exports require at least one business permission.'}
        </p>
        {baseTarget.role === 'admin' && (
          <label className={`danger-inline-row${demoteSwitch ? ' is-active' : ''}`}>
            <span className="danger-inline-row-label">
              <strong>{zh ? '撤销管理员身份及全部权限' : 'Remove administrator role and all permissions'}</strong>
            </span>
            <Switch size="sm" checked={demoteSwitch} aria-label={zh ? '撤销管理员身份及全部权限' : 'Remove administrator role and all permissions'} onCheckedChange={handleToggleDemote} disabled={busy} />
          </label>
        )}
        {!eligible && !isDemoting && (
          <p role="status" className="batch-notice-inset m-0">
            {zh ? '账号需先启用并验证邮箱才能授权。' : 'Enable and verify this account before granting access.'}
          </p>
        )}
        {!demoteSwitch && eligible && (
          <fieldset className="admin-perm-grid" disabled={busy}>
            {Object.entries(adminPermissions).map(([key, labels]) => {
              const disabledExports = key === 'exports' && !hasBusiness;
              return (
                <label className="admin-perm-item" key={key}>
                  <span className="toggle-row-label">{labels[zh ? 0 : 1]}</span>
                  <Switch
                    size="sm"
                    checked={selected.includes(key)}
                    disabled={busy || disabledExports}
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
              disabled={busy}
            />
          </div>
        )}
        {errorMessage && (
          <div role="alert" className="field-error flex flex-wrap items-center justify-between gap-2">
            <span>{errorMessage}</span>
            {(isVersionConflict || isRevisionStale) && (
              <Button
                type="button"
                size="sm"
                variant="secondary"
                data-reload-target="true"
                loading={reloadingTarget}
                disabled={busy}
                onClick={() => { void handleReloadLatest(); }}
              >
                {zh ? '重新加载最新状态' : 'Reload latest'}
              </Button>
            )}
          </div>
        )}
        <div className="modal-actions border-t border-[var(--border)] pt-3">
          <Button type="button" variant="secondary" disabled={busy} onClick={onClose}>{text.common.cancel}</Button>
          <Button type="submit" variant={isDemoting ? 'danger' : 'primary'} disabled={!canSave} loading={save.isPending}>
            {isDemoting ? (zh ? '撤销全部管理权限' : 'Revoke all access') : (zh ? '保存管理权限' : 'Save permissions')}
          </Button>
        </div>
      </form>
    </DialogShell>
  );
}
